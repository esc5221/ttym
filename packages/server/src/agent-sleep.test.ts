import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentSleeper, WakeSlots, busyChildOf, claudePromptUp, composerText, findAgentProcess, isInteractiveAgent, isPassiveInput, parseSleepAfter, rejoinSplitWords, resumeArgsFrom, turnIsStale, type AgentStatusFile, type ProcInfo, type SleepState, editLaunchArgs } from './agent-sleep.js';
import type { Session } from './session.js';
import type { ScreenRun } from '@ttym/protocol';

/**
 * The sleeper against a stand-in session and a scripted process table.
 * What matters: the order of writes to the shell, that input never reaches
 * the shell while asleep but comes out in order once awake, that viewers
 * are frozen and re-snapshotted, and every refusal.
 */

const SHELL = 100;
const AGENT = 101;
const claudeProc = (rss = 300 * 1048576): ProcInfo => ({ pid: AGENT, ppid: SHELL, rss, command: '/Users/x/.local/share/claude/versions/2.1.269 --dangerously-skip-permissions' });

class FakeSession {
  id: number;
  childPid = SHELL;
  isDead = false;
  inputGate: ((data: Buffer) => boolean) | null = null;
  lastInputAt = 0;
  lastOutputAt = 0;
  frozen: { snapshot: string; seq: number } | null = null;
  writes: string[] = [];   // through write() — user input
  raw: string[] = [];      // through writeRaw() — the sleeper's own commands
  resyncs = 0;
  screen = 'claude screen';
  constructor(id: number) { this.id = id; }
  write(data: Buffer) { if (this.inputGate && this.inputGate(data)) return; this.lastInputAt = Date.now(); this.writes.push(data.toString('latin1')); }
  writeRaw(data: Buffer) { this.raw.push(data.toString('latin1')); }
  viewerSnapshot() { return this.screen; }
  rows = 24;
  // Claude's prompt box, as a woken Claude draws it once it is ready.
  tail: ScreenRun[][] = [[{ t: '─'.repeat(40) }], [{ t: '❯\u00a0', fg: '#999999' }], [{ t: '─'.repeat(40) }]];
  screenTail() { return this.tail; }
  freeze(snapshot?: string) { this.frozen = { snapshot: snapshot ?? this.screen, seq: 7 }; }
  thaw() { this.frozen = null; }
  get isFrozen() { return this.frozen !== null; }
  frozenView() { return this.frozen; }
  resyncAll() { this.resyncs++; }
  /** Output arriving from the PTY (only the clock matters here). */
  output() { this.lastOutputAt = Date.now(); }
}

function harness(opts: { procs?: () => ProcInfo[]; meta?: Record<string, unknown>; pending?: boolean; config?: Record<string, string>; status?: AgentStatusFile | null; pressureHigh?: () => boolean; readArgv?: (pid: number) => Promise<string[] | null> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ttym-sleep-'));
  const session = new FakeSession(1);
  const metas = new Map<number, Record<string, unknown>>([[1, { claudeLastSessionId: 'abc-123', ...(opts.meta ?? {}) }]]);
  const events: Array<{ id: number; sleep: SleepState | null }> = [];
  const killed: Array<{ pid: number; signal: string }> = [];
  let procs = opts.procs ?? (() => [claudeProc()]);
  const logs: string[] = [];
  const sleeper = new AgentSleeper({
    sessions: {
      get: (id) => (id === 1 ? (session as unknown as Session) : undefined),
      ids: () => [1],
      getMeta: async (id) => metas.get(id) ?? {},
      setMeta: async (id, patch) => { metas.set(id, { ...(metas.get(id) ?? {}), ...patch }); },
    },
    hasPendingInteraction: () => opts.pending === true,
    pressureHigh: opts.pressureHigh,
    listProcesses: async () => procs(),
    ...(opts.readArgv ? { readArgv: opts.readArgv } : {}),
    agentStatus: async () => opts.status ?? null,
    kill: (pid, signal) => killed.push({ pid, signal }),
    onState: (id, sleep) => events.push({ id, sleep }),
    resnapshot: () => session.resyncAll(),
    port: 7692,
    runtimeDir: dir,
    log: (m) => logs.push(m),
    timeScale: 0.01, // 250 ms → 2.5 ms
  });
  sleeper.configure(opts.config ?? {});
  return {
    dir, session, sleeper, events, killed, logs,
    meta: () => metas.get(1)!,
    setProcs: (f: () => ProcInfo[]) => { procs = f; },
    /** The pane's Claude came up: what the SessionStart hook does. */
    agentStarted: () => { sleeper.noteAgentStart(1); session.output(); },
    cleanup: () => { sleeper.stop(); rmSync(dir, { recursive: true, force: true }); },
  };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe('helpers', () => {
  it('parses the idle window: minutes by default, unset means on at 30m, "off" means off', () => {
    expect(parseSleepAfter('30m')).toBe(30 * 60_000);
    expect(parseSleepAfter('2h')).toBe(2 * 3600_000);
    expect(parseSleepAfter('90s')).toBe(90_000);
    expect(parseSleepAfter('45')).toBe(45 * 60_000);
    // Never configured → the default, so a fresh install sleeps idle agents.
    expect(parseSleepAfter(undefined)).toBe(60 * 60_000);
    expect(parseSleepAfter('')).toBe(60 * 60_000);
    expect(parseSleepAfter('off')).toBe(0);
    expect(parseSleepAfter('Never')).toBe(0);
    expect(parseSleepAfter('0')).toBe(0);
    expect(parseSleepAfter('30s')).toBe(0); // under a minute reads as a mistake
    expect(parseSleepAfter('soon')).toBe(0);
  });

  it('finds the agent as a child or grandchild of the shell, by the command path', () => {
    const procs: ProcInfo[] = [
      { pid: SHELL, ppid: 1, rss: 1, command: '/bin/zsh' },
      { pid: 200, ppid: SHELL, rss: 1, command: 'node /Users/x/.local/bin/ttym agent resume claude' },
      { pid: 201, ppid: 200, rss: 5, command: '/Users/x/.local/share/cc-fixer/patched/claude-2.1.267 --resume abc' },
      { pid: 300, ppid: 1, rss: 9, command: 'claude --dangerously-skip-permissions' },
    ];
    expect(findAgentProcess(procs, SHELL)).toMatchObject({ pid: 201, kind: 'claude' });
    expect(findAgentProcess(procs, 999)).toBeNull();
    expect(findAgentProcess([{ pid: 5, ppid: SHELL, rss: 1, command: 'codex --full-auto' }], SHELL)).toMatchObject({ kind: 'codex' });
    // A path that merely contains the word inside a folder name still counts (that is how the versioned binaries look).
    expect(findAgentProcess([{ pid: 6, ppid: SHELL, rss: 1, command: '/Users/x/.local/share/claude/versions/2.1.269' }], SHELL)).toMatchObject({ kind: 'claude' });
    expect(findAgentProcess([{ pid: 7, ppid: SHELL, rss: 1, command: '/usr/bin/vim notes-about-claude.md' }], SHELL)).toBeNull();
  });

  it('finds an agent the holder started directly (no shell): the pane process itself', () => {
    expect(findAgentProcess([{ pid: SHELL, ppid: 1, rss: 1, command: 'claude --dangerously-skip-permissions' }], SHELL)).toMatchObject({ pid: SHELL, kind: 'claude' });
    // `claude -p` as the pane command is still not a conversation.
    expect(findAgentProcess([{ pid: SHELL, ppid: 1, rss: 1, command: 'claude -p hi' }], SHELL)).toBeNull();
  });

  it('resume gets the flags the agent ran with, minus the ones that name a session', () => {
    expect(resumeArgsFrom('/x/claude --dangerously-skip-permissions --model opus')).toEqual(['--dangerously-skip-permissions', '--model', 'opus']);
    expect(resumeArgsFrom('claude --resume abc --dangerously-skip-permissions')).toEqual(['--dangerously-skip-permissions']);
    // wake 를 여러 번 거친 pane 의 argv — 쌓인 중복은 저장할 때 하나로
    expect(resumeArgsFrom('claude --resume abc --dangerously-skip-permissions --dangerously-skip-permissions --fork-session --dangerously-skip-permissions'))
      .toEqual(['--dangerously-skip-permissions']); // --fork-session도 빠진다 (F-3)
    expect(resumeArgsFrom('claude -c')).toEqual([]);
    expect(resumeArgsFrom('claude --session-id x -r y --verbose')).toEqual(['--verbose']);
    expect(resumeArgsFrom('claude')).toEqual([]);
    expect(resumeArgsFrom('codex resume 01a0-9f --dangerously-bypass-approvals-and-sandbox')).toEqual(['--dangerously-bypass-approvals-and-sandbox']);
    expect(resumeArgsFrom('codex resume --last')).toEqual([]);
    expect(resumeArgsFrom('codex -c model="o3" --full-auto')).toEqual(['-c', 'model="o3"', '--full-auto']);
  });

  it('a --settings JSON that ps split on its spaces, with macOS ps vis bytes, comes back as one argument', () => {
    // what `ps -o command=` printed for `claude --settings '{"label":"GPT-6.2 Sol (Codex)","d":"a · b"}' --model fable`
    expect(resumeArgsFrom('claude --dangerously-skip-permissions --settings {"label":"GPT-6.2 Sol (Codex)","d":"a M-BM-7 b"} --model fable'))
      .toEqual(['--dangerously-skip-permissions', '--settings', '{"label":"GPT-6.2 Sol (Codex)","d":"a · b"}', '--model', 'fable']);
  });

  it('a -c value that ps split on its spaces comes back as one argument', () => {
    const provider = 'model_providers.ccx={name="ccx", base_url="http://h:1/backend-api/codex", env_key="K", http_headers={"a"="b", "c"="d"}}';
    expect(resumeArgsFrom(`/x/codex -c model_provider="ccx" -c ${provider} -c features.apps=false --dangerously-bypass-approvals-and-sandbox resume 01a1-b8`))
      .toEqual(['-c', 'model_provider="ccx"', '-c', provider, '-c', 'features.apps=false', '--dangerously-bypass-approvals-and-sandbox']); // `resume <id>` after the wrapper's flags is dropped too
    // a quoted value with a space
    expect(resumeArgsFrom('codex -c instructions="be brief" --full-auto')).toEqual(['-c', 'instructions="be brief"', '--full-auto']);
    // args a pane stored before the fix are repaired on wake
    const stored = ['-c', 'model_providers.ccx={name="ccx",', 'base_url="u",', 'env_key="K"}', '--dangerously-bypass-approvals-and-sandbox', 'resume', '01a1'];
    expect(resumeArgsFrom(['_', ...stored].join(' '))).toEqual(['-c', 'model_providers.ccx={name="ccx", base_url="u", env_key="K"}', '--dangerously-bypass-approvals-and-sandbox']);
    expect(rejoinSplitWords(['-c', 'x={a="1",', 'b="2"}', '--yolo'])).toEqual(['-c', 'x={a="1", b="2"}', '--yolo']);
    // plain words are never glued, and an unclosed value only takes what is left
    expect(rejoinSplitWords(['--model', 'opus', '[x', 'y'])).toEqual(['--model', 'opus', '[x', 'y']);
    expect(rejoinSplitWords(['k={a', '--f'])).toEqual(['k={a --f']);
  });

  it('focus reports and mouse events are passive; keys are not', () => {
    expect(isPassiveInput(Buffer.from('\x1b[I'))).toBe(true);
    expect(isPassiveInput(Buffer.from('\x1b[O\x1b[I'))).toBe(true);
    expect(isPassiveInput(Buffer.from('\x1b[<64;10;5M'))).toBe(true);
    expect(isPassiveInput(Buffer.from('a'))).toBe(false);
    expect(isPassiveInput(Buffer.from('\r'))).toBe(false);
    expect(isPassiveInput(Buffer.from('\x1b[A'))).toBe(false); // arrow key
    expect(isPassiveInput(Buffer.from(''))).toBe(false);
  });
});

describe('sleep', () => {
  let h: ReturnType<typeof harness>;
  afterEach(() => h.cleanup());

  it('refuses a prompt written but not sent — the first Ctrl-C would wipe it (prod %1783, 2026-11-30)', async () => {
    h = harness();
    const R = '─'.repeat(40);
    h.session.tail = [[{ t: R }], [{ t: '❯ 최종 dev2에 지금 한번 배포해보자. 그리고' }], [{ t: '  /gpai-qa 제대로 돌리고' }], [{ t: R }]];
    const r = await h.sleeper.sleep(1, 'manual');                 // idle and pressure sleeps take the same path after their own checks
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/^unsent text in the prompt \(최종 dev2에/) });
    expect(h.session.raw).toEqual([]);                             // no Ctrl-C went in
    expect(h.session.isFrozen).toBe(false);
  });

  it('freezes the screen, then Ctrl-C three times, and records the state once the process is gone', async () => {
    let alive = true;
    h = harness({ procs: () => (alive ? [claudeProc(256 * 1048576)] : []) });
    // The agent exits on /exit: drop it from the table once the CR is written.
    const origRaw = h.session.writeRaw.bind(h.session);
    let presses = 0;
    h.session.writeRaw = (d) => { origRaw(d); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };

    const r = await h.sleeper.sleep(1, 'manual');
    expect(r).toEqual({ ok: true });
    expect(h.session.raw).toEqual(['\x03', '\x03', '\x03']);   // never /exit: that would live on in the transcript
    expect(h.session.isFrozen).toBe(true);
    expect(h.session.frozen!.snapshot).toBe('claude screen');
    expect(existsSync(join(h.dir, 'sleep-1.ansi'))).toBe(true);
    expect(h.meta().agentSleep).toMatchObject({ state: 'sleeping', agentSessionId: 'abc-123', rssBefore: 256 * 1048576, reason: 'manual' });
    expect(h.events.at(-1)).toMatchObject({ sleep: { state: 'sleeping' } });
    expect(h.killed).toEqual([]);
  });

  it('escalates to SIGTERM then SIGKILL when Ctrl-C is ignored, and gives up cleanly if even that fails', async () => {
    h = harness();
    const r = await h.sleeper.sleep(1, 'manual');
    expect(r).toEqual({ ok: false, error: 'agent did not exit' });
    expect(h.killed.map((k) => k.signal)).toEqual(['SIGTERM', 'SIGKILL']);
    // Undone: the agent is still there, so the pane behaves as before.
    expect(h.session.isFrozen).toBe(false);
    expect(h.session.inputGate).toBeNull();
    expect(h.meta().agentSleep).toBeNull();
    expect(h.events.at(-1)!.sleep).toBeNull();
  });

  it('refuses mid-turn, with a pending interaction, without a process, without a session id', async () => {
    h = harness({ meta: { claudeTurnOpen: true } });
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: false, error: 'agent is mid-turn' });
    h.cleanup();
    h = harness({ pending: true });
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: false, error: 'an interaction is pending' });
    h.cleanup();
    h = harness({ procs: () => [] });
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: false, error: 'no agent process under this pane' });
    h.cleanup();
    h = harness({ meta: { claudeLastSessionId: null } });
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: false, error: 'no claude session id to resume from' });
    expect(h.session.isFrozen).toBe(false);
  });

  it('refuses an agent that is the pane itself — taking it down would end the PTY', async () => {
    h = harness({ procs: () => [{ pid: SHELL, ppid: 1, rss: 1, command: 'claude --dangerously-skip-permissions' }] });
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: false, error: 'the agent is the pane itself (no shell to resume in)' });
    expect(h.killed).toEqual([]);
    expect(h.session.isFrozen).toBe(false);
  });

  it('a turn the person cut short (Esc) does not keep the agent from sleeping once Claude says it is idle', async () => {
    let alive = true;
    // the hooks last reported activity at 1000; Claude's own idle came at 4000
    h = harness({
      meta: { claudeActive: true, claudeTurnOpen: true, agentActiveAt: 1000 },
      status: { status: 'idle', updatedAt: 4000 },
      procs: () => (alive ? [claudeProc()] : []),
    });
    const origRaw = h.session.writeRaw.bind(h.session);
    let presses = 0;
    h.session.writeRaw = (d) => { origRaw(d); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: true });
  });

  it('a turn that began after Claude last said idle is still a turn', async () => {
    h = harness({ meta: { claudeActive: true, claudeTurnOpen: true, agentActiveAt: 5000 }, status: { status: 'idle', updatedAt: 4000 } });
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: false, error: 'agent is mid-turn' });
  });

  it('a freshly started agent (SessionStart says active, no turn yet) may sleep', async () => {
    let alive = true;
    h = harness({ meta: { claudeActive: true, claudeSource: 'startup' }, procs: () => (alive ? [claudeProc()] : []) });
    const origRaw = h.session.writeRaw.bind(h.session);
    let presses = 0;
    h.session.writeRaw = (d) => { origRaw(d); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: true });
  });

  it('a background command under the agent (a snapshot shell, or caffeinate) refuses sleep; an MCP server does not', async () => {
    const mcp: ProcInfo = { pid: 300, ppid: AGENT, rss: 1, command: 'node /x/mcp-server.js' };
    const shell: ProcInfo = { pid: 301, ppid: AGENT, rss: 1, command: '/bin/zsh -c source /Users/x/.claude/shell-snapshots/snapshot-zsh-1.sh && eval sleep 150' };
    const caff: ProcInfo = { pid: 302, ppid: AGENT, rss: 1, command: 'caffeinate -i -t 300' };
    expect(busyChildOf([claudeProc(), mcp], AGENT)).toBeNull();
    expect(busyChildOf([claudeProc(), mcp, shell], AGENT)).toMatchObject({ pid: 301 });
    expect(busyChildOf([claudeProc(), caff], AGENT)).toMatchObject({ pid: 302 });
    h = harness({ procs: () => [claudeProc(), shell] });
    expect(await h.sleeper.sleep(1, 'manual')).toMatchObject({ ok: false, error: expect.stringContaining('a command is still running') });
    expect(h.session.isFrozen).toBe(false);
  });

  it("what Claude reports at Stop wins: a background task or a scheduled wakeup refuses; an empty report lets the tree go unchecked", async () => {
    const shell: ProcInfo = { pid: 301, ppid: AGENT, rss: 1, command: '/bin/zsh -c source /x/.claude/shell-snapshots/s.sh' };
    h = harness({ meta: { claudeInFlight: { tasks: [{ type: 'local_bash', status: 'running', description: 'sleep 150' }], crons: [], at: 1 } } });
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: false, error: '1 background task running (local_bash: sleep 150)' });
    h.cleanup();
    h = harness({ meta: { claudeInFlight: { tasks: [], crons: [{ schedule: '*/10 * * * *', recurring: true, prompt: '<<autonomous-loop-dynamic>>' }], at: 1 } } });
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: false, error: 'a wakeup is scheduled (*/10 * * * *) — sleeping would lose it' });
    h.cleanup();
    // This Claude reports its tasks and reports none: a stray shell under it (say, an MCP helper) is not a reason.
    let alive = true;
    h = harness({ meta: { claudeInFlight: { tasks: [], crons: [], at: 1 } }, procs: () => (alive ? [claudeProc(), shell] : []) });
    let presses = 0;
    h.session.writeRaw = (d) => { h.session.raw.push(d.toString('latin1')); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: true });
  });

  it("Claude's own status file: waiting (a permission prompt) and busy refuse; idle does not", async () => {
    h = harness({ status: { status: 'waiting', waitingFor: 'approve Bash' } });
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: false, error: 'agent is waiting for you (approve Bash)' });
    h.cleanup();
    h = harness({ status: { status: 'busy' } });
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: false, error: 'agent is busy' });
    h.cleanup();
    h = harness({ status: { status: 'shell' } });
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: false, error: 'a background shell is still running' });
    h.cleanup();
    let alive = true;
    h = harness({ status: { status: 'idle' }, procs: () => (alive ? [claudeProc()] : []) });
    let presses = 0;
    h.session.writeRaw = (d) => { h.session.raw.push(d.toString('latin1')); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: true });
  });

  it('codex sleeps the same way, resumes with the update check off, and counts recent output as a turn', async () => {
    let alive = true;
    h = harness({ meta: { claudeLastSessionId: null, codexSessionId: 'cdx-1' }, procs: () => (alive ? [{ pid: AGENT, ppid: SHELL, rss: 40 * 1048576, command: 'codex --dangerously-bypass-approvals-and-sandbox' }] : []) });
    let presses = 0;
    h.session.writeRaw = (d) => { h.session.raw.push(d.toString('latin1')); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };
    h.session.lastOutputAt = Date.now();
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: false, error: 'agent is mid-turn (output in the last 10 s)' });
    h.session.lastOutputAt = Date.now() - 60_000;
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: true });
    expect(h.meta().agentSleep).toMatchObject({ agent: 'codex', agentSessionId: 'cdx-1', args: ['--dangerously-bypass-approvals-and-sandbox'] });
    h.session.raw = [];
    h.session.write(Buffer.from('x'));
    await tick(5);
    expect(h.session.raw[1]).toBe('PORT=7692 ttym agent resume codex -c check_for_update_on_startup=false --dangerously-bypass-approvals-and-sandbox\r');
  });

  it("keeps the agent's own words when they can be read: a --settings value with spaces is typed back as one quoted word", async () => {
    let alive = true;
    const settings = `{"modelPicker":{"options":[{"label":"GPT-6.2 Sol (Codex)","description":"Codex through ccx · 500k context"}]}}`
    const argv = ['claude', '--resume', 'old-id', '--dangerously-skip-permissions', '--settings', settings, '--model', 'fable'];
    h = harness({
      status: { status: 'idle' },
      procs: () => (alive ? [{ ...claudeProc(), command: argv.join(' ') }] : []),
      readArgv: async (pid) => (pid === AGENT ? argv : null),
    });
    let presses = 0;
    h.session.writeRaw = (d) => { h.session.raw.push(d.toString('latin1')); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: true });
    expect(h.meta().agentSleep).toMatchObject({ argsExact: true, args: ['--dangerously-skip-permissions', '--settings', settings, '--model', 'fable'] });
    h.session.raw = [];
    h.session.write(Buffer.from('x'));
    await tick(5);
    const line = Buffer.from(h.session.raw[1]!, 'latin1').toString('utf8');
    expect(line).toBe(`PORT=7692 ttym agent resume claude --dangerously-skip-permissions --settings '${settings}' --model fable\r`);
  });
});

describe('describeAgent (ttym agent fork)', () => {
  let h: ReturnType<typeof harness>;
  afterEach(() => h.cleanup());

  it("names a running agent's conversation and its exact flags, then a sleeping one's stored flags", async () => {
    let alive = true;
    const argv = ['claude', '--resume', 'abc-123', '--dangerously-skip-permissions', '--settings', '{"a":"x y"}'];
    h = harness({ status: { status: 'idle' }, procs: () => (alive ? [{ ...claudeProc(), command: argv.join(' ') }] : []), readArgv: async () => argv });
    expect(await h.sleeper.describeAgent(1)).toEqual({ kind: 'claude', conversation: 'abc-123', args: ['--dangerously-skip-permissions', '--settings', '{"a":"x y"}'], argsExact: true, running: true, sleeping: false });
    let presses = 0;
    h.session.writeRaw = (d) => { h.session.raw.push(d.toString('latin1')); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: true });
    expect(await h.sleeper.describeAgent(1)).toMatchObject({ kind: 'claude', conversation: 'abc-123', args: ['--dangerously-skip-permissions', '--settings', '{"a":"x y"}'], running: false, sleeping: true });
  });

  it('null for a pane without an agent conversation', async () => {
    h = harness({ procs: () => [] });
    expect(await h.sleeper.describeAgent(1)).toBeNull();
    expect(await h.sleeper.describeAgent(99)).toBeNull();
  });
});

describe('wake', () => {
  let h: ReturnType<typeof harness>;
  afterEach(() => h.cleanup());

  async function asleep() {
    let alive = true;
    let woken = false; // after the sleep, a claude that appears is a new process with its own pid
    h = harness({ procs: () => (alive ? [woken ? { ...claudeProc(), pid: AGENT + 1 } : claudeProc()] : []) });
    const origRaw = h.session.writeRaw.bind(h.session);
    let presses = 0;
    h.session.writeRaw = (d) => { origRaw(d); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: true });
    h.session.raw = [];
    woken = true;
    return { setAlive: (v: boolean) => { alive = v; } };
  }

  it('the first key queues, resumes through the CLI, and is written once the agent is up and quiet', async () => {
    await asleep();
    h.session.write(Buffer.from('hel'));
    h.session.write(Buffer.from('lo\r'));
    expect(h.session.writes).toEqual([]);                          // nothing reached the shell
    await tick(5);
    expect(h.session.raw).toEqual(['\x15', 'PORT=7692 ttym agent resume claude --dangerously-skip-permissions\r']);
    expect(h.meta().agentSleep).toMatchObject({ state: 'waking' });
    expect(h.session.isFrozen).toBe(true);                         // still frozen while the shell echoes
    // Input during the wake queues too.
    h.session.write(Buffer.from(' more'));
    h.agentStarted();
    await tick(60);
    expect(h.session.isFrozen).toBe(false);
    expect(h.session.resyncs).toBe(1);
    expect(h.session.writes).toEqual(['hel', 'lo\r', ' more']);   // in order, after the resync
    expect(h.session.inputGate).toBeNull();
    expect(h.meta().agentSleep).toBeNull();
    expect(existsSync(join(h.dir, 'sleep-1.ansi'))).toBe(false);
    expect(h.events.at(-1)!.sleep).toBeNull();
  });

  it('passive input (focus, mouse) neither wakes nor queues', async () => {
    await asleep();
    h.session.write(Buffer.from('\x1b[I'));
    h.session.write(Buffer.from('\x1b[<64;3;3M'));
    await tick(5);
    expect(h.session.raw).toEqual([]);
    expect(h.meta().agentSleep).toMatchObject({ state: 'sleeping' });
  });

  it('a manual wake with nothing queued just resumes', async () => {
    await asleep();
    const p = h.sleeper.wake(1, 'manual');
    await tick(5);
    h.agentStarted();
    expect(await p).toEqual({ ok: true });
    expect(h.session.writes).toEqual([]);
    expect(h.session.resyncs).toBe(1);
  });

  it('an agent that comes up without its hook reaching us still counts as started (process under the shell, shell quiet)', async () => {
    const { setAlive } = await asleep();
    h.session.write(Buffer.from('x'));
    await tick(5);
    setAlive(true);              // claude appears under the shell; no SessionStart ever arrives
    await tick(120);
    expect(h.meta().agentSleep).toBeNull();
    expect(h.session.writes).toEqual(['x']);
    expect(h.logs.some((m) => /no SessionStart hook/.test(m))).toBe(true);
  });

  it('an agent that comes up but never goes quiet (auto-compact on resume) still gets its queue after a grace period', async () => {
    await asleep();
    h.session.write(Buffer.from('typed while asleep'));
    await tick(5);
    h.agentStarted();
    // Output keeps flowing: a progress bar repainting, over the prompt.
    h.session.tail = [[{ t: '✻ Compacting conversation… (esc to interrupt)' }]];
    const noisy = setInterval(() => h.session.output(), 1);
    await tick(150);
    clearInterval(noisy);
    expect(h.meta().agentSleep).toBeNull();
    expect(h.session.writes).toEqual(['typed while asleep']);
    expect(h.session.isFrozen).toBe(false);
    expect(h.logs.some((m) => /8s after start — proceeding \(bottom: ✻ Compacting/.test(m))).toBe(true);
  });

  it('a resume that never starts is reported as failed, the pane is thawed so the shell is visible, the queue is dropped', async () => {
    await asleep();
    h.session.screen = 'zsh: command not found: claude\n~ ❯';
    h.session.write(Buffer.from('x'));
    // Wait past the 10 s (scaled) no-start window; no SessionStart arrives, no process appears.
    await tick(200);
    expect(h.meta().agentSleep).toMatchObject({ state: 'failed' });
    expect(String((h.meta().agentSleep as SleepState).error)).toContain('resume did not start');
    expect(String((h.meta().agentSleep as SleepState).error)).toContain('command not found');
    expect(h.session.isFrozen).toBe(false);
    expect(h.session.resyncs).toBe(1);
    expect(h.session.inputGate).toBeNull();
    expect(h.session.writes).toEqual([]);
    // A failed pane refuses a second wake and points at restore.
    expect(await h.sleeper.wake(1)).toEqual({ ok: false, error: 'resume failed earlier; use restore' });
  });

  it('dismiss clears a failed mark (record, push, gate state) and refuses anything else', async () => {
    await asleep();
    expect(await h.sleeper.dismiss(2)).toEqual({ ok: false, error: 'no failed wake here' });
    expect(await h.sleeper.dismiss(1)).toEqual({ ok: false, error: 'sleeping, not failed' });
    expect(h.session.isFrozen).toBe(true);
    h.session.write(Buffer.from('x'));
    await tick(200);
    expect(h.meta().agentSleep).toMatchObject({ state: 'failed' });
    expect(await h.sleeper.dismiss(1)).toEqual({ ok: true });
    expect(h.meta().agentSleep).toBeNull();
    expect(h.sleeper.stateOf(1)).toBeNull();
    expect(h.events.at(-1)).toEqual({ id: 1, sleep: null });
    expect(await h.sleeper.dismiss(1)).toEqual({ ok: false, error: 'no failed wake here' });
  });
});

describe('auto sleep', () => {
  let h: ReturnType<typeof harness>;
  afterEach(() => h.cleanup());

  it('on by default — a fresh server sleeps idle panes without any config', async () => {
    h = harness();  // no config at all
    expect(await h.sleeper.sleep(1, 'idle')).toEqual({ ok: false, error: 'input too recent' }); // the window applies, not "off"
    h.cleanup();
    h = harness({ config: { 'agent-sleep-after': 'off' } });
    expect(await h.sleeper.sleep(1, 'idle')).toEqual({ ok: false, error: 'auto sleep is off (settings → agents)' });
  });

  it('with a window set, sleeps only once input and output are both older than it', async () => {
    let alive = true;
    h = harness({ procs: () => (alive ? [claudeProc()] : []), config: { 'agent-sleep-after': '1m' } });
    const origRaw = h.session.writeRaw.bind(h.session);
    let presses = 0;
    h.session.writeRaw = (d) => { origRaw(d); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };
    h.session.lastInputAt = Date.now();
    h.session.lastOutputAt = Date.now() - 120_000;
    expect(await h.sleeper.sleep(1, 'idle')).toEqual({ ok: false, error: 'input too recent' });
    h.session.lastInputAt = Date.now() - 120_000;
    h.session.lastOutputAt = Date.now();
    expect(await h.sleeper.sleep(1, 'idle')).toEqual({ ok: false, error: 'output too recent' });
    h.session.lastOutputAt = Date.now() - 120_000;
    expect(await h.sleeper.sleep(1, 'idle')).toEqual({ ok: true });
    expect(h.meta().agentSleep).toMatchObject({ reason: 'idle' });
  });

  it('a pane with no recorded activity counts from the sleeper boot, not from zero', async () => {
    h = harness({ config: { 'agent-sleep-after': '1m' } });
    expect(await h.sleeper.sleep(1, 'idle')).toEqual({ ok: false, error: 'input too recent' });
  });
});

describe('sleep on memory pressure (opt-in)', () => {
  let h: ReturnType<typeof harness>;
  afterEach(() => h?.cleanup());

  it('with auto sleep off, sleeps only while pressure is high and only past the pressure window', async () => {
    let high = false;
    let alive = true;
    h = harness({
      procs: () => (alive ? [claudeProc()] : []),
      config: { 'agent-sleep-after': 'off', 'agent-sleep-on-pressure': '2m' },
      pressureHigh: () => high,
    });
    const origRaw = h.session.writeRaw.bind(h.session);
    let presses = 0;
    h.session.writeRaw = (d) => { origRaw(d); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };
    h.session.lastInputAt = Date.now() - 180_000;
    h.session.lastOutputAt = Date.now() - 180_000;
    expect(await h.sleeper.sleep(1, 'idle')).toEqual({ ok: false, error: 'auto sleep is off (settings → agents)' });
    high = true;
    h.session.lastOutputAt = Date.now() - 60_000;
    expect(await h.sleeper.sleep(1, 'idle')).toEqual({ ok: false, error: 'output too recent' });
    h.session.lastOutputAt = Date.now() - 180_000;
    expect(await h.sleeper.sleep(1, 'idle')).toEqual({ ok: true });
  });

  it('without the key nothing changes under pressure', async () => {
    h = harness({ config: { 'agent-sleep-after': 'off' }, pressureHigh: () => true });
    h.session.lastInputAt = Date.now() - 3_600_000;
    h.session.lastOutputAt = Date.now() - 3_600_000;
    expect(await h.sleeper.sleep(1, 'idle')).toEqual({ ok: false, error: 'auto sleep is off (settings → agents)' });
  });

  it('with both set, pressure shortens the window', async () => {
    let high = false;
    h = harness({ config: { 'agent-sleep-after': '30m', 'agent-sleep-on-pressure': '2m' }, pressureHigh: () => high });
    h.session.lastInputAt = Date.now() - 300_000;
    h.session.lastOutputAt = Date.now() - 300_000;
    expect(await h.sleeper.sleep(1, 'idle')).toEqual({ ok: false, error: 'input too recent' });
    high = true;
    const r = await h.sleeper.sleep(1, 'idle');
    expect('error' in r ? r.error : null).not.toBe('input too recent');
  });
});

describe('idle sweep reads the process table once', () => {
  /** N panes, each its own shell pid; `agentIn` names the ones that run a claude. */
  function many(n: number, agentIn: number[], extra: { recent?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'ttym-sweep-'));
    const sessions = new Map<number, FakeSession>();
    const metas = new Map<number, Record<string, unknown>>();
    for (let i = 1; i <= n; i++) {
      const s = new FakeSession(i);
      s.childPid = 1000 + i * 10;
      s.lastInputAt = Date.now() - 3_600_000;
      s.lastOutputAt = Date.now() - 3_600_000;
      sessions.set(i, s);
      metas.set(i, { claudeLastSessionId: `sid-${i}` });
    }
    const table: ProcInfo[] = agentIn.map((i) => ({ pid: 1000 + i * 10 + 1, ppid: 1000 + i * 10, rss: 300 * 1048576, command: '/Users/x/.local/share/claude/versions/2.1.269' }));
    const calls = { list: 0, recent: 0 };
    let alive = true;
    const sleeper = new AgentSleeper({
      sessions: {
        get: (id) => sessions.get(id) as unknown as Session | undefined,
        ids: () => [...sessions.keys()],
        getMeta: async (id) => metas.get(id) ?? {},
        setMeta: async (id, patch) => { metas.set(id, { ...(metas.get(id) ?? {}), ...patch }); },
      },
      hasPendingInteraction: () => false,
      listProcesses: async () => { calls.list++; return alive ? table : []; },
      ...(extra.recent ? { recentProcesses: async () => { calls.recent++; return table; } } : {}),
      agentStatus: async () => ({ status: 'idle' as const }),
      kill: () => {},
      onState: () => {},
      resnapshot: () => {},
      port: 7692,
      runtimeDir: dir,
      log: () => {},
      timeScale: 0.01,
    });
    sleeper.configure({ 'agent-sleep-after': '1m' });
    // The first Ctrl-C takes the agent down, as it does in the real thing.
    for (const s of sessions.values()) s.writeRaw = (d) => { s.raw.push(d.toString('latin1')); if (d.toString('latin1') === '\x03') alive = false; };
    const sweep = () => (sleeper as unknown as { sweep(): Promise<void> }).sweep();
    return { sleeper, sessions, calls, sweep, cleanup: () => { sleeper.stop(); rmSync(dir, { recursive: true, force: true }); } };
  }

  it('168 idle shell panes with no agent cost one ps, not one each', async () => {
    const m = many(168, []);
    await m.sweep();
    expect(m.calls.list).toBe(1);
    m.cleanup();
  });

  it('no pane past the idle clocks → no ps at all', async () => {
    const m = many(5, [1]);
    for (const s of m.sessions.values()) s.lastInputAt = Date.now();
    await m.sweep();
    expect(m.calls.list).toBe(0);
    m.cleanup();
  });

  it('uses recentProcesses for the sweep, and listProcesses only for waiting out the agent', async () => {
    const m = many(20, [3], { recent: true });
    await m.sweep();
    expect(m.calls.recent).toBe(2); // one read, one fresh read after pane 3 went down
    expect(m.sessions.get(3)!.raw.filter((r) => r === '\x03').length).toBeGreaterThan(0);
    expect(m.calls.list).toBeGreaterThan(0); // waitGone asks what is true now
    m.cleanup();
  });

  it('decides each pane as before: the pane with an agent sleeps, the others are skipped', async () => {
    const m = many(6, [4]);
    await m.sweep();
    expect(m.sleeper.stateOf(4)).toMatchObject({ state: 'sleeping', reason: 'idle' });
    for (const id of [1, 2, 3, 5, 6]) expect(m.sleeper.stateOf(id)).toBeNull();
    m.cleanup();
  });

  it('a manual sleep still reads ps itself', async () => {
    const m = many(1, [1]);
    expect(await m.sleeper.sleep(1, 'manual')).toEqual({ ok: true });
    expect(m.calls.list).toBeGreaterThan(0);
    m.cleanup();
  });
});

describe('restart', () => {
  let h: ReturnType<typeof harness>;
  afterEach(() => h.cleanup());

  it('a sleeping pane comes back frozen on its saved screen with the gate installed; a mid-wake pane goes back to sleeping', async () => {
    let alive = true;
    h = harness({ procs: () => (alive ? [claudeProc()] : []) });
    const origRaw = h.session.writeRaw.bind(h.session);
    let presses = 0;
    h.session.writeRaw = (d) => { origRaw(d); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: true });
    const saved = { ...(h.meta().agentSleep as SleepState), state: 'waking' as const };

    // "Restart": a new sleeper over the same dir and meta, a fresh session object.
    const session2 = new FakeSession(1);
    session2.screen = 'shell prompt after restart';
    const metas = new Map([[1, { claudeLastSessionId: 'abc-123', agentSleep: saved }]]);
    const sleeper2 = new AgentSleeper({
      sessions: { get: () => session2 as unknown as Session, ids: () => [1], getMeta: async () => metas.get(1)!, setMeta: async (_id, p) => { metas.set(1, { ...metas.get(1)!, ...p }); } },
      hasPendingInteraction: () => false, listProcesses: async () => [], agentStatus: async () => null, kill: () => {}, onState: () => {}, resnapshot: () => {},
      port: 7692, runtimeDir: h.dir, log: () => {}, timeScale: 0.01,
    });
    await sleeper2.restore();
    expect(session2.isFrozen).toBe(true);
    expect(session2.frozen!.snapshot).toBe('claude screen');        // the saved screen, not the shell
    expect(session2.inputGate).not.toBeNull();
    expect(metas.get(1)!.agentSleep).toMatchObject({ state: 'sleeping' });
    const st = await sleeper2.status();
    expect(st.sleeping).toHaveLength(1);
    expect(st.reclaimedBytes).toBe(300 * 1048576);
    sleeper2.stop();
  });
});

describe('which agent processes can sleep', () => {
  const SHELL = 100;
  it('a claude or codex subcommand is not a conversation (F-6)', () => {
    expect(findAgentProcess([{ pid: 7, ppid: SHELL, rss: 1, command: 'claude auth login' }], SHELL)).toBeNull();
    expect(findAgentProcess([{ pid: 8, ppid: SHELL, rss: 1, command: 'codex login' }], SHELL)).toBeNull();
    expect(isInteractiveAgent('claude -p "summarize"', 'claude')).toBe(false);
    expect(isInteractiveAgent('codex exec "run tests"', 'codex')).toBe(false);
    expect(isInteractiveAgent('claude --dangerously-skip-permissions', 'claude')).toBe(true);
    expect(isInteractiveAgent('claude "fix the auth bug"', 'claude')).toBe(true);
    expect(isInteractiveAgent('codex resume 01a0 --full-auto', 'codex')).toBe(true);
  });

  it('resume does not fork again on every wake (F-3)', () => {
    expect(resumeArgsFrom('claude --resume abc --fork-session --dangerously-skip-permissions')).toEqual(['--dangerously-skip-permissions']);
    expect(resumeArgsFrom('codex fork 01a0 --full-auto')).toEqual(['--full-auto']);
  });
});

describe('agent restart (run the installed binary)', () => {
  let h: ReturnType<typeof harness>;
  afterEach(() => h?.cleanup());

  it('reads the prompt line: typed text counts, placeholders and suggestions do not', () => {
    const rule: ScreenRun[] = [{ t: '────────', fg: '#888888' }];
    expect(composerText([rule, [{ t: '❯\u00a0', fg: '#999999' }], rule], 'claude')).toBe('');
    expect(composerText([rule, [{ t: '❯\u00a0', fg: '#999999' }, { t: 'fix the tests' }], rule], 'claude')).toBe('fix the tests');
    expect(composerText([[{ t: '❯\u00a0', fg: '#999999' }, { t: 'Try "refactor"', fg: '#999999' }]], 'claude')).toBe('');
    // Codex: the placeholder is dim
    expect(composerText([[{ t: '›', b: 1 }, { t: ' ' }, { t: 'Ask Codex to do anything', d: 1 }]], 'codex')).toBe('');
    expect(composerText([[{ t: '›', b: 1 }, { t: ' ttym agent resume' }], [{ t: '  ttym agent resume' }]], 'codex')).toBe('ttym agent resume');
    // An earlier ❯ in the scrollback is not the prompt; the last one is.
    expect(composerText([[{ t: '❯ old prompt' }], [{ t: 'answer' }], [{ t: '❯\u00a0', fg: '#999999' }]], 'claude')).toBe('');
    // Typed text Claude colours (a slash command) still counts; only the mark's grey and dim are placeholders.
    expect(composerText([[{ t: '❯\u00a0', fg: '#999999' }, { t: '/model default', fg: '#b1b9f9' }]], 'claude')).toBe('/model default');
    // No prompt line (a dialog, bash mode "!"): unknown, not empty.
    expect(composerText([[{ t: 'no prompt here' }]], 'claude')).toBeNull();
    expect(composerText([[{ t: '!', fg: '#fd5db1' }, { t: ' ls' }]], 'claude')).toBeNull();
    // Inside Claude's box: bash mode counts, and an older ❯ above the box is not the prompt.
    const asked: ScreenRun[] = [{ t: '❯ Reply with exactly: OK' }];
    expect(composerText([asked, rule, [{ t: '!', fg: '#fd5db1' }, { t: ' ls' }], rule], 'claude')).toBe('ls');
    expect(composerText([asked, rule, [{ t: '❯\u00a0', fg: '#999999' }], rule], 'claude')).toBe('');
  });

  it('goes down and comes back on the same conversation, reporting both pids', async () => {
    let pid: number | null = AGENT;
    h = harness({ procs: () => (pid ? [{ ...claudeProc(), pid }] : []) });
    let presses = 0;
    h.session.writeRaw = (d) => {
      const text = d.toString('latin1');
      h.session.raw.push(text);
      if (text === '\x03' && ++presses === 2) pid = null;
      if (text.includes('ttym agent resume')) setTimeout(() => { pid = 202; h.agentStarted(); }, 5);
    };
    const r = await h.sleeper.restart(1);
    expect(r).toEqual({ ok: true, before: AGENT, after: 202 });
    expect(h.session.raw).toEqual(['\x03', '\x03', '\x03', '\x15', 'PORT=7692 ttym agent resume claude --dangerously-skip-permissions\r']);
    expect(h.meta().agentSleep).toBeNull();
    expect(h.session.isFrozen).toBe(false);
  });

  it('refuses unsent text (Ctrl-C would clear it), recent typing, a sleeping pane, and whatever sleep refuses', async () => {
    h = harness();
    h.session.tail = [[{ t: '❯ ' }, { t: 'half a prompt' }]];
    expect(await h.sleeper.restart(1)).toEqual({ ok: false, error: 'unsent text in the prompt (half a prompt)' });
    expect(h.session.raw).toEqual([]);
    h.session.tail = [[{ t: 'Do you want to proceed?' }]];
    expect(await h.sleeper.restart(1)).toEqual({ ok: false, error: 'no prompt line on screen (a dialog, a menu, bash mode?)' });
    h.session.tail = [[{ t: '❯\u00a0', fg: '#999999' }]];
    h.session.lastInputAt = Date.now() - 2000;
    expect(await h.sleeper.restart(1)).toMatchObject({ ok: false, error: expect.stringMatching(/^in use \(typed \ds ago\)$/) });
    h.cleanup();
    h = harness({ status: { status: 'busy' } });
    expect(await h.sleeper.restart(1)).toEqual({ ok: false, error: 'agent is busy' });
    h.cleanup();
    h = harness({ procs: () => [] });
    expect(await h.sleeper.restart(1)).toEqual({ ok: false, error: 'no agent process under this pane' });
  });

  it('lists running agents with their pid and sleeping ones without', async () => {
    let alive = true;
    h = harness({ procs: () => (alive ? [claudeProc()] : []) });
    expect(await h.sleeper.agents()).toEqual([{ sessionId: 1, kind: 'claude', pid: AGENT, sleeping: false }]);
    let presses = 0;
    h.session.writeRaw = (d) => { h.session.raw.push(d.toString('latin1')); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: true });
    expect(await h.sleeper.agents()).toEqual([{ sessionId: 1, kind: 'claude', pid: null, sleeping: true }]);
    expect(await h.sleeper.restart(1)).toEqual({ ok: false, error: 'asleep — its next wake starts the installed version' });
  });
});

describe('relaunch (ttym agent relaunch: same conversation, edited launch flags)', () => {
  let h: ReturnType<typeof harness>;
  afterEach(() => h?.cleanup());

  it('edits the launch line: every --model goes, the new one is appended; route files come and go', () => {
    expect(editLaunchArgs(['--model', 'haiku', '--dangerously-skip-permissions'], { model: 'sonnet' }))
      .toEqual(['--dangerously-skip-permissions', '--model', 'sonnet']);
    expect(editLaunchArgs(['--model=haiku', '-n', 'x'], { model: 'gpt-6.2-astra', addSettings: '/r/relay.json' }))
      .toEqual(['-n', 'x', '--settings', '/r/relay.json', '--model', 'gpt-6.2-astra']);
    // dropping the route file keeps any other --settings
    expect(editLaunchArgs(['--settings', '/p/own.json', '--settings', '/r/relay.json', '--model', 'gpt-6.2-astra'],
      { model: 'opus', removeSettings: ['/r/relay.json'] })).toEqual(['--settings', '/p/own.json', '--model', 'opus']);
    // adding a file that is already there does not double it
    expect(editLaunchArgs(['--settings', '/r/relay.json'], { addSettings: '/r/relay.json' })).toEqual(['--settings', '/r/relay.json']);
  });

  it('takes the agent down and resumes it with the new flags, which stay the launch line', async () => {
    let pid: number | null = AGENT;
    h = harness({ procs: () => (pid ? [{ ...claudeProc(), pid }] : []), readArgv: async () => ['claude', '--model', 'haiku', '--dangerously-skip-permissions'] });
    let presses = 0;
    h.session.writeRaw = (d) => {
      const text = d.toString('latin1');
      h.session.raw.push(text);
      if (text === '\x03' && ++presses === 2) pid = null;
      if (text.includes('ttym agent resume')) setTimeout(() => { pid = 303; h.agentStarted(); }, 5);
    };
    const r = await h.sleeper.relaunch(1, { model: 'sonnet' });
    expect(r).toEqual({ ok: true, before: ['--model', 'haiku', '--dangerously-skip-permissions'], after: ['--dangerously-skip-permissions', '--model', 'sonnet'], pid: 303 });
    expect(h.session.raw.at(-1)).toBe('PORT=7692 ttym agent resume claude --dangerously-skip-permissions --model sonnet\r');
    expect(h.meta().agentSleep).toBeNull();
    expect(h.session.isFrozen).toBe(false);
  });

  it('puts the old flags back when the new ones do not come up and nothing is left under the shell', async () => {
    let pid: number | null = AGENT;
    h = harness({ procs: () => (pid ? [{ ...claudeProc(), pid }] : []), readArgv: async () => ['claude', '--model', 'haiku'] });
    let presses = 0;
    h.session.writeRaw = (d) => {
      const text = d.toString('latin1');
      h.session.raw.push(text);
      if (text === '\x03' && ++presses === 2) pid = null;
      // the new line exits at once (bad flag); the old one comes up
      if (text.includes('--model haiku')) setTimeout(() => { pid = 404; h.agentStarted(); }, 5);
    };
    const r = await h.sleeper.relaunch(1, { model: 'no-such-model' });
    expect(r).toMatchObject({ ok: false, rolledBack: true, after: ['--model', 'no-such-model'] });
    const resumes = h.session.raw.filter((x) => x.includes('ttym agent resume'));
    expect(resumes).toEqual(['PORT=7692 ttym agent resume claude --model no-such-model\r', 'PORT=7692 ttym agent resume claude --model haiku\r']);
    expect(h.meta().agentSleep).toBeNull();
  });

  it('does not type the old line into an agent that is still up', async () => {
    let pid: number | null = AGENT;
    h = harness({ procs: () => (pid ? [{ ...claudeProc(), pid }] : []), readArgv: async () => ['claude', '--model', 'haiku'] });
    let presses = 0;
    h.session.writeRaw = (d) => {
      const text = d.toString('latin1');
      h.session.raw.push(text);
      if (text === '\x03' && ++presses === 2) pid = null;
      if (text.includes('no-such-model')) pid = 505; // a process comes up but never reports or draws a prompt
    };
    const r = await h.sleeper.relaunch(1, { model: 'no-such-model' });
    // a new process is up (found by the process check) → the wake proceeds; nothing to roll back
    expect(r.ok === true || (r as any).rolledBack === false).toBe(true);
    expect(h.session.raw.filter((x) => x.includes('--model haiku'))).toEqual([]);
  });

  it('refuses what restart refuses', async () => {
    h = harness();
    h.session.tail = [[{ t: '❯ ' }, { t: 'half a prompt' }]];
    expect(await h.sleeper.relaunch(1, { model: 'sonnet' })).toEqual({ ok: false, error: 'unsent text in the prompt (half a prompt)' });
    h.cleanup();
    h = harness({ status: { status: 'busy' } });
    expect(await h.sleeper.relaunch(1, { model: 'sonnet' })).toEqual({ ok: false, error: 'agent is busy' });
    expect(h.session.raw).toEqual([]);
  });
});

describe('turnIsStale', () => {
  const open = { claudeActive: true, claudeTurnOpen: true, agentActiveAt: 10_000 };

  it('is true when Claude went idle after the last activity the hooks reported', () => {
    expect(turnIsStale(open, { status: 'idle', updatedAt: 12_000 })).toBe(true);
  });

  it('is false while the idle is not later than the activity, or only barely', () => {
    expect(turnIsStale(open, { status: 'idle', updatedAt: 9_000 })).toBe(false);
    expect(turnIsStale(open, { status: 'idle', updatedAt: 10_500 })).toBe(false);
  });

  it('is false while Claude says busy or waiting, or says nothing', () => {
    expect(turnIsStale(open, { status: 'busy', updatedAt: 99_000 })).toBe(false);
    expect(turnIsStale(open, { status: 'waiting', updatedAt: 99_000 })).toBe(false);
    expect(turnIsStale(open, null)).toBe(false);
    expect(turnIsStale(open, { status: 'idle' })).toBe(false);
  });

  it('measures from the turn start, not the liveness stamp a tool call just refreshed (Esc right after a tool)', () => {
    const afterTool = { claudeActive: true, claudeTurnOpen: true, claudeTurnAt: 10_000, agentActiveAt: 40_000 };
    expect(turnIsStale(afterTool, { status: 'idle', updatedAt: 40_700 })).toBe(true);
    expect(turnIsStale(afterTool, { status: 'idle', updatedAt: 10_500 })).toBe(false);
  });

  it("counts Claude's `shell` (idle, a background shell still running) as the turn being over", () => {
    expect(turnIsStale(open, { status: 'shell', updatedAt: 12_000 })).toBe(true);
  });

  it('has nothing to clear when no turn is open', () => {
    expect(turnIsStale({ claudeActive: false, claudeTurnOpen: false, agentActiveAt: 1 }, { status: 'idle', updatedAt: 99_000 })).toBe(false);
  });

  it('treats a flag with no stamp at all (a fossil) as stale once Claude is idle', () => {
    expect(turnIsStale({ claudeActive: true }, { status: 'idle', updatedAt: 5 })).toBe(true);
  });
});

describe('claudePromptUp', () => {
  const R = '─'.repeat(40);
  it('sees the prompt box at the bottom, with a titled top rule and a footer', () => {
    expect(claudePromptUp(['⏺ PONG-1', '', R, '❯ ', R, '  ⏵⏵ bypass permissions on', ''])).toBe(true);
    expect(claudePromptUp(['──── my-session ' + R, '❯ hello', R])).toBe(true);
    expect(claudePromptUp([R, '! ls', R])).toBe(true);
  });
  it('does not take a redrawn conversation for the prompt', () => {
    expect(claudePromptUp(['❯ Reply with exactly: PONG-1', '⏺ PONG-1', '✻ Baked for 2s'])).toBe(false);
    expect(claudePromptUp([R, '⏺ some answer', R])).toBe(false);   // rules, but not the prompt between them
    expect(claudePromptUp([R, '❯ ', R, ...Array(12).fill('text below')])).toBe(false); // box far above the bottom
  });
});

describe('wake readiness and the sleep/wake race', () => {
  let h: ReturnType<typeof harness>;
  afterEach(() => h?.cleanup());
  const R = '─'.repeat(40);
  const rowsOf = (lines: string[]): ScreenRun[][] => lines.map((t) => [{ t }]);

  it('a resumed Claude is ready only once its prompt is drawn, not at the first lull of the redraw', async () => {
    let alive = true; let woken = false;
    h = harness({ procs: () => (alive ? [woken ? { ...claudeProc(), pid: AGENT + 1 } : claudeProc()] : []) });
    const origRaw = h.session.writeRaw.bind(h.session); let presses = 0;
    h.session.writeRaw = (d) => { origRaw(d); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: true });
    woken = true;
    h.session.tail = rowsOf(['❯ old question', '⏺ old answer']);   // the conversation being redrawn
    h.session.write(Buffer.from('x'));
    await tick(5); alive = true; h.agentStarted();
    await tick(15);                                                  // quiet > 0.3 s (scaled), still no prompt
    expect(h.session.writes).toEqual([]);
    h.session.tail = rowsOf(['⏺ old answer', R, '❯ ', R, '  ⏵⏵ bypass permissions on']);
    h.session.output();
    await tick(30);
    expect(h.session.writes).toEqual(['x']);
    expect(h.logs.some((m) => /no prompt on screen/.test(m))).toBe(false);
  });

  it('a Claude that never draws its prompt (a dialog) gets the queue 8 s after it started, and says what was on screen', async () => {
    let alive = true; let woken = false;
    h = harness({ procs: () => (alive ? [woken ? { ...claudeProc(), pid: AGENT + 1 } : claudeProc()] : []) });
    const origRaw = h.session.writeRaw.bind(h.session); let presses = 0;
    h.session.writeRaw = (d) => { origRaw(d); if (d.toString('latin1') === '\x03' && ++presses === 2) alive = false; };
    expect(await h.sleeper.sleep(1, 'manual')).toEqual({ ok: true });
    woken = true;
    h.session.tail = rowsOf(['Do you trust the files in this folder?', '❯ 1. Yes, proceed']);
    h.session.write(Buffer.from('1'));
    await tick(5); alive = true; h.agentStarted();
    await tick(40);                                                  // 4 s scaled: still waiting for a prompt
    expect(h.session.writes).toEqual([]);
    await tick(80);
    expect(h.session.writes).toEqual(['1']);
    expect(h.logs.some((m) => /no prompt on screen 8s after start .*trust the files/.test(m))).toBe(true);
  });

  it('a key during the sleep waits for the old agent to exit (terminating it early), then resumes; the old pid is not the new agent', async () => {
    let old = true; let fresh = false;
    h = harness({ procs: () => [...(old ? [claudeProc()] : []), ...(fresh ? [{ ...claudeProc(), pid: AGENT + 1 }] : [])] });
    const origKill = h.killed.push.bind(h.killed);
    h.killed.push = (...k) => { if (k[0]!.signal === 'SIGTERM') old = false; return origKill(...k); };
    let resumeWhileOld: boolean | null = null;
    const origRaw = h.session.writeRaw.bind(h.session);
    h.session.writeRaw = (d) => { origRaw(d); if (d.toString('latin1').includes('agent resume')) resumeWhileOld = old; };
    const sleeping = h.sleeper.sleep(1, 'manual');                   // old agent ignores Ctrl-C
    await tick(10);
    h.session.write(Buffer.from('x'));                               // wakes while the old one still runs
    expect(await sleeping).toEqual({ ok: true });
    expect(h.killed[0]).toEqual({ pid: AGENT, signal: 'SIGTERM' });
    expect(h.logs.some((m) => /woken while exiting/.test(m))).toBe(true);
    await tick(10);
    expect(resumeWhileOld).toBe(false);                              // typed only after the old agent was gone
    fresh = true; h.agentStarted();
    await tick(60);
    expect(h.session.writes).toEqual(['x']);
  });

  it('an agent that will not exit gets what was typed meanwhile, instead of it being lost', async () => {
    h = harness();                                                   // never exits, even on SIGKILL
    const sleeping = h.sleeper.sleep(1, 'manual');
    await tick(10);
    h.session.write(Buffer.from('typed'));
    expect(await sleeping).toEqual({ ok: false, error: 'agent did not exit' });
    await tick(10);
    expect(h.session.writes).toEqual(['typed']);
    expect(h.session.raw.some((r) => r.includes('agent resume'))).toBe(false);
    expect(h.meta().agentSleep).toBeNull();
  });
});

describe('WakeSlots (동시 깨우기 상한)', () => {
  it('상한까지는 바로 자리를 주고, 넘는 것은 줄을 세워 앞의 것이 놓을 때 순서대로 준다', async () => {
    const slots = new WakeSlots(2);
    const order: string[] = [];
    const waits: string[] = [];
    const a = await slots.acquire(); order.push('a');
    const b = await slots.acquire(); order.push('b');
    const pc = slots.acquire(() => waits.push('c')).then((r) => { order.push('c'); return r; });
    const pd = slots.acquire(() => waits.push('d')).then((r) => { order.push('d'); return r; });
    await tick(1);
    expect(order).toEqual(['a', 'b']);
    expect(waits).toEqual(['c', 'd']);
    expect(slots.active).toBe(2);
    expect(slots.queued).toBe(2);
    a(); a();                              // 두 번 놓아도 한 자리만 돌아간다
    const c = await pc;
    expect(order).toEqual(['a', 'b', 'c']);
    expect(slots.active).toBe(2);
    expect(slots.queued).toBe(1);
    b();
    const d = await pd;
    expect(order).toEqual(['a', 'b', 'c', 'd']);
    c(); d();
    expect(slots.active).toBe(0);
    expect(slots.queued).toBe(0);
  });
});

describe('동시 깨우기 상한 (pane 두 개, 상한 1)', () => {
  it('두 번째 pane 은 첫 번째가 준비될 때까지 resume 을 치지 않고, 그 뒤 정상으로 깨어난다', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ttym-wake2-'));
    const mk = (id: number, shell: number) => { const s = new FakeSession(id); s.childPid = shell; return s; };
    const s1 = mk(1, 100), s2 = mk(2, 200);
    const sessions = new Map<number, FakeSession>([[1, s1], [2, s2]]);
    const alive = new Map<number, boolean>([[1, true], [2, true]]);
    const woken = new Map<number, boolean>([[1, false], [2, false]]);
    const metas = new Map<number, Record<string, unknown>>([[1, { claudeLastSessionId: 'a' }], [2, { claudeLastSessionId: 'b' }]]);
    const proc = (id: number): ProcInfo => {
      const shell = sessions.get(id)!.childPid;
      return { pid: shell + (woken.get(id) ? 2 : 1), ppid: shell, rss: 300 * 1048576, command: '/x/claude --dangerously-skip-permissions' };
    };
    const logs: string[] = [];
    const sleeper = new AgentSleeper({
      sessions: {
        get: (id) => sessions.get(id) as unknown as Session | undefined,
        ids: () => [1, 2],
        getMeta: async (id) => metas.get(id) ?? {},
        setMeta: async (id, patch) => { metas.set(id, { ...(metas.get(id) ?? {}), ...patch }); },
      },
      hasPendingInteraction: () => false,
      listProcesses: async () => [1, 2].filter((id) => alive.get(id)).map(proc),
      agentStatus: async () => null,
      kill: () => {},
      onState: () => {},
      resnapshot: () => {},
      port: 7692,
      runtimeDir: dir,
      log: (m) => logs.push(m),
      timeScale: 0.01,
      wakeConcurrency: 1,
    });
    sleeper.configure({});
    try {
      for (const [id, s] of sessions) {
        const orig = s.writeRaw.bind(s); let presses = 0;
        s.writeRaw = (d) => { orig(d); if (d.toString('latin1') === '\x03' && ++presses === 2) alive.set(id, false); };
        expect(await sleeper.sleep(id, 'manual')).toEqual({ ok: true });
        s.raw = []; woken.set(id, true);
      }
      s1.write(Buffer.from('one'));
      s2.write(Buffer.from('two'));
      await tick(10);
      const resumed = (s: FakeSession) => s.raw.some((r) => r.includes('ttym agent resume'));
      expect(resumed(s1)).toBe(true);
      expect(resumed(s2)).toBe(false);                       // 줄 서 있다
      expect(metas.get(2)!.agentSleep).toMatchObject({ state: 'waking' });
      expect(logs.some((m) => /session=2 waiting for a slot/.test(m))).toBe(true);
      alive.set(1, true); sleeper.noteAgentStart(1); s1.output();
      await tick(80);
      expect(metas.get(1)!.agentSleep).toBeNull();
      expect(s1.writes).toEqual(['one']);
      expect(resumed(s2)).toBe(true);                        // 앞의 것이 준비되자 시작
      alive.set(2, true); sleeper.noteAgentStart(2); s2.output();
      await tick(80);
      expect(metas.get(2)!.agentSleep).toBeNull();           // 기다린 만큼 실패로 치지 않는다
      expect(s2.writes).toEqual(['two']);
    } finally {
      sleeper.stop(); rmSync(dir, { recursive: true, force: true });
    }
  });
});
