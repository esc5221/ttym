/**
 * Agent sleep: put an idle Claude Code or Codex down, bring it back on the first key.
 *
 * A Claude Code process holds 200–600 MB whether or not anyone is talking to
 * it; 37 of them on one machine were 10 GB of swap. What a later `--resume`
 * needs is not the process but the session id, and ttym already has that
 * (the hooks write claudeLastSessionId every turn). So:
 *
 *   sleep   Ctrl-C ×3 to the agent (its own exit path, no transcript entry —
 *           /exit would be replayed as a turn on every resume); the shell
 *           underneath stays; viewers are frozen on the agent's last screen
 *           so the shell prompt never shows.
 *   wake    the first input (a key, `ttym send`, an await) is queued, not
 *           written; `ttym agent resume` runs in the shell; when the agent's
 *           SessionStart hook has fired and output has settled, viewers get
 *           a fresh snapshot and the queue is written in order.
 *
 * Never slept: anything Claude Code reports as alive (see whyBusy — a
 * background task, a scheduled wakeup, a permission prompt), a pending
 * interaction, output or input within the idle window. Auto-sleep is off
 * until `agent-sleep-after` is set.
 *
 * Process facts come from `ps`, not from the hooks: the Stop hook clears
 * claudeSessionId every turn, so "is there an agent" is a process-tree
 * question — the agent is a child (or grandchild, via `ttym agent resume`)
 * of the pane's shell.
 */
import { unvis } from './proc-argv.js';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { dedupeFlags, type ScreenRun } from '@ttym/protocol';
import type { Session } from './session.js';

export type SleepPhase = 'sleeping' | 'waking' | 'failed';
export type AgentKind = 'claude' | 'codex';
export interface SleepState {
  state: SleepPhase;
  since: number;
  agent: AgentKind;
  /** The agent's own session id — what `resume` will use. */
  agentSessionId: string;
  rssBefore: number;
  reason: 'idle' | 'manual';
  /** The flags the agent was running with (from its argv), passed again on resume. */
  args?: string[];
  /** `args` came from the process's own argument vector (proc-argv.ts), word for word; absent: rebuilt from the `ps` line. */
  argsExact?: boolean;
  error?: string;
  /** Bytes of input waiting to be written once awake (waking only). */
  queued?: number;
  /** Bytes of input thrown away because the queue was full — shown, never silent. */
  dropped?: number;
}

export interface ProcInfo { pid: number; ppid: number; rss: number; command: string }

/**
 * ~/.claude/sessions/<pid>.json — written by Claude Code for `claude ps`. `waiting` names a permission prompt or dialog.
 * `shell` (2.1.3xx) is idle with a background shell still running: the turn is over, the work is not.
 */
export interface AgentStatusFile { status: 'busy' | 'idle' | 'waiting' | 'shell'; waitingFor?: string; updatedAt?: number }

/**
 * A turn the hooks say is running while Claude Code says it is idle.
 *
 * UserPromptSubmit opens a turn (claudeActive + claudeTurnOpen) and Stop closes it, but a turn
 * the person cuts short (Esc, which also takes the prompt back out of the conversation) never
 * fires Stop, and the flags stayed on for up to 15 minutes: the tab dot kept pulsing and a
 * sleep was refused as "mid-turn". The status file is written by Claude Code itself, and an
 * `idle` stamped after the turn opened means nothing has run since: within a turn Claude says busy
 * (or waiting) until it ends. A prompt submitted after that idle opens its turn later than it, so a
 * turn that has only just begun never reads as stale. The turn's own start (claudeTurnAt), not the
 * liveness stamp: tool calls re-stamp agentActiveAt, and an Esc right after one left the idle within
 * the margin of it — the turn never cleared.
 */
export const STALE_TURN_MARGIN_MS = 1000;
export function turnIsStale(meta: Record<string, unknown>, status: AgentStatusFile | null): boolean {
  if (meta.claudeActive !== true && meta.claudeTurnOpen !== true) return false;
  if ((status?.status !== 'idle' && status?.status !== 'shell') || typeof status.updatedAt !== 'number') return false;
  const stamp = typeof meta.claudeTurnAt === 'number' ? meta.claudeTurnAt : meta.agentActiveAt;
  return typeof stamp !== 'number' || status.updatedAt > stamp + STALE_TURN_MARGIN_MS;
}

/** What the Stop hook forwarded from Claude Code's payload; null on versions that do not send it. */
export interface InFlight {
  tasks: Array<{ type: string; status?: string; description?: string }>;
  crons: Array<{ schedule: string; recurring: boolean; prompt?: string }>;
  at: number;
}

export interface SleeperDeps {
  sessions: {
    get(id: number): Session | undefined;
    ids(): number[];
    getMeta(id: number): Promise<Record<string, unknown>>;
    setMeta(id: number, patch: Record<string, unknown>): Promise<unknown>;
  };
  hasPendingInteraction(sessionId: number): boolean;
  listProcesses(): Promise<ProcInfo[]>;
  /** A process's own argument vector (proc-argv.ts readArgv), or null. Without it the flags are rebuilt from the `ps` line. */
  readArgv?(pid: number): Promise<string[] | null>;
  /**
   * The same list, possibly a moment old (psProcessesCached). Only the idle sweep reads it: it decides
   * about many panes at once and nothing it does depends on the last second. waitGone/waitReady and
   * the manual entry points keep listProcesses — they ask what is true now. Falls back to listProcesses.
   */
  recentProcesses?(): Promise<ProcInfo[]>;
  /** 시스템 메모리 압박(warn 이상)인가 — `agent-sleep-on-pressure`가 켜져 있을 때만 쓴다 (pressure.ts). */
  pressureHigh?(): boolean;
  /** Claude Code's own status for a process (~/.claude/sessions/<pid>.json), or null when absent. */
  agentStatus(pid: number): Promise<AgentStatusFile | null>;
  /**
   * The agent-state machine's answer for a pane (agent-tracker.ts). When given, it decides busy and wake readiness;
   * the meta/status/screen reads below are the fallback for a server built without it.
   */
  agentView?(sessionId: number): import('./agent-state.js').AgentView;
  agentBusy?(sessionId: number): string | null;
  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void;
  /** Push the new state to clients (null = awake). */
  onState(sessionId: number, sleep: SleepState | null): void;
  /** Send every viewer of the session a fresh snapshot (after thaw). */
  resnapshot(sessionId: number): void;
  /** Port the pane's `ttym` must talk to — stamped into the resume command. */
  port: number;
  runtimeDir: string;
  log: (msg: string) => void;
  now?: () => number;
  /** Scales every internal delay; tests set it small. */
  timeScale?: number;
  /** 동시에 진행하는 깨우기 수. 기본 WAKE_CONCURRENCY. */
  wakeConcurrency?: number;
}

export const AGENT_RE = /(^|\/)(claude|codex)(\b|[-.\/])/;

/** What differs per agent: where its session id lives, and what resume needs on top of the agent's own flags. */
const KINDS: Record<AgentKind, { idKey: string; lastKey: string; resumeExtra: string[] }> = {
  claude: { idKey: 'claudeSessionId', lastKey: 'claudeLastSessionId', resumeExtra: [] },
  // Codex resume opens an "Update available?" dialog when one is out; the first
  // queued key would answer it (1 = run brew). The check is a config switch.
  codex: { idKey: 'codexSessionId', lastKey: 'codexLastSessionId', resumeExtra: ['-c', 'check_for_update_on_startup=false'] },
};
export const TICK_MS = 60_000;
const SLEEP_BATCH = 3;
const QUEUE_MAX_BYTES = 64 * 1024;

/**
 * 동시에 진행하는 깨우기 수. 서버가 다시 뜬 직후처럼 자는 pane 수십 개에 입력이 한꺼번에 오면
 * resume(대화 기록 읽기 + MCP 기동 + 수백 MB)이 한꺼번에 돌아 머신을 누른다. 넘는 깨우기는 줄을 서고,
 * 앞의 것이 준비되면(또는 실패하면) 다음이 시작한다. 줄 선 동안 입력은 평소처럼 큐에 쌓인다.
 */
export const WAKE_CONCURRENCY = 3;

/** 깨우기 자리. acquire 는 자리가 날 때까지 기다리고, 돌려받은 함수를 한 번 부르면 자리를 놓는다. */
export class WakeSlots {
  private running = 0;
  private waiting: Array<() => void> = [];
  constructor(private readonly limit: number) {}
  get active(): number { return this.running; }
  get queued(): number { return this.waiting.length; }
  async acquire(onWait?: () => void): Promise<() => void> {
    if (this.running >= this.limit) {
      onWait?.();
      await new Promise<void>((r) => this.waiting.push(r));
    } else {
      this.running++;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next) next();          // 자리를 그대로 넘긴다 (running 은 그대로)
      else this.running--;
    };
  }
}

/**
 * 텍스트와 그 뒤의 Enter(CR) 사이에 두는 간격. 둘이 한 번의 PTY 읽기에 들어가면 TUI가
 * 붙여넣기로 보고 CR을 줄바꿈으로 삼킨다. await(server.ts)와 wake 큐 재생이 같은 값을 쓴다.
 */
export const SUBMIT_GAP_MS = 75;

/** `restart` leaves a pane alone when someone typed into it this recently. */
export const RESTART_QUIET_MS = 30_000;

/**
 * What sits in the agent's prompt line, unsent: '' when empty, null when no
 * prompt line is on screen (a dialog, Claude's bash mode `!`, a menu) — then
 * nobody can say, and restart refuses. The line is the last one starting with
 * the agent's prompt mark (Claude ❯, Codex ›). Dim runs and runs in the mark's
 * own grey are placeholders (Codex "Ask Codex to do anything", Claude's
 * 'Try "…"' suggestions); everything else counts as typed.
 */
export function composerText(rows: ScreenRun[][], kind: AgentKind): string | null {
  const text = (runs: ScreenRun[]) => runs.map((r) => r.t).join('');
  // Claude draws its input box between two ──── rules; the first row inside starts with ❯,
  // or with ! in bash mode. Read that box when it is there, so a ❯ in the scrollback is never it.
  if (kind === 'claude') {
    const rules = rows.map((r, i) => (/^─{8,}$/.test(text(r).trim()) ? i : -1)).filter((i) => i >= 0);
    if (rules.length >= 2) {
      const top = rules[rules.length - 2]!;
      const first = rows[top + 1];
      const mark = first && text(first).trimStart().startsWith('!') ? '!' : first && text(first).trimStart().startsWith('❯') ? '❯' : null;
      if (first && mark) {
        // Everything up to the bottom rule is the prompt: a long text is drawn on several rows, and reading only the
        // first made a draft left there look the same before and after our text was typed after it.
        const more = rows.slice(top + 2, rules[rules.length - 1]).map((r) => r.filter((x) => !x.d).map((x) => x.t).join('').replace(/\u00a0/g, ' ').trim());
        return [typedAfter(first, mark), ...more].join('\n').trim();
      }
    }
  }
  const mark = kind === 'claude' ? '❯' : '›';
  for (let i = rows.length - 1; i >= 0; i--) {
    if (text(rows[i]!).trimStart().startsWith(mark)) return typedAfter(rows[i]!, mark);
  }
  return null;
}

function typedAfter(runs: ScreenRun[], mark: string): string {
  let markFg: string | undefined;
  let seenMark = false;
  let typed = '';
  for (const r of runs) {
    let t = r.t;
    if (!seenMark) {
      const at = t.indexOf(mark);
      if (at < 0) continue;
      seenMark = true;
      markFg = r.fg;
      t = t.slice(at + mark.length);
      if (!t) continue;
    }
    if (r.d || (markFg !== undefined && r.fg === markFg)) continue;
    typed += t;
  }
  return typed.replace(/\u00a0/g, ' ').trim();
}

/** Auto-sleep when the config key was never written. On, at an hour (half an hour put away panes still in use — 2026-11-16). */
export const SLEEP_AFTER_DEFAULT_MS = 60 * 60_000;

/**
 * Duration text from config: "30m" · "2h" · "90s". Unset means the default
 * (auto-sleep is on out of the box); "off" · "0" · "never" turn it off. Under
 * a minute is a misconfiguration, not a wish for a 30-second window → off.
 */
export function parseSleepAfter(raw: string | undefined): number {
  if (raw === undefined || raw === null || String(raw).trim() === '') return SLEEP_AFTER_DEFAULT_MS;
  const text = String(raw).trim().toLowerCase();
  if (text === 'off' || text === 'never' || text === 'no') return 0;
  const m = text.match(/^(\d+)\s*(s|m|h)?$/);
  if (!m) return 0;
  const n = parseInt(m[1]!, 10);
  const unit = m[2] === 'h' ? 3600 : m[2] === 's' ? 1 : 60;
  const seconds = n * unit;
  return seconds >= 60 ? seconds * 1000 : 0;
}

/** Focus reports and mouse events are the terminal talking, not the user; they must not wake anything. */
export function isPassiveInput(data: Buffer): boolean {
  const text = data.toString('latin1');
  return text.length > 0 && /^(\x1b\[(I|O)|\x1b\[<[\d;]+[Mm]|\x1b\[M...)*$/.test(text);
}

/**
 * The flags to hand `resume`: the agent's own argv minus the ones that name a
 * session (`--resume x`, `--continue`, `--session-id x`) — resume names one itself.
 * Duplicates collapse (dedupeFlags) so a pane that already piled some up types
 * a clean line on its next wake.
 */
/**
 * `ps` joins argv with spaces, so one argument such as Codex's
 * `-c model_providers.x={name="x", base_url="…"}` comes back as several words, and a resume
 * typed from them hands Codex stray positional arguments ("unexpected argument").
 * Glue a word to the next ones while it is a `key=value` whose value still has an open
 * quote or bracket. Only such values are glued, so plain words never swallow the flags after them.
 */
export function rejoinSplitWords(words: readonly string[]): string[] {
  const out: string[] = [];
  let cur: string | null = null;
  for (const w of words) {
    if (cur === null) {
      if (opensValue(w)) cur = w;
      else out.push(w);
      continue;
    }
    cur = `${cur} ${w}`;
    if (!opensValue(cur)) { out.push(cur); cur = null; }
  }
  if (cur !== null) out.push(cur);
  return out;
}

function opensValue(word: string): boolean {
  // `--flag={…}` from the `=` on, or a JSON value that is a word of its own (`--settings {"…`) from its start.
  // Only a word that starts like JSON (`{"`, `[{`, `["`, `[[`): a plain `[x` is never glued to what follows.
  const eq = word.indexOf('=');
  const start = /^(\{"|\[[{["])/.test(word) ? 0 : eq >= 1 ? eq + 1 : -1;
  if (start < 0) return false;
  let depth = 0;
  let quoted = false;
  for (let i = start; i < word.length; i++) {
    const c = word[i]!;
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{' || c === '[') depth++;
    else if ((c === '}' || c === ']') && depth > 0) depth--;
  }
  return quoted || depth > 0;
}

/**
 * The flags of a `ps` command line (argv[0] first). That line has lost where one word ended and the next began, and
 * macOS printed its non-ASCII bytes in vis(3) form: the words are split at whitespace, decoded, and the pieces of a
 * value that held spaces (`key=value with spaces`, `{…}`) joined again. Only when the vector itself could not be read.
 */
export function resumeArgsFrom(command: string): string[] {
  return resumeArgsFromWords(rejoinSplitWords(unvis(command).trim().split(/\s+/).slice(1)));
}

/** The flags to resume with, from the agent's own words after argv[0] (the session to resume and one-off flags dropped). */
export function resumeArgsFromWords(words: readonly string[]): string[] {
  const tokens = [...words];
  // Codex names the session as a subcommand: `codex resume <id> …` / `codex fork <id> …`. Drop both.
  if (tokens[0] === 'resume' || tokens[0] === 'fork') { tokens.shift(); if (tokens[0] && !tokens[0].startsWith('-')) tokens.shift(); }
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === '--resume' || t === '-r' || t === '--session-id') { i++; continue; }
    if (t === '--continue' || t === '--last') continue;
    // --fork-session은 "이 resume에서 새 세션으로 갈라져라"다. 남기면 wake마다 새 id로 갈라지고,
    // 메시지 없이 다시 재우면 transcript가 없는 id가 남아 다음 wake가 대화를 못 찾는다(F-3).
    if (t === '--fork-session') continue;
    // A wrapper (ccx shim) puts its own -c flags first, so Codex's `resume <id>` / `fork <id>` can come after them.
    if ((t === 'resume' || t === 'fork') && i > 0) { if (tokens[i + 1] && !tokens[i + 1]!.startsWith('-')) i++; continue; }
    // Claude's -c is --continue; Codex's -c is a config override that takes a value.
    if (t === '-c') { if (tokens[i + 1]?.includes('=')) { out.push(t, tokens[++i]!); } continue; }
    out.push(t);
  }
  return dedupeFlags(out);
}

/** How `ttym agent relaunch` changes a launch line: another --model, a --settings file added and/or others dropped. */
export interface LaunchEdit { model?: string; addSettings?: string; removeSettings?: string[] }

/**
 * The flags with the edit applied: every --model (and --model=) goes and the new one is appended; a --settings whose
 * value is in removeSettings goes; addSettings is appended once. Everything else keeps its place.
 */
export function editLaunchArgs(words: readonly string[], edit: LaunchEdit): string[] {
  const drop = new Set(edit.removeSettings ?? []);
  if (edit.addSettings) drop.add(edit.addSettings);
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const t = words[i]!;
    if (edit.model && (t === '--model' || t === '-m')) { i++; continue; }
    if (edit.model && t.startsWith('--model=')) continue;
    if (t === '--settings' && drop.has(words[i + 1] ?? '')) { i++; continue; }
    if (t.startsWith('--settings=') && drop.has(t.slice('--settings='.length))) continue;
    out.push(t);
  }
  if (edit.addSettings) out.push('--settings', edit.addSettings);
  if (edit.model) out.push('--model', edit.model);
  return out;
}

/**
 * 대화형 에이전트인가. `claude auth login`·`codex login` 같은 서브커맨드와 `claude -p`는
 * 같은 바이너리지만 재우고 되살릴 대화가 없다. 에이전트로 잡으면 그 인자가 resume 플래그로
 * 저장돼 wake가 로그인 흐름을 다시 띄웠다(PLAYBOOK F-6). 첫 인자가 알려진 서브커맨드면 아니다.
 * 자유 문장 프롬프트(`claude "fix it"`)는 대화형이라 허용 목록이 아니라 거부 목록으로 가른다.
 */
const NON_INTERACTIVE = {
  claude: new Set(['auth', 'mcp', 'config', 'doctor', 'update', 'upgrade', 'install', 'setup-token', 'plugin', 'plugins', 'migrate-installer', 'agents']),
  codex: new Set(['login', 'logout', 'mcp', 'mcp-server', 'exec', 'e', 'apply', 'a', 'completion', 'debug', 'sandbox', 'app', 'app-server', 'cloud', 'features', 'help']),
};
export function isInteractiveAgent(command: string, kind: 'claude' | 'codex'): boolean {
  const tokens = command.trim().split(/\s+/).slice(1);
  if (kind === 'claude' && (tokens.includes('-p') || tokens.includes('--print'))) return false;
  const first = tokens.find((t) => !t.startsWith('-'));
  // 첫 인자가 플래그의 값일 수도 있다(`codex -m gpt login`처럼은 쓰지 않는다) — 맨 앞 토큰만 본다.
  return !(first !== undefined && tokens[0] === first && NON_INTERACTIVE[kind].has(first));
}

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * The agent process of a pane: the pane's own process when the holder started the agent directly
 * (`workspace add --cmd claude`), else a child or grandchild of its shell whose command names claude/codex.
 * Looking only below the root missed the direct case, and with it the stale-turn check, the
 * permission-prompt sweep and sleep for those panes.
 */
/**
 * pid·ppid 색인 — 같은 ps 결과 배열에는 한 번만 만든다. waitingSweep은 3초마다 Claude pane 수만큼
 * findAgentProcess를 부르는데, 예전에는 부를 때마다 색인을 새로 만들어 pane × 프로세스(2026-11-08 macpro:
 * 231 × 2863 = 66만 번의 Map.set)가 들었다. 메모리 압박 때 이 할당이 서버 멈춤의 큰 몫이었다(sample 32%).
 */
interface ProcIndex { byPid: Map<number, ProcInfo>; byParent: Map<number, ProcInfo[]> }
const procIndexes = new WeakMap<ProcInfo[], ProcIndex>();
function procIndex(procs: ProcInfo[]): ProcIndex {
  let idx = procIndexes.get(procs);
  if (idx) return idx;
  const byPid = new Map<number, ProcInfo>();
  const byParent = new Map<number, ProcInfo[]>();
  for (const p of procs) {
    if (!byPid.has(p.pid)) byPid.set(p.pid, p);
    const list = byParent.get(p.ppid);
    if (list) list.push(p); else byParent.set(p.ppid, [p]);
  }
  idx = { byPid, byParent };
  procIndexes.set(procs, idx);
  return idx;
}

export function findAgentProcess(procs: ProcInfo[], shellPid: number): (ProcInfo & { kind: 'claude' | 'codex' }) | null {
  const { byPid, byParent } = procIndex(procs);
  const root = byPid.get(shellPid);
  if (root) {
    const m = AGENT_RE.exec(root.command.trim().split(/\s+/)[0] ?? '');
    if (m && isInteractiveAgent(root.command, m[2] as 'claude' | 'codex')) return { ...root, kind: m[2] as 'claude' | 'codex' };
  }
  const queue: Array<{ pid: number; depth: number }> = [{ pid: shellPid, depth: 0 }];
  while (queue.length > 0) {
    const { pid, depth } = queue.shift()!;
    for (const child of byParent.get(pid) ?? []) {
      const argv0 = child.command.trim().split(/\s+/)[0] ?? '';
      const m = AGENT_RE.exec(argv0);
      if (m && isInteractiveAgent(child.command, m[2] as 'claude' | 'codex')) return { ...child, kind: m[2] as 'claude' | 'codex' };
      if (depth < 2) queue.push({ pid: child.pid, depth: depth + 1 });
    }
  }
  return null;
}

/**
 * A tool command still running under the agent. Claude Code runs every Bash
 * tool call as `zsh -c 'source ~/.claude/shell-snapshots/…'`, background ones
 * included, and holds `caffeinate` while one runs. Neither shows in the hooks
 * (Stop has fired, the turn is closed) nor on screen (the status line does not
 * repaint — measured: lastSeq flat for 20 s with `sleep 150` in the background),
 * so the process tree is the only signal. MCP servers are children too, but
 * they are not shells sourcing a snapshot.
 */
export function busyChildOf(procs: ProcInfo[], agentPid: number): ProcInfo | null {
  const byParent = new Map<number, ProcInfo[]>();
  for (const p of procs) { const l = byParent.get(p.ppid) ?? []; l.push(p); byParent.set(p.ppid, l); }
  const queue = [agentPid];
  let guard = 0;
  while (queue.length > 0 && guard++ < 500) {
    const pid = queue.shift()!;
    for (const child of byParent.get(pid) ?? []) {
      if (/shell-snapshots|(^|\/)caffeinate(\s|$)/.test(child.command)) return child;
      queue.push(child.pid);
    }
  }
  return null;
}

/** Default reader for ~/.claude/sessions/<pid>.json. */
export async function readAgentStatus(pid: number, home = process.env.CLAUDE_CONFIG_DIR || resolve(process.env.HOME || '/tmp', '.claude')): Promise<AgentStatusFile | null> {
  try {
    const raw = JSON.parse(await readFile(resolve(home, 'sessions', `${pid}.json`), 'utf8')) as Record<string, unknown>;
    const status = raw.status;
    if (status !== 'busy' && status !== 'idle' && status !== 'waiting' && status !== 'shell') return null;
    return { status, waitingFor: typeof raw.waitingFor === 'string' ? raw.waitingFor : undefined, updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined };
  } catch { return null; }
}

/** macOS/Linux `ps` → ProcInfo[]. RSS in bytes. */
export async function psProcesses(): Promise<ProcInfo[]> {
  const { execFile } = await import('node:child_process');
  return new Promise((resolveList) => {
    execFile('ps', ['-axo', 'pid=,ppid=,rss=,command='], { maxBuffer: 16 << 20 }, (err, stdout) => {
      if (err) { resolveList([]); return; }
      const out: ProcInfo[] = [];
      for (const line of stdout.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (m) out.push({ pid: +m[1]!, ppid: +m[2]!, rss: +m[3]! * 1024, command: m[4]! });
      }
      resolveList(out);
    });
  });
}

/**
 * `ps` shared by everything that asks within a moment (the waiting sweep, the idle sweep, the
 * readers' polling pages). Callers that need the state of this instant call psProcesses.
 */
export const PS_SHARE_MS = 2000;
let psShared: { at: number; procs: Promise<ProcInfo[]> } | undefined;
export function psProcessesCached(maxAgeMs = PS_SHARE_MS): Promise<ProcInfo[]> {
  const now = Date.now();
  if (!psShared || now - psShared.at > maxAgeMs) psShared = { at: now, procs: psProcesses() };
  return psShared.procs;
}

interface Live {
  state: SleepState;
  queue: Buffer[];
  queuedBytes: number;
  /** Set by the SessionStart hook arriving while waking. */
  started: boolean;
  wakeStartedAt: number;
  /** The agent put to sleep. It may still be exiting when a wake begins, and must not be taken for the new one. */
  oldPid?: number;
  /** Resolves when the sleep is over: true once the old agent is gone, false if it would not exit. */
  down?: Promise<boolean>;
  /** A wake is waiting on `down`: stop waiting for Ctrl-C and terminate the old agent now. */
  hurry?: boolean;
}

/**
 * Claude's own prompt is on screen: two rules near the bottom with the ❯ (or ! for bash mode) row between them.
 * Only that — a resumed conversation is redrawn first, and its old "❯ question" rows have no rules around them.
 * The top rule can carry a title ("──── my-session ─" or "─── History 2/5 ───…"), so a rule only has to start with one.
 */
export function claudePromptUp(rows: string[]): boolean {
  let end = rows.length;
  while (end > 0 && !rows[end - 1]!.trim()) end--;
  const isRule = (r: string) => /^[─━]{3,}/.test(r.trim()) && (r.match(/[─━]/g)?.length ?? 0) >= 8;
  for (let b = end - 1; b >= Math.max(1, end - 8); b--) {
    if (!isRule(rows[b]!)) continue;
    for (let a = b - 1; a >= Math.max(0, b - 15); a--) {
      if (!isRule(rows[a]!)) continue;
      return /^\s*[❯!]/.test(rows[a + 1] ?? '');
    }
    return false;
  }
  return false;
}

export class AgentSleeper {
  private live = new Map<number, Live>();
  private afterMs = 0;
  /** `agent-sleep-on-pressure`: 메모리 압박 중에만 쓰는 (더 짧은) 대기 시간. 0이면 끔(기본). */
  private pressureAfterMs = 0;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = new Set<number>();
  private readonly wakeSlots: WakeSlots;
  private readonly bootAt: number;
  private readonly now: () => number;
  private readonly scale: number;

  constructor(private readonly deps: SleeperDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.scale = deps.timeScale ?? 1;
    this.wakeSlots = new WakeSlots(deps.wakeConcurrency ?? WAKE_CONCURRENCY);
    this.bootAt = this.now();
  }

  /** Every duration in this class goes through here, so tests can run the whole dance in milliseconds. */
  private t(ms: number): number { return ms * this.scale; }
  private delay(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, Math.max(1, this.t(ms))));
  }
  private snapshotPath(id: number): string { return resolve(this.deps.runtimeDir, `sleep-${id}.ansi`); }

  /** Config: `agent-sleep-after`. Re-arms the idle sweep. */
  configure(values: Record<string, string | undefined>): void {
    this.afterMs = parseSleepAfter(values['agent-sleep-after']);
    // 키가 없으면 끔 — 자동 재우기를 꺼 둔 사용자에게 압박 때만 재우는 것을 몰래 켜지 않는다.
    const onPressure = values['agent-sleep-on-pressure']?.trim();
    this.pressureAfterMs = onPressure ? parseSleepAfter(onPressure) : 0;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    const shortest = [this.afterMs, this.pressureAfterMs].filter((ms) => ms > 0);
    if (shortest.length > 0) {
      const base = Math.min(...shortest);
      this.timer = setInterval(() => void this.sweep(), Math.min(TICK_MS, Math.max(1000, base / 4)) * this.scale);
      this.timer.unref();
      if (this.afterMs > 0) this.deps.log(`SLEEP auto: after ${Math.round(this.afterMs / 60000)}m`);
      if (this.pressureAfterMs > 0) this.deps.log(`SLEEP on memory pressure: after ${Math.round(this.pressureAfterMs / 60000)}m`);
    }
  }

  /** 지금 적용할 대기 시간. 압박 중이고 압박용 값이 있으면 둘 중 짧은 것. 0이면 자동 재우기 안 함. */
  private idleAfter(): number {
    const high = this.pressureAfterMs > 0 && (this.deps.pressureHigh?.() ?? false);
    if (!high) return this.afterMs;
    return this.afterMs > 0 ? Math.min(this.afterMs, this.pressureAfterMs) : this.pressureAfterMs;
  }

  stop(): void { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  stateOf(id: number): SleepState | null { return this.live.get(id)?.state ?? null; }

  /**
   * The agent of a pane, for copying it elsewhere (`ttym agent fork`): which kind, which conversation, and the flags it
   * runs with (its own argument vector when it can be read; a sleeping pane's stored flags). null when the pane has no
   * agent conversation, running or asleep.
   */
  async describeAgent(id: number): Promise<{ kind: AgentKind; conversation: string; args: string[]; argsExact: boolean; running: boolean; sleeping: boolean } | null> {
    const session = this.deps.sessions.get(id);
    if (!session) return null;
    const meta = await this.deps.sessions.getMeta(id);
    const asleep = this.live.get(id)?.state;
    if (asleep && asleep.state !== 'failed') {
      return { kind: asleep.agent, conversation: asleep.agentSessionId, args: asleep.args ?? [], argsExact: Boolean(asleep.argsExact), running: false, sleeping: true };
    }
    const agent = findAgentProcess(await this.deps.listProcesses(), session.childPid);
    if (!agent) return null;
    const k = KINDS[agent.kind];
    const conversation = (meta[k.idKey] ?? meta[k.lastKey]) as string | null | undefined;
    if (typeof conversation !== 'string' || !conversation) return null;
    const argv = await this.deps.readArgv?.(agent.pid).catch(() => null) ?? null;
    const args = argv && argv.length > 0 ? resumeArgsFromWords(argv.slice(1)) : resumeArgsFrom(agent.command);
    return { kind: agent.kind, conversation, args, argsExact: Boolean(argv), running: true, sleeping: false };
  }
  isGated(id: number): boolean { return this.live.has(id) && this.live.get(id)!.state.state !== 'failed'; }

  /** Everything a status view needs. */
  async status(): Promise<{ sleeping: Array<{ sessionId: number } & SleepState>; reclaimedBytes: number; afterMs: number }> {
    const sleeping: Array<{ sessionId: number } & SleepState> = [];
    let reclaimed = 0;
    for (const [id, l] of this.live) {
      sleeping.push({ sessionId: id, ...l.state });
      if (l.state.state === 'sleeping') reclaimed += l.state.rssBefore;
    }
    return { sleeping, reclaimedBytes: reclaimed, afterMs: this.afterMs };
  }

  /** Restore gates and frozen screens after a server restart. */
  async restore(): Promise<void> {
    for (const id of this.deps.sessions.ids()) await this.restoreOne(id);
  }

  /**
   * 세션 하나의 재우기 상태를 되살린다. 이미 되살렸으면 아무것도 안 한다. 서버 재시작 때 세션은 하나씩 늦게
   * 돌아오므로(SessionManager.bootFinish) 세션마다 복원 직후, 그 세션으로 미뤄 둔 입력을 놓기 전에 부른다 —
   * 그러지 않으면 자는 pane에 온 입력이 문 없이 셸로 간다.
   */
  async restoreOne(id: number): Promise<void> {
    if (this.live.has(id)) return;
    const session = this.deps.sessions.get(id);
    if (!session || session.isDead) return;
    const meta = await this.deps.sessions.getMeta(id);
    const saved = meta.agentSleep as SleepState | undefined;
    if (!saved || typeof saved !== 'object' || this.live.has(id)) return;
    if (saved.state === 'failed') { this.live.set(id, { state: saved, queue: [], queuedBytes: 0, started: false, wakeStartedAt: 0 }); return; }
    // 'waking' at the time of the crash → back to sleeping; the queue is gone with the old process.
    const state: SleepState = { ...saved, state: 'sleeping' };
    let snapshot: string | undefined;
    try { snapshot = await readFile(this.snapshotPath(id), 'utf8'); } catch {}
    if (this.live.has(id)) return;
    session.freeze(snapshot);
    this.install(id, session, state);
    await this.deps.sessions.setMeta(id, { agentSleep: state });
    this.deps.log(`SLEEP restored session=${id} (${saved.state})`);
  }

  // ── entry points ──────────────────────────────────────────────────────

  /** The SessionStart hook: an agent came up in this pane. Ends a wake's first phase. */
  noteAgentStart(id: number): void {
    const l = this.live.get(id);
    if (!l) return;
    if (l.state.state === 'waking') l.started = true;
    // An agent came up in a pane marked failed: the user fixed it themselves. Clear the mark.
    if (l.state.state === 'failed') {
      this.live.delete(id);
      void this.deps.sessions.setMeta(id, { agentSleep: null }).then(() => this.deps.onState(id, null));
    }
  }

  /**
   * Put one pane's agent to sleep. A manual request skips the idle clocks but
   * never the safety checks (mid-turn, pending interaction, pinned).
   * `procs`: a process table the caller already has (the idle sweep reads one per round for all
   * panes); without it this asks `ps` itself, once, after the refusals that need no process.
   */
  async sleep(id: number, reason: 'idle' | 'manual', procs?: ProcInfo[]): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.live.get(id)?.state.state === 'failed') this.live.delete(id); // a failed wake does not block a new sleep
    if (this.live.has(id) || this.inFlight.has(id)) return { ok: false, error: 'already sleeping' };
    const session = this.deps.sessions.get(id);
    if (!session || session.isDead) return { ok: false, error: 'not found' };
    const meta = await this.deps.sessions.getMeta(id);
    const refuse = await this.refusal(id, session, meta, reason === 'idle');
    if (refuse) return { ok: false, error: refuse };
    const table = procs ?? await this.deps.listProcesses();
    const agent = findAgentProcess(table, session.childPid);
    if (!agent) return { ok: false, error: 'no agent process under this pane' };
    // Started without a shell (`--cmd claude`): taking the agent down ends the PTY, and there is no shell to type the resume into.
    if (agent.pid === session.childPid) return { ok: false, error: 'the agent is the pane itself (no shell to resume in)' };
    const kind = KINDS[agent.kind];
    const tracked = this.deps.agentView?.(id);
    const agentSessionId = (tracked?.agent?.pid === agent.pid && tracked.agent.sessionId) || (tracked?.lastSessionId?.kind === agent.kind ? tracked.lastSessionId.id : null)
      || (meta[kind.idKey] ?? meta[kind.lastKey]) as string | null | undefined;
    if (typeof agentSessionId !== 'string' || !agentSessionId) return { ok: false, error: `no ${agent.kind} session id to resume from` };
    const busy = await this.whyBusy(agent, table, session, meta, id);
    if (busy) return { ok: false, error: busy };
    // The first Ctrl-C clears the prompt, and nothing keeps what was in it: a prompt written during a long turn and
    // left unsent was wiped by an idle sleep (prod %1783, 2026-11-30). restart() already refused this; sleep did not.
    const typed = composerText(session.screenTail(session.rows), agent.kind);
    if (typed) return { ok: false, error: `unsent text in the prompt (${typed.slice(0, 30)})` };

    this.inFlight.add(id);
    let settled: ((gone: boolean) => void) | null = null;
    try {
      // the agent's own argument vector when it can be read: a value with spaces (`--settings '{…}'`) stays one word
      const argv = await this.deps.readArgv?.(agent.pid).catch(() => null) ?? null;
      const args = argv && argv.length > 0 ? resumeArgsFromWords(argv.slice(1)) : resumeArgsFrom(agent.command);
      const state: SleepState = { state: 'sleeping', since: this.now(), agent: agent.kind, agentSessionId, rssBefore: agent.rss, reason, args, ...(argv ? { argsExact: true } : {}) };
      // Freeze first: nothing that follows (Ctrl-C notices, the shell prompt) reaches a viewer.
      const snapshot = session.viewerSnapshot();
      session.freeze(snapshot);
      await writeFile(this.snapshotPath(id), snapshot).catch(() => {});
      this.install(id, session, state);
      const mine = this.live.get(id)!;
      mine.oldPid = agent.pid;
      let settle!: (gone: boolean) => void;
      mine.down = new Promise<boolean>((r) => { settle = r; });
      settled = settle;
      await this.deps.sessions.setMeta(id, { agentSleep: state });
      this.deps.onState(id, state);
      this.deps.log(`SLEEP session=${id} reason=${reason} rss=${Math.round(agent.rss / 1048576)}MB agent=${agentSessionId.slice(0, 8)}`);

      // Ctrl-C, three times. `/exit` would do, but it is a command: the transcript
      // keeps it, and every resume then shows "❯ /exit ⎿ See ya!" in the middle
      // of the conversation. Ctrl-C leaves nothing behind. The first press clears
      // a half-typed line or shows the "press again" notice, the second exits or
      // shows the notice, the third exits; one extra reaches the shell, harmless.
      for (let i = 0; i < 3; i++) {
        session.writeRaw(Buffer.from([0x03]));
        await this.delay(220);
      }

      // A key arriving meanwhile starts a wake that waits on this; it should not wait the whole 8 s for an agent
      // that ignores Ctrl-C (dev 2026-11-20: a wake mid-exit took the old process for the new one and lost every key).
      const gone = await this.waitGone(session.childPid, agent.pid, 8000, () => this.live.get(id)?.hurry === true);
      if (!gone) {
        this.deps.log(`SLEEP session=${id} ${this.live.get(id)?.hurry ? 'woken while exiting' : 'Ctrl-C ignored'} → SIGTERM`);
        this.deps.kill(agent.pid, 'SIGTERM');
        if (!(await this.waitGone(session.childPid, agent.pid, 4000))) {
          this.deps.kill(agent.pid, 'SIGKILL');
          if (!(await this.waitGone(session.childPid, agent.pid, 3000))) {
            // Could not bring it down: undo everything, the agent is still there — and so is whatever was typed
            // meanwhile, which goes to it rather than nowhere.
            const left = this.live.get(id)?.queue ?? [];
            this.uninstall(id, session);
            session.thaw();
            await this.deps.sessions.setMeta(id, { agentSleep: null });
            this.deps.onState(id, null);
            for (const chunk of left) { session.write(chunk); await this.delay(SUBMIT_GAP_MS); }
            settled?.(false);
            return { ok: false, error: 'agent did not exit' };
          }
        }
      }
      settled?.(true);
      return { ok: true };
    } finally {
      settled?.(false); // an exception on the way: a waiting wake must not hang
      this.inFlight.delete(id);
    }
  }

  /** Bring a sleeping pane's agent back. Input that arrives meanwhile is queued by the gate. */
  async wake(id: number, trigger: 'input' | 'manual' = 'manual'): Promise<{ ok: true } | { ok: false; error: string }> {
    const l = this.live.get(id);
    const session = this.deps.sessions.get(id);
    if (!l || !session || session.isDead) return { ok: false, error: 'not sleeping' };
    if (l.state.state === 'waking') return { ok: true };
    if (l.state.state === 'failed') return { ok: false, error: 'resume failed earlier; use restore' };
    // Flip before the first await: a second key arriving meanwhile must see 'waking', not start another wake.
    l.state = { ...l.state, state: 'waking', since: this.now(), queued: l.queuedBytes };
    l.started = false;
    l.wakeStartedAt = this.now();
    await this.deps.sessions.setMeta(id, { agentSleep: l.state });
    this.deps.onState(id, l.state);
    this.deps.log(`WAKE session=${id} trigger=${trigger} queued=${l.queuedBytes}B`);

    // The sleep may still be taking the old agent down. Typing the resume now would land in the old agent, and the
    // readiness check would take the old process for the new one.
    if (this.inFlight.has(id) && l.down) {
      l.hurry = true;
      const gone = await l.down;
      if (!gone || !this.live.get(id)) return { ok: false, error: 'the agent did not exit; it is still running' };
    }

    // Ctrl-U clears whatever sits on the shell line, then resume through the CLI so the
    // flag layering (config → env → argv) stays in one place. PORT= because the pane's
    // ttym may predate TTYM_PORT awareness — an env prefix is harmless everywhere.
    // 자리가 날 때까지 기다린다(WAKE_CONCURRENCY). 기다리는 동안 들어온 입력은 게이트가 큐에 담는다.
    const release = await this.wakeSlots.acquire(() =>
      this.deps.log(`WAKE session=${id} waiting for a slot (${this.wakeSlots.active} running, ${this.wakeSlots.queued + 1} queued)`));
    let ready: { ok: true } | { ok: false; error: string };
    try {
      if (!this.live.get(id) || session.isDead) return { ok: true }; // removed while it waited
      l.wakeStartedAt = this.now(); // 'ready in Ns' 는 줄 선 시간을 빼고 잰다
      session.writeRaw(Buffer.from([0x15]));
      await this.delay(100);
      // Exact words are used as they are (only filtered again). Words rebuilt from a `ps` line go through resumeArgsFrom
      // again: a pane that went to sleep before it rejoined split values and dropped a trailing `resume <id>` gets a clean
      // line too (those were whitespace words, so the join is lossless).
      const stored = !l.state.args?.length ? []
        : l.state.argsExact ? resumeArgsFromWords(l.state.args) : resumeArgsFrom(['_', ...l.state.args].join(' '));
      const extra = [...KINDS[l.state.agent].resumeExtra, ...stored].map(shellQuote).join(' ');
      session.writeRaw(Buffer.from(`PORT=${this.deps.port} ttym agent resume ${l.state.agent}${extra ? ' ' + extra : ''}\r`));
      ready = await this.waitReady(id, session);
    } finally {
      release();
    }
    const cur = this.live.get(id);
    if (!cur) return { ok: true }; // removed meanwhile (session died)
    if (!ready.ok) {
      cur.state = { ...cur.state, state: 'failed', error: ready.error };
      cur.queue = []; cur.queuedBytes = 0;
      session.inputGate = null;
      session.thaw();
      await unlink(this.snapshotPath(id)).catch(() => {});
      this.deps.resnapshot(id);
      await this.deps.sessions.setMeta(id, { agentSleep: cur.state });
      this.deps.onState(id, cur.state);
      this.deps.log(`WAKE session=${id} failed: ${ready.error}`);
      return { ok: false, error: ready.error };
    }

    session.inputGate = null;
    session.thaw();
    this.live.delete(id);
    await unlink(this.snapshotPath(id)).catch(() => {});
    this.deps.resnapshot(id);
    await this.deps.sessions.setMeta(id, { agentSleep: null });
    this.deps.onState(id, null);
    // The queue, in order, with a beat between entries so a prompt and its CR are not
    // read as one paste — the same gap the interactions path uses (it was 30 ms here
    // against 75 ms there; a queued Enter sometimes did not submit, PLAYBOOK F-4).
    for (const chunk of cur.queue) {
      session.write(chunk);
      await this.delay(SUBMIT_GAP_MS);
    }
    this.deps.log(`WAKE session=${id} ready in ${Math.round((this.now() - cur.wakeStartedAt) / 100) / 10}s, wrote ${cur.queuedBytes}B`);
    return { ok: true };
  }

  /**
   * Drop a failed wake's mark. The shell is already live (a failure thaws the pane);
   * only the record and the pill go. A pane still asleep or waking is not touched —
   * its frozen screen and queue depend on the record.
   */
  async dismiss(id: number): Promise<{ ok: true } | { ok: false; error: string }> {
    const l = this.live.get(id);
    if (!l || l.state.state !== 'failed') return { ok: false, error: l ? `${l.state.state}, not failed` : 'no failed wake here' };
    this.live.delete(id);
    await this.deps.sessions.setMeta(id, { agentSleep: null });
    this.deps.onState(id, null);
    this.deps.log(`WAKE session=${id} failure dismissed`);
    return { ok: true };
  }

  /**
   * Every pane with an agent: running (with its pid, for `ttym agent restart` to
   * read the version from) or asleep. Sleeping panes need no restart — their next
   * wake already runs whatever is installed then.
   */
  async agents(): Promise<Array<{ sessionId: number; kind: AgentKind; pid: number | null; sleeping: boolean }>> {
    const procs = await this.deps.listProcesses();
    const out: Array<{ sessionId: number; kind: AgentKind; pid: number | null; sleeping: boolean }> = [];
    for (const id of this.deps.sessions.ids()) {
      const l = this.live.get(id);
      if (l && l.state.state !== 'failed') { out.push({ sessionId: id, kind: l.state.agent, pid: null, sleeping: true }); continue; }
      const session = this.deps.sessions.get(id);
      if (!session || session.isDead) continue;
      const agent = findAgentProcess(procs, session.childPid);
      if (agent) out.push({ sessionId: id, kind: agent.kind, pid: agent.pid, sleeping: false });
    }
    return out;
  }

  /**
   * Bring a running agent down and back up on the same conversation, so it runs
   * the binary installed now. sleep + wake, with two checks of its own first:
   * sleep's Ctrl-C clears the composer, so a half-written prompt refuses; and so
   * does a pane someone typed into within RESTART_QUIET_MS.
   */
  async restart(id: number): Promise<{ ok: true; before: number; after: number | null } | { ok: false; error: string }> {
    const l = this.live.get(id);
    if (l && l.state.state !== 'failed') return { ok: false, error: 'asleep — its next wake starts the installed version' };
    const pre = await this.restartRefusal(id);
    if (!pre.ok) return pre;
    const { session, agent } = pre;

    const slept = await this.sleep(id, 'manual');
    if (!slept.ok) return slept;
    const woke = await this.wake(id, 'manual');
    if (!woke.ok) return { ok: false, error: `went down but did not come back: ${woke.error}` };
    const now = findAgentProcess(await this.deps.listProcesses(), session.childPid);
    this.deps.log(`RESTART session=${id} pid ${agent.pid} → ${now?.pid ?? '?'}`);
    return { ok: true, before: agent.pid, after: now?.pid ?? null };
  }

  /** What restart and relaunch both check before taking an agent down: a running agent with its prompt line on
   *  screen (sleep's Ctrl-C clears the composer, and a dialog or menu would eat the keys) and no typing just now. */
  private async restartRefusal(id: number): Promise<{ ok: true; session: Session; agent: ProcInfo & { kind: AgentKind } } | { ok: false; error: string }> {
    const session = this.deps.sessions.get(id);
    if (!session || session.isDead) return { ok: false, error: 'not found' };
    const agent = findAgentProcess(await this.deps.listProcesses(), session.childPid);
    if (!agent) return { ok: false, error: 'no agent process under this pane' };
    const typed = composerText(session.screenTail(session.rows), agent.kind);
    if (typed === null) return { ok: false, error: 'no prompt line on screen (a dialog, a menu, bash mode?)' };
    const sinceInput = this.now() - session.lastInputAt;
    if (session.lastInputAt && sinceInput < RESTART_QUIET_MS) return { ok: false, error: `in use (typed ${Math.round(sinceInput / 1000)}s ago)` };
    return { ok: true, session, agent: agent as ProcInfo & { kind: AgentKind } };
  }

  /**
   * Take a running agent down and bring the same conversation back up with edited launch flags (ttym agent relaunch:
   * another --model, a --settings file added or dropped). The flags are the pane's launch line from then on, so the
   * next sleep/wake keeps them. Same checks as restart; sleep refuses a busy agent or unsent text. If the new flags do
   * not come up and no agent is left under the shell, the old flags are put back the same way (rolledBack).
   */
  async relaunch(id: number, edit: LaunchEdit): Promise<
    { ok: true; before: string[]; after: string[]; pid: number | null } | { ok: false; error: string; rolledBack?: boolean; before?: string[]; after?: string[] }> {
    const l0 = this.live.get(id);
    if (l0 && l0.state.state !== 'failed') return { ok: false, error: `asleep (${l0.state.state}) — wake it first` };
    const pre = await this.restartRefusal(id);
    if (!pre.ok) return pre;
    const { session } = pre;
    const slept = await this.sleep(id, 'manual');
    if (!slept.ok) return slept;
    const l = this.live.get(id);
    if (!l) return { ok: false, error: 'went to sleep but the record is gone' };
    const before = !l.state.args?.length ? [] : l.state.argsExact ? resumeArgsFromWords(l.state.args) : resumeArgsFrom(['_', ...l.state.args].join(' '));
    const after = editLaunchArgs(before, edit);
    const old = { ...l.state };
    l.state = { ...l.state, args: after, argsExact: true };
    await this.deps.sessions.setMeta(id, { agentSleep: l.state });
    this.deps.log(`RELAUNCH session=${id} ${before.join(' ')} → ${after.join(' ')}`);
    const woke = await this.wake(id, 'manual');
    if (woke.ok) {
      const now = findAgentProcess(await this.deps.listProcesses(), session.childPid);
      return { ok: true, before, after, pid: now?.pid ?? null };
    }
    // The new line did not come up. Only with no agent under the shell is it safe to type the old one: anything
    // still running there would take the resume line as a prompt.
    const left = findAgentProcess(await this.deps.listProcesses(), session.childPid);
    if (left || session.isDead) return { ok: false, error: `new flags did not come up: ${woke.error}`, rolledBack: false, before, after };
    this.live.delete(id);
    session.freeze(session.viewerSnapshot());
    this.install(id, session, { ...old, state: 'sleeping', since: this.now() });
    await this.deps.sessions.setMeta(id, { agentSleep: this.live.get(id)!.state });
    const back = await this.wake(id, 'manual');
    this.deps.log(`RELAUNCH session=${id} rolled back: ${back.ok ? 'old flags up' : back.error}`);
    return { ok: false, error: `new flags did not come up: ${woke.error}`, rolledBack: back.ok, before, after };
  }

  /** A session ended: forget it. */
  forget(id: number): void {
    this.live.delete(id);
    void unlink(this.snapshotPath(id)).catch(() => {});
  }

  // ── internals ─────────────────────────────────────────────────────────

  private install(id: number, session: Session, state: SleepState): void {
    const l: Live = { state, queue: [], queuedBytes: 0, started: false, wakeStartedAt: 0 };
    this.live.set(id, l);
    session.inputGate = (data) => {
      const cur = this.live.get(id);
      if (!cur || cur.state.state === 'failed') return false;
      if (isPassiveInput(data)) return true; // swallowed, no wake
      if (cur.queuedBytes + data.length <= QUEUE_MAX_BYTES) { cur.queue.push(data); cur.queuedBytes += data.length; }
      else {
        // 버리는 건 어쩔 수 없지만 몰래 버리지는 않는다 — 친 글자가 사라진 이유가 화면과 로그에 남는다.
        cur.state = { ...cur.state, dropped: (cur.state.dropped ?? 0) + data.length };
        this.deps.log(`SLEEP session=${id} queue full (${QUEUE_MAX_BYTES}B): dropped ${data.length}B`);
        this.deps.onState(id, cur.state);
      }
      if (cur.state.state === 'sleeping') void this.wake(id, 'input');
      return true;
    };
  }

  private uninstall(id: number, session: Session): void {
    this.live.delete(id);
    session.inputGate = null;
  }

  /**
   * Everything that means "not idle", most authoritative first.
   *
   * Claude Code says so itself, twice. Its Stop payload (2.1.269+) lists what
   * is still alive after the turn — background bash, agents, monitors, and the
   * session crons (CronCreate, ScheduleWakeup, /loop) that will wake it later;
   * the hook forwards that as claudeInFlight, and it holds until the next Stop
   * replaces it. And ~/.claude/sessions/<pid>.json carries busy / idle /
   * waiting, where waiting names a permission prompt or dialog — which a resume
   * cannot answer. Below those: a turn opened by a prompt and not yet stopped,
   * and the process tree (a snapshot shell or caffeinate under the agent) for
   * versions whose Stop payload has no task list.
   *
   * Codex has none of this; its only signal is output within the last 10 s.
   */
  private async whyBusy(agent: ProcInfo & { kind: AgentKind }, procs: ProcInfo[], session: Session, meta: Record<string, unknown>, id?: number): Promise<string | null> {
    if (id !== undefined && this.deps.agentBusy && this.deps.agentView?.(id)?.agent?.pid === agent.pid) {
      const b = this.deps.agentBusy(id);
      if (b) return `agent is ${b}`;
      // Claude before 2.1.269 does not report background tasks in Stop: the process tree is all there is.
      const v = this.deps.agentView(id);
      if (agent.kind === 'codex' && v.agent?.source === 'tick') {
        return this.now() - session.lastOutputAt < this.t(10_000) ? 'agent is mid-turn (output in the last 10 s)' : null;
      }
      if (agent.kind === 'claude' && !v.agent?.inFlight && meta.claudeInFlight == null) {
        const child = busyChildOf(procs, agent.pid);
        if (child) return `a command is still running under the agent (${child.command.split(/\s+/).slice(0, 2).join(' ')})`;
      }
      return null;
    }
    if (agent.kind === 'codex') {
      return this.now() - session.lastOutputAt < this.t(10_000) ? 'agent is mid-turn (output in the last 10 s)' : null;
    }
    const status = await this.deps.agentStatus(agent.pid);
    if (status?.status === 'waiting') return `agent is waiting for you (${status.waitingFor ?? 'input needed'})`;
    if (status?.status === 'busy') return 'agent is busy';
    if (status?.status === 'shell') return 'a background shell is still running';
    if (meta.claudeTurnOpen === true && !turnIsStale(meta, status)) return 'agent is mid-turn';
    const inFlight = meta.claudeInFlight as InFlight | null | undefined;
    if (inFlight && typeof inFlight === 'object') {
      if (inFlight.tasks.length > 0) {
        const t = inFlight.tasks[0]!;
        return `${inFlight.tasks.length} background task${inFlight.tasks.length > 1 ? 's' : ''} running (${t.type}${t.description ? `: ${t.description}` : ''})`;
      }
      if (inFlight.crons.length > 0) {
        const c = inFlight.crons[0]!;
        return `a wakeup is scheduled (${c.schedule}${inFlight.crons.length > 1 ? ` +${inFlight.crons.length - 1}` : ''}) — sleeping would lose it`;
      }
      return null; // this Claude reports its tasks, and reports none
    }
    const busy = busyChildOf(procs, agent.pid);
    if (busy) return `a command is still running under the agent (${busy.command.split(/\s+/).slice(0, 2).join(' ')})`;
    return null;
  }

  private async refusal(id: number, session: Session, meta: Record<string, unknown>, checkIdle: boolean): Promise<string | null> {
    if (this.deps.hasPendingInteraction(id)) return 'an interaction is pending';
    if (checkIdle) {
      const idleFloor = this.idleAfter();
      if (idleFloor <= 0) return 'auto sleep is off (settings → agents)';
      const now = this.now();
      const lastIn = session.lastInputAt || this.bootAt;
      const lastOut = session.lastOutputAt || this.bootAt;
      if (now - lastIn < idleFloor) return 'input too recent';
      if (now - lastOut < idleFloor) return 'output too recent';
    }
    return null;
  }

  private async waitGone(shellPid: number, agentPid: number, ms: number, stop?: () => boolean): Promise<boolean> {
    const until = this.now() + this.t(ms);
    for (;;) {
      const procs = await this.deps.listProcesses();
      if (!procs.some((p) => p.pid === agentPid)) return true;
      if (findAgentProcess(procs, shellPid) === null) return true;
      if (this.now() >= until || stop?.()) return false;
      await this.delay(400);
    }
  }

  /**
   * Ready = the agent is up and output has been quiet for 500 ms (Claude: its prompt drawn and 300 ms quiet).
   * Up but not ready 8 s on: proceed anyway. "Up" is the
   * SessionStart hook, or — if the hook never reaches this server (a pane
   * whose env names another port) — the agent process under the shell with
   * output quiet for 2 s. Failed = no agent process 10 s in with a quiet
   * shell, or 45 s.
   */
  private async waitReady(id: number, session: Session): Promise<{ ok: true } | { ok: false; error: string }> {
    const startedAt = this.now();
    let lastProcCheck = 0;
    let startedSeenAt: number | null = null;
    for (;;) {
      await this.delay(250);
      const l = this.live.get(id);
      if (!l) return { ok: true };
      const now = this.now();
      const quietFor = now - (session.lastOutputAt || startedAt);
      if (l.started && startedSeenAt === null) startedSeenAt = now;
      // Claude is usable once its prompt is drawn. After SessionStart it redraws the whole resumed conversation
      // first, with lulls on the way; calling a 500 ms lull ready unfroze the pane before the prompt came
      // (dev 2026-11-20: in 4 of 5 wakes the prompt came 1.5–3 s after "ready").
      // (The prompt check was run on 139 prod Claude screens, 2026-11-20: all found.)
      let rows: string[] | null = null;
      // The state machine knows when the new agent is up: a new pid whose own record says idle (Claude), or a quiet
      // new Codex. No screen reading needed when it can say so.
      const tracked = this.deps.agentView?.(id)?.agent;
      if (tracked && tracked.pid !== l.oldPid) {
        if (!l.started) { l.started = true; startedSeenAt = now; }
        if (tracked.phase === 'idle' && quietFor >= this.t(300)) return { ok: true };
      }
      if (l.started) {
        if (l.state.agent !== 'claude') { if (quietFor >= this.t(500)) return { ok: true }; }
        else {
          rows = session.screenTail(session.rows).map((r) => r.map((x) => x.t).join(''));
          if (claudePromptUp(rows) && quietFor >= this.t(300)) return { ok: true };
        }
      }
      // Up but not ready after 8 s: a resume into a full context runs auto-compact for minutes, progress bar and
      // all (session 1172, 2026-09-13), or a dialog holds the screen instead of the prompt. Either takes typing,
      // so hand it the queue rather than call this a failure and drop the keys.
      if (l.started && startedSeenAt !== null && now - startedSeenAt >= this.t(8000)) {
        if (rows && !claudePromptUp(rows)) {
          const bottom = rows.filter((r) => r.trim()).slice(-4).map((r) => r.trim().slice(0, 50)).join(' | ');
          this.deps.log(`WAKE session=${id} no prompt on screen 8s after start — proceeding (bottom: ${bottom})`);
        } else this.deps.log(`WAKE session=${id} agent up but still busy after 8s — proceeding`);
        return { ok: true };
      }
      const elapsed = now - startedAt;
      if (!l.started && elapsed >= this.t(1500) && quietFor >= this.t(2000) && now - lastProcCheck >= this.t(1000)) {
        lastProcCheck = now;
        const found = findAgentProcess(await this.deps.listProcesses(), session.childPid);
        // The agent that was put to sleep is not the one coming up, however it is still listed.
        const agent = found && found.pid !== l.oldPid ? found : null;
        if (agent) {
          // Codex reports SessionStart on its first turn, not at boot — the process is the normal signal there.
          if (l.state.agent === 'claude') this.deps.log(`WAKE session=${id} agent process up (pid ${agent.pid}) but no SessionStart hook — proceeding; check the pane's TTYM_PORT`);
          l.started = true;
          continue;
        }
        if (elapsed >= this.t(10_000)) return { ok: false, error: `resume did not start: ${lastLines(session.viewerSnapshot())}` };
      }
      if (elapsed >= this.t(45_000)) return { ok: false, error: 'resume timed out' };
    }
  }

  /**
   * One pass over the idle panes. The process table is read once, lazily — only when some pane has
   * got past the idle clocks — and shared by every pane's agent lookup and busy check. A pane
   * with no agent under it costs no `ps` at all. After a pane is put to sleep the table is
   * dropped: its agent is gone and the next pane is decided on a fresh read.
   */
  private async sweep(): Promise<void> {
    if (this.idleAfter() <= 0) return;
    let put = 0;
    let table: ProcInfo[] | null = null;
    const read = this.deps.recentProcesses ?? this.deps.listProcesses;
    for (const id of this.deps.sessions.ids()) {
      if (put >= SLEEP_BATCH) break;
      if (this.live.has(id) || this.inFlight.has(id)) continue;
      const session = this.deps.sessions.get(id);
      if (!session || session.isDead) continue;
      const meta = await this.deps.sessions.getMeta(id);
      if (await this.refusal(id, session, meta, true)) continue;
      table ??= await read();
      const r = await this.sleep(id, 'idle', table);
      if (r.ok) { put++; table = null; await this.delay(3000); }
    }
  }
}

/** The last few non-empty rows of a screen, plain text — for an error message. */
function lastLines(ansi: string, n = 3): string {
  const plain = ansi.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[()][A-Za-z0-9]/g, '');
  const rows = plain.split(/\r?\n/).map((r) => r.trim()).filter(Boolean);
  return rows.slice(-n).join(' | ').slice(0, 300);
}
