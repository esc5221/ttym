import { spawn, execSync, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, openSync, statSync, realpathSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import process from 'node:process';
const __dirname = dirname(fileURLToPath(import.meta.url));
import { readPid, GLOBAL, EXIT, getPort, apiBase, legacyBody, fetchJson, fetchPatch, fetchPost, fetchDelete, fetchRequest, ensureCompatibleServer, hasFlag, readOption, printOutput, encodeFrame, encodeDataFrame, decodeFrame, parseFrameJson, CMD, encoder, decoder, HOME_DIR, PID_FILE, LOG_FILE, SERVER_JS, HOLDER_BIN, HTTP_TIMEOUT_MS, ATTACH_RETRY_MS, DETACH_KEY } from './common.js';
import { dedupeFlags } from '@ttym/protocol';
import { resolveCurrentWorkspace, findWorkspaceBySessionId, listWorkspaces, resolveAddress, resolveWorkspace, ensureDefaultWorkspace, createWorkspaceMember } from './addresses.js';
import { findConversation, runningCopies } from './conversations.js';
// 이 파일은 C4b 분할로 main.ts에서 나왔다 — 동작 이동 없음, 구조 이동만.
// ───── Agent Integration ─────

export const AGENTS = {
  claude: {
    name: 'Claude Code',
    settingsPath: resolve(process.env.HOME || '/tmp', '.claude', 'settings.json'),
    metaKey: 'claudeSessionId',
    lastMetaKey: 'claudeLastSessionId',
    hooks: [
      {
        event: 'SessionStart',
        matcher: '',
        command: resolve(__dirname, '..', 'scripts', 'ttym-claude-hook.sh'),
      },
      // Turn start. Without it, claudeActive was set once at SessionStart and
      // cleared by the first Stop — the liveness stamp then never refreshed
      // and agent activity was invisible from the second turn on.
      {
        event: 'UserPromptSubmit',
        matcher: '',
        command: resolve(__dirname, '..', 'scripts', 'ttym-claude-activity-hook.sh'),
      },
      // The same script for what happens inside a turn (it reads the event from the payload):
      // tool calls keep a long turn's liveness fresh — it aged out at fifteen minutes mid-work —
      // and PermissionRequest says a prompt is up, bypassPermissions panes included. A subagent's
      // end closes its own prompt. Notification is the older versions' only word for a prompt.
      ...['PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'Notification', 'SubagentStop'].map((event) => ({
        event,
        matcher: '',
        command: resolve(__dirname, '..', 'scripts', 'ttym-claude-activity-hook.sh'),
      })),
      {
        event: 'Stop',
        matcher: '',
        command: `${resolve(__dirname, '..', 'scripts', 'ttym-claude-stop-hook.sh')} Stop`,
      },
      // A turn that ends without an answer still has to end the wait. Without
      // these, `await` on a failed or closed session blocks until its timeout.
      {
        event: 'StopFailure',
        matcher: '',
        command: `${resolve(__dirname, '..', 'scripts', 'ttym-claude-stop-hook.sh')} StopFailure`,
      },
      {
        event: 'SessionEnd',
        matcher: '',
        command: `${resolve(__dirname, '..', 'scripts', 'ttym-claude-stop-hook.sh')} SessionEnd`,
      },
    ],
    resumeArgs: (sid) => ['claude', '--resume', sid],
    resumeFlagsEnv: 'TTYM_CLAUDE_RESUME_FLAGS',
    resumeFlagsConfig: 'agent-claude-resume-flags',
    // The pane already ran claude in this folder, so the trust question is
    // settled. Asking again breaks wake: since 2.1.261 the dialog defaults to
    // "No, exit" and the queued Enter kills the agent. settings.json env does
    // not cover the home directory — the process env does.
    resumeEnv: { CLAUDE_CODE_SANDBOXED: '1' },
  },
  codex: {
    name: 'Codex CLI (experimental)',
    settingsPath: resolve(process.env.CODEX_HOME || resolve(process.env.HOME || '/tmp', '.codex'), 'hooks.json'),
    metaKey: 'codexSessionId',
    lastMetaKey: 'codexLastSessionId',
    hooks: [
      // 인라인 명령이 아니라 스크립트인 이유: Codex 는 SessionStart hook 의
      // stdout 을 자기 JSON 으로 읽는다. 예전 명령이 부르던 `ttym meta` 는
      // 세션 메타를 stdout 에 찍었고, 올바른 JSON이지만 스키마가 달라
      // "invalid session start JSON output" 이 매번 났다. 스크립트는 아무것도
      // 출력하지 않는다.
      {
        event: 'SessionStart',
        matcher: '',
        command: resolve(__dirname, '..', 'scripts', 'ttym-codex-hook.sh'),
      },
      {
        event: 'Stop',
        matcher: '',
        command: resolve(__dirname, '..', 'scripts', 'ttym-codex-stop-hook.sh'),
      },
    ],
    resumeArgs: (sid) => ['codex', 'resume', sid],
    resumeFlagsEnv: 'TTYM_CODEX_RESUME_FLAGS',
    resumeFlagsConfig: 'agent-codex-resume-flags',
  },
};

/** resume 명령을 만든다.
 *
 *  세 군데서 플래그가 들어온다. 뒤로 갈수록 세다:
 *    config   ~/.ttym/config 의 agent-*-resume-flags — 설정 창에서 고치는 그 값.
 *             env 와 달리 셸에 안 매달려서, 이미 떠 있는 pane 에서도 먹는다
 *             (pane 의 env 는 세션 만들 때 화석화된다).
 *    env      TTYM_*_RESUME_FLAGS — 이 셸에서만 다르게 하고 싶을 때
 *    extra    명령줄에 직접 적은 것
 *
 *  같은 플래그가 겹치면 뒤엣것이 이기는 건 에이전트 CLI 의 몫이다. 우리는
 *  순서만 보장한다.
 *
 *  값까지 똑같은 플래그는 마지막 것 하나만 남긴다(dedupeFlags). 절전이 돌려준
 *  argv 에 지난번 config 가 이미 들어 있어서, 안 거르면 wake 마다 하나씩 쌓인다.
 */
export function buildResumeArgs(options) {
  const { baseArgs, config = '', env = '', extra = [] } = options;
  const split = (text) => String(text || '').split(/\s+/).filter(Boolean);
  return [...baseArgs, ...dedupeFlags([...split(config), ...split(env), ...extra])];
}


/** The name a Claude conversation was given (/rename): the last customTitle in its transcript, or null. */
function claudeTitleOf(path: string): string | null {
  try {
    const text = readFileSync(path, 'utf8');
    const all = [...text.matchAll(/"customTitle":"((?:[^"\\]|\\.)*)"/g)];
    return all.length ? JSON.parse(`"${all[all.length - 1]![1]}"`) : null;
  } catch { return null; }
}

/** Claude flags without the session name (`-n X`, `--name X`, `--name=X`). */
export function withoutNameFlag(flags: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const t = flags[i]!;
    if (t === '-n' || t === '--name') { i++; continue; }
    if (t.startsWith('--name=')) continue;
    out.push(t);
  }
  return out;
}

function shellWord(arg: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** 설치 위치와 무관하게 알아본다 — 레포·release 설치본·worktree의 ttym이 각자 다른 절대경로를 쓴다. */
function hookScriptOf(command: string): string {
  return (command.trim().split(/\s+/)[0] ?? '').split('/').pop() ?? '';
}

/** The old inline `… | xargs ttym meta $TTYM_SESSION_ID --codex-session {}` hooks. Still ours (uninstall removes them),
 *  but not current: they stamp *LastStartedAt, which made every pane that ever ran Codex read as Codex. Install replaces them. */
export function isLegacyHook(command, cfg) {
  return (cfg.metaKey === 'claudeSessionId'
      && command.includes('TTYM_SESSION_ID')
      && (command.includes('--claude-session') || command.includes('--clear-claude-session')))
    || (cfg.metaKey === 'codexSessionId'
      && command.includes('TTYM_SESSION_ID')
      && (command.includes('--codex-session') || command.includes('--clear-codex-session')));
}

function isCurrentHook(command, cfg) {
  return cfg.hooks.some((hook) => command === hook.command || (hookScriptOf(command).startsWith('ttym-') && hookScriptOf(command) === hookScriptOf(hook.command) && command.trim().split(/\s+/).slice(1).join(' ') === hook.command.trim().split(/\s+/).slice(1).join(' ')));
}

function isttymHook(command, cfg) {
  return isCurrentHook(command, cfg) || isLegacyHook(command, cfg);
}

function isHookInstalled(cfg) {
  try {
    const settings = JSON.parse(readFileSync(cfg.settingsPath, 'utf8'));
    return cfg.hooks.every((wanted) => {
      const entries = settings?.hooks?.[wanted.event] || [];
      return entries.some((entry) => {
        const sameMatcher = (entry.matcher ?? '') === (wanted.matcher ?? '');
        return sameMatcher && entry.hooks?.some((hook) => isCurrentHook(hook.command || '', cfg));
      });
    });
  } catch { return false; }
}

export function agentInstall(cfg) {
  let settings: Record<string, any> = {};
  try { settings = JSON.parse(readFileSync(cfg.settingsPath, 'utf8')); } catch {}

  if (!settings.hooks) settings.hooks = {};

  let changed = false;
  for (const wanted of cfg.hooks) {
    if (!Array.isArray(settings.hooks[wanted.event])) settings.hooks[wanted.event] = [];

    let target = settings.hooks[wanted.event].find((entry) => (entry.matcher ?? '') === (wanted.matcher ?? ''));
    if (!target) {
      target = { matcher: wanted.matcher, hooks: [] } as { matcher: string; hooks: unknown[] };
      settings.hooks[wanted.event].push(target);
    }
    if (!Array.isArray(target.hooks)) target.hooks = [];

    const before = target.hooks.length;
    target.hooks = target.hooks.filter((hook) => !isLegacyHook(hook.command || '', cfg));
    if (target.hooks.length < before) changed = true;
    if (target.hooks.some((hook) => isCurrentHook(hook.command || '', cfg))) continue;
    target.hooks.push({ type: 'command', command: wanted.command, timeout: 5 });
    changed = true;
  }

  if (!changed) {
    console.log(`${cfg.name} hook already installed`);
    return;
  }

  if (existsSync(cfg.settingsPath)) {
    writeFileSync(cfg.settingsPath + '.bak', readFileSync(cfg.settingsPath));
  }
  mkdirSync(dirname(cfg.settingsPath), { recursive: true });
  writeFileSync(cfg.settingsPath, JSON.stringify(settings, null, 2) + '\n');
  console.log(`${cfg.name} hook installed`);
  console.log(`  file:  ${cfg.settingsPath}`);
}

function agentUninstall(cfg) {
  let settings: Record<string, any> = {};
  try { settings = JSON.parse(readFileSync(cfg.settingsPath, 'utf8')); } catch {}

  let removed = false;
  for (const wanted of cfg.hooks) {
    const entries = settings?.hooks?.[wanted.event] || [];
    for (const entry of entries) {
      if (!Array.isArray(entry.hooks)) continue;
      const before = entry.hooks.length;
      entry.hooks = entry.hooks.filter((hook) => !isttymHook(hook.command || '', cfg));
      if (entry.hooks.length < before) removed = true;
    }
  }

  if (!removed) {
    console.log(`${cfg.name} hook not found`);
    return;
  }

  if (existsSync(cfg.settingsPath)) {
    writeFileSync(cfg.settingsPath + '.bak', readFileSync(cfg.settingsPath));
  }
  writeFileSync(cfg.settingsPath, JSON.stringify(settings, null, 2) + '\n');
  console.log(`${cfg.name} hook uninstalled`);
}

/**
 * 훅이 없으면 ttym은 pane의 에이전트를 모른다 — 연결(resume)·await·sleep 전부. 그런데 실패는
 * "no agent session linked" 한 줄로만 나와서 원인을 알 수 없었다(외부 사용자 피드백). 원인과
 * 고치는 명령을 같이 말한다.
 */
function hookHint(): string[] {
  const missing = Object.entries(AGENTS).filter(([, cfg]) => !isHookInstalled(cfg)).map(([key]) => key);
  if (missing.length === 0) return [];
  return [
    `hooks not installed for: ${missing.join(', ')} — ttym links a pane to its agent through them.`,
    ...missing.map((key) => `  run: ttym agent install ${key}`),
    '  agents started before the hooks were installed stay unlinked; restart them, or bring one in with',
    '  ttym agent adopt <conversation-id>',
    ...(missing.includes('codex') ? ['  codex asks once to trust the new hooks ("Hooks need review") on its next start.'] : []),
  ];
}

/** 같은 대화가 이미 돌고 있으면 멈춘다 — 두 곳에서 이어 쓰면 기록이 갈라진다. --force면 경고만. */
function refuseIfRunning(conv, force: boolean) {
  const copies = runningCopies(conv).filter((c) => c.pid !== process.pid);
  if (copies.length === 0) return;
  const lines = [`this ${conv.kind} conversation is already running:`, ...copies.map((c) => `  pid ${c.pid}  ${c.detail}`)];
  if (force) { for (const l of lines) console.error(`warning: ${l}`); return; }
  for (const l of lines) console.error(l);
  console.error('stop that one first, or pass --force to run a second copy anyway');
  process.exit(EXIT.FAIL);
}

function resolveAgent(name) {
  if (name && !AGENTS[name]) {
    console.error(`unknown agent: ${name}`);
    console.error(`available: ${Object.keys(AGENTS).join(', ')}`);
    process.exit(EXIT.USAGE);
  }
  return name ? AGENTS[name] : null;
}

export async function cmdAgent() {
  const action = process.argv[3];
  // For `resume`, argv[4] may be an agent name OR a flag for the underlying agent.
  // If it starts with '-', treat it as a flag and leave agentName auto-detected.
  const argv4 = process.argv[4];
  const agentName = argv4 && !argv4.startsWith('-') ? argv4 : undefined;
  const extraArgs = action === 'resume'
    ? process.argv.slice(agentName ? 5 : 4).filter((a) => a !== '--')
    : [];

  // ── status ──
  if (action === 'status') {
    for (const [key, cfg] of Object.entries(AGENTS)) {
      const installed = isHookInstalled(cfg);
      console.log(`  ${key}: ${installed ? 'installed' : 'not installed'} (${cfg.settingsPath})`);
    }
    // Sleeping panes and what they gave back, if a server is up.
    try {
      const st = await fetchJson(getPort(), '/api/agent-sleep');
      if (st) {
        const mb = (n) => `${Math.round(n / 1048576)}MB`;
        console.log(`  sleep: ${st.afterMs > 0 ? `auto after ${Math.round(st.afterMs / 60000)}m` : 'auto off'}, ${st.sleeping.length} pane(s), ${mb(st.reclaimedBytes)} reclaimed`);
        for (const s of st.sleeping) {
          const age = Math.round((Date.now() - s.since) / 60000);
          console.log(`    %${s.sessionId}  ${s.state.padEnd(8)}  ${mb(s.rssBefore)}  ${age}m  ${s.reason}${s.error ? `  ${s.error}` : ''}`);
        }
      }
    } catch {}
    return;
  }

  // ── sleep / wake / dismiss <addr> ──
  if (action === 'sleep' || action === 'wake' || action === 'dismiss') {
    const addr = process.argv[4];
    const port = getPort();
    let sessionId;
    let label;
    if (addr && !addr.startsWith('-')) {
      const target = await resolveAddress(port, addr);
      sessionId = target.sessionId; label = target.label;
    } else {
      const sid = process.env.TTYM_SESSION_ID;
      if (!sid) { console.error(`usage: ttym agent ${action} <ws:name|:name|%id>  (or run inside a pane)`); process.exit(EXIT.USAGE); }
      sessionId = parseInt(sid, 10); label = `%${sid}`;
    }
    const data = await fetchPost(port, `/api/sessions/${sessionId}/${action}`, {});
    if (hasFlag('--json')) return printOutput({ session: label, sessionId, ...data }, true);
    if (!data || data.error) { console.error(`${action} ${label}: ${data?.error ?? 'no response'}`); process.exit(EXIT.FAIL); }
    if (action === 'sleep') console.log(`${label} asleep — ${Math.round((data.sleep?.rssBefore ?? 0) / 1048576)}MB given back; any input wakes it`);
    else if (action === 'wake') console.log(`${label} awake`);
    else console.log(`${label} failed-wake notice cleared`);
    return;
  }

  // ── restart <addr>... | --stale ──
  if (action === 'restart') return agentRestart(process.argv.slice(4));
  // ── relaunch <addr> --model m [--route relay|direct] ──
  if (action === 'relaunch') return agentRelaunch(process.argv.slice(4));

  // ── install / uninstall ──
  if (action === 'install' || action === 'uninstall') {
    if (!agentName) {
      console.error(`usage: ttym agent ${action} <${Object.keys(AGENTS).join('|')}>`);
      process.exit(EXIT.USAGE);
    }
    const cfg = resolveAgent(agentName);
    return action === 'install' ? agentInstall(cfg) : agentUninstall(cfg);
  }

  // ── info ──
  if (action === 'info') {
    const sid = agentName || process.env.TTYM_SESSION_ID;
    if (!sid || isNaN(parseInt(sid, 10))) {
      console.error('usage: ttym agent info [session-id]');
      console.error('  (or run inside a ttym session)');
      process.exit(EXIT.USAGE);
    }
    const port = getPort();
    try {
      const meta = await fetchJson(port, `/api/sessions/${parseInt(sid, 10)}/meta`);
      let found = false;
      for (const [key, cfg] of Object.entries(AGENTS)) {
        const active = meta?.[cfg.metaKey];
        const last = meta?.[cfg.lastMetaKey];
        if (active) {
          console.log(`  ${key}: ${active} (active)`);
          found = true;
        } else if (last) {
          console.log(`  ${key}: ${last} (last)`);
          found = true;
        }
      }
      if (!found) {
        console.log('no agent session linked');
        for (const l of hookHint()) console.log(l);
        return;
      }
    } catch {
      console.error('failed to connect to ttym server');
      process.exit(EXIT.NO_SERVER);
    }
    return;
  }

  // ── resume ──
  if (action === 'resume') {
    const sid = process.env.TTYM_SESSION_ID;
    if (!sid) {
      console.error('ttym agent resume must be run inside a ttym session');
      process.exit(EXIT.FAIL);
    }
    const port = getPort();
    let meta;
    try {
      meta = await fetchJson(port, `/api/sessions/${parseInt(sid, 10)}/meta`);
    } catch {
      console.error('failed to connect to ttym server');
      process.exit(EXIT.NO_SERVER);
    }

    // Find which agent to resume
    let targetCfg = null;
    let targetSessionId = null;

    if (agentName) {
      // Explicit agent
      const cfg = resolveAgent(agentName);
      targetSessionId = meta?.[cfg.metaKey] || meta?.[cfg.lastMetaKey];
      if (!targetSessionId) {
        console.error(`no ${cfg.name} session linked to this ttym session`);
        for (const l of hookHint()) console.error(l);
        process.exit(EXIT.NOT_FOUND);
      }
      targetCfg = cfg;
    } else {
      // Auto-detect: try active first, then last session
      for (const [, cfg] of Object.entries(AGENTS)) {
        if (meta?.[cfg.metaKey]) {
          targetCfg = cfg;
          targetSessionId = meta[cfg.metaKey];
          break;
        }
      }
      if (!targetCfg) {
        for (const [, cfg] of Object.entries(AGENTS)) {
          if (meta?.[cfg.lastMetaKey]) {
            targetCfg = cfg;
            targetSessionId = meta[cfg.lastMetaKey];
            break;
          }
        }
      }
      if (!targetCfg) {
        console.error('no agent session linked to this ttym session');
        for (const l of hookHint()) console.error(l);
        process.exit(EXIT.NOT_FOUND);
      }
    }
    const kind = targetCfg === AGENTS.codex ? 'codex' : 'claude';
    const conv = findConversation(targetSessionId, kind);
    if (conv) refuseIfRunning(conv, extraArgs.includes('--force'));

    // 설정 창에서 정한 기본 플래그. 서버가 없으면 그냥 없는 셈 치고 간다 —
    // resume 자체는 위에서 meta 를 받아온 뒤라 여기까지 왔으면 대개 살아 있다.
    let configFlags = '';
    if (targetCfg.resumeFlagsConfig) {
      try {
        const config = await fetchJson(port, '/api/config');
        configFlags = config?.values?.[targetCfg.resumeFlagsConfig] || '';
      } catch {}
    }
    const args = buildResumeArgs({
      baseArgs: targetCfg.resumeArgs(targetSessionId),
      config: configFlags,
      env: targetCfg.resumeFlagsEnv ? process.env[targetCfg.resumeFlagsEnv] : '',
      extra: extraArgs.filter((a) => a !== '--force'),
    });
    console.log(`resuming ${targetCfg.name}: ${args.join(' ')}`);
    const child = spawn(args[0], args.slice(1), {
      stdio: 'inherit',
      env: { ...process.env, ...(targetCfg.resumeEnv || {}) },
    });
    child.on('exit', (code) => process.exit(code ?? 0));
    return;
  }

  // ── adopt <conversation-id> ──
  // 밖(다른 터미널·tmux)에서 돌던 대화를 ttym pane으로 가져온다. 새 pane을 그 대화의 cwd에 만들고
  // 셸에서 resume을 친다 — 셸 위라서 나중에 sleep/wake도 된다. 원래 프로세스가 살아 있으면 멈춘다.
  if (action === 'adopt') {
    const id = process.argv[4];
    const args = process.argv.slice(5);
    if (!id || id.startsWith('-')) {
      console.error('usage: ttym agent adopt <conversation-id> [--name <member>] [--to <workspace>] [--force]');
      console.error('  finds the Claude Code or Codex conversation, opens a pane in its folder and resumes it there');
      process.exit(EXIT.USAGE);
    }
    const conv = findConversation(id);
    if (!conv) {
      console.error(`no Claude Code or Codex conversation with id ${id}`);
      console.error('  looked in ~/.claude/projects and $CODEX_HOME/sessions (default ~/.codex/sessions)');
      process.exit(EXIT.NOT_FOUND);
    }
    const force = args.includes('--force');
    refuseIfRunning(conv, force);
    const port = getPort();
    await ensureCompatibleServer(port);
    const to = readOption(args, '--to');
    const workspace = to ? await resolveWorkspace(port, to)
      : process.env.TTYM_SESSION_ID ? await resolveCurrentWorkspace(port) : await ensureDefaultWorkspace(port);
    const cfg = AGENTS[conv.kind];
    let configFlags = '';
    try { configFlags = (await fetchJson(port, '/api/config'))?.values?.[cfg.resumeFlagsConfig] || ''; } catch {}
    const resume = buildResumeArgs({ baseArgs: cfg.resumeArgs(conv.id), config: configFlags, env: process.env[cfg.resumeFlagsEnv] || '' });
    const envPrefix = Object.entries(('resumeEnv' in cfg ? cfg.resumeEnv : {}) as Record<string, string>).map(([k, v]) => `${k}=${v}`);
    const line = [...envPrefix, ...resume].map(shellWord).join(' ');
    const { member, session } = await createWorkspaceMember(port, workspace, {
      name: readOption(args, '--name') || undefined,
      role: 'agent',
      cwd: conv.cwd && existsSync(conv.cwd) ? conv.cwd : undefined,
      cols: 170, rows: 50,
    });
    await fetchPost(port, `/api/sessions/${session.id}/send`, { data: `${line}\n` });
    const addr = `${workspace.name}:${member.name}`;
    if (hasFlag('--json')) return printOutput({ member: addr, sessionId: session.id, kind: conv.kind, conversation: conv.id, cwd: conv.cwd, command: line }, true);
    console.log(`adopted ${conv.kind} ${conv.id} into ${addr} (%${session.id})`);
    if (conv.cwd && !existsSync(conv.cwd)) console.log(`  its folder is gone (${conv.cwd}); started in the default folder`);
    console.log(`  ${line}`);
    if (!isHookInstalled(cfg)) for (const l of hookHint()) console.log(l);
    return;
  }

  // ── fork <addr | conversation-id> ──
  // 같은 대화를 새 세션 id로 갈라 새 pane에서 잇는다. 원본은 그대로 돈다(adopt와 달리 거절하지 않는다 — 기록을 복사하므로).
  // pane 주소를 주면 서버가 그 pane의 대화와 실제 실행 플래그를 알려 준다(GET /api/sessions/:id/agent).
  // 새 workspace(--to)는 원본 workspace의 stream으로 만들고 바로 오른쪽에 둔다 — stream이 없으면 웹이 미분류로 따로 그린다.
  // Claude는 새 id가 잡히면 /rename으로 이름을 붙인다: 메시지 없는 fork는 transcript가 안 써져서, 재웠다 깨우면 대화를 못 찾는다(F-3).
  if (action === 'fork') {
    const src = process.argv[4];
    const args = process.argv.slice(5);
    if (!src || src.startsWith('-')) {
      console.error('usage: ttym agent fork <ws:name | %id | conversation-id> [--to <workspace>] [--after <workspace>] [--stream <name>] [--name <member>] [--title <name>]');
      console.error('  a copy of that conversation under a new id, in a new pane of its folder; the original keeps running');
      process.exit(EXIT.USAGE);
    }
    const port = getPort();
    await ensureCompatibleServer(port);
    const workspaces = await listWorkspaces(port);
    let kind: 'claude' | 'codex' | null = null;
    let conversation = '';
    let flags: string[] = [];
    let srcWs: any = null;
    let srcLabel = src;
    if (src.startsWith('%') || src.startsWith('#') || src.includes(':')) {
      const a = await resolveAddress(port, src);
      srcLabel = a.label;
      const info = await fetchJson(port, `/api/sessions/${a.sessionId}/agent`).catch(() => null);
      if (!info || info.error || !info.conversation) {
        console.error(`no Claude Code or Codex conversation in ${a.label}${info?.error ? ` (${info.error})` : ''}`);
        process.exit(EXIT.NOT_FOUND);
      }
      kind = info.kind; conversation = info.conversation; flags = Array.isArray(info.args) ? info.args : [];
      srcWs = findWorkspaceBySessionId(workspaces, a.sessionId);
    } else {
      conversation = src;
    }
    const conv = findConversation(conversation, kind ?? undefined);
    if (!conv) {
      console.error(`no Claude Code or Codex conversation with id ${conversation} (its transcript is not on this machine)`);
      process.exit(EXIT.NOT_FOUND);
    }
    kind = conv.kind;

    // where: an existing workspace, a new one (same stream as the source, right after it), or the source's own
    const to = readOption(args, '--to');
    let workspace: any;
    let createdWs = false;
    if (to) {
      const found = workspaces.find((w) => w.name === to || w.id === to);
      if (found) workspace = await resolveWorkspace(port, found.id);
      else {
        const stream = readOption(args, '--stream') ?? srcWs?.map?.stream ?? null;
        workspace = await fetchPost(port, '/api/workspaces', { id: randomUUID().slice(0, 8), name: to, layout: { type: 'pane', sessionId: 0 }, members: [], ...(stream ? { map: { stream } } : {}) });
        if (workspace?.error) { console.error(`could not create workspace ${to}: ${workspace.error}`); process.exit(EXIT.FAIL); }
        createdWs = true;
      }
    } else {
      workspace = srcWs ? await resolveWorkspace(port, srcWs.id) : process.env.TTYM_SESSION_ID ? await resolveCurrentWorkspace(port) : await ensureDefaultWorkspace(port);
    }
    const after = readOption(args, '--after') ?? (createdWs && srcWs ? srcWs.id : null);
    if (after) {
      const list = await listWorkspaces(port);
      const anchor = list.find((w) => w.id === after || w.name === after);
      if (!anchor) console.error(`  --after ${after}: no such workspace; left where it is`);
      else if (anchor.id !== workspace.id) {
        const ids = list.map((w) => w.id).filter((id) => id !== workspace.id);
        ids.splice(ids.indexOf(anchor.id) + 1, 0, workspace.id);
        await fetchPatch(port, '/api/workspaces/order', { ids });
        // the web draws tabs by stream: next to the anchor only when it is in the anchor's stream
        if ((anchor.map?.stream ?? null) !== (workspace.map?.stream ?? null) && anchor.map?.stream) {
          await fetchPatch(port, `/api/workspaces/${encodeURIComponent(workspace.id)}`, { map: { ...(workspace.map || {}), stream: anchor.map.stream } });
        }
      }
    }

    const cfg = AGENTS[kind];
    let configFlags = '';
    try { configFlags = (await fetchJson(port, '/api/config'))?.values?.[cfg.resumeFlagsConfig] || ''; } catch {}
    const baseArgs = kind === 'claude' ? ['claude', '--resume', conv.id, '--fork-session'] : ['codex', 'fork', conv.id];
    // Claude: the source's -n/--name is the source's address (xmsg resolves `claude:<name>` exactly; two sessions with
    // one name make every send to it ambiguous). The fork starts under its own name instead of inheriting it.
    const forkTitle = kind === 'claude' ? (readOption(args, '--title') || `${claudeTitleOf(conv.path) || conv.id.slice(0, 8)}-fork`) : null;
    if (forkTitle) flags = [...withoutNameFlag(flags), '-n', forkTitle];
    const command = buildResumeArgs({ baseArgs, config: configFlags, env: process.env[cfg.resumeFlagsEnv] || '', extra: flags });
    const envPrefix = Object.entries(('resumeEnv' in cfg ? cfg.resumeEnv : {}) as Record<string, string>).map(([k, v]) => `${k}=${v}`);
    const line = [...envPrefix, ...command].map(shellWord).join(' ');
    const { member, session } = await createWorkspaceMember(port, workspace, {
      name: readOption(args, '--name') || undefined,
      role: 'agent',
      cwd: conv.cwd && existsSync(conv.cwd) ? conv.cwd : undefined,
      cols: 170, rows: 50,
    });
    await fetchPost(port, `/api/sessions/${session.id}/send`, { data: `${line}\n` });
    const addr = `${workspace.name}:${member.name}`;

    // Claude: wait for the new id, then name it — that writes the transcript (F-3) and tells the two apart
    let newId: string | null = null;
    let title: string | null = null;
    if (kind === 'claude') {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1000));
        const meta = await fetchJson(port, `/api/sessions/${session.id}/meta`).catch(() => null);
        const id = meta?.[cfg.metaKey];
        if (typeof id === 'string' && id && id !== conv.id) { newId = id; break; }
      }
      if (newId) {
        title = forkTitle;
        await new Promise((r) => setTimeout(r, 1500)); // the input box is drawn a moment after SessionStart
        await fetchPost(port, `/api/sessions/${session.id}/send`, { data: `/rename ${title}`, submit: 'cr' });
      }
    }
    if (hasFlag('--json')) return printOutput({ member: addr, sessionId: session.id, kind, from: conv.id, conversation: newId, title, workspace: workspace.name, createdWorkspace: createdWs, command: line }, true);
    console.log(`forked ${kind} ${conv.id} from ${srcLabel} into ${addr} (%${session.id})${createdWs ? ` — new workspace ${workspace.name}${after ? ', placed after the source' : ''}` : ''}`);
    if (newId) console.log(`  new conversation ${newId}${title ? `, named ${title}` : ''}`);
    else if (kind === 'claude') console.log('  the new conversation id did not show within 60 s: send it a message before it can be put to sleep');
    console.log(`  ${line}`);
    return;
  }

  // ── usage ──
  console.log('usage: ttym agent <command>');
  console.log('');
  console.log('commands:');
  console.log('  install <agent>       Install SessionStart hook');
  console.log('  uninstall <agent>     Remove hook');
  console.log('  status                Show installed hooks');
  console.log('  resume [agent] [...extra-args]');
  console.log('                        Resume agent session (auto-detect or specify);');
  console.log('                        extra args are passed to the agent verbatim.');
  console.log('                        Default flags: settings > agents, or the');
  console.log('                        agent-claude-resume-flags / agent-codex-resume-flags');
  console.log('                        config keys. TTYM_CLAUDE_RESUME_FLAGS /');
  console.log('                        TTYM_CODEX_RESUME_FLAGS override them for one shell.');
  console.log('  info [session-id]     Show linked agent sessions');
  console.log('  fork <ws:name | %id | conversation-id> [--to ws] [--after ws] [--stream s] [--name n] [--title t]');
  console.log('                        A copy of a conversation under a new id in a new pane of its folder, with the');
  console.log('                        flags it runs with; the original keeps running. --to a new workspace creates it');
  console.log('                        in the source\'s stream right after it. Claude forks are named (/rename).');
  console.log('  adopt <conversation-id> [--name n] [--to ws] [--force]');
  console.log('                        Bring a Claude Code or Codex conversation that ran elsewhere into a new');
  console.log('                        pane (its folder, resumed). Refuses while that conversation still runs.');
  console.log('  sleep|wake <addr>     Put a pane\'s agent to sleep (process gone, screen kept,');
  console.log('                        any input resumes it) / wake it now. <addr> = ws:name|:name|%id');
  console.log('                        auto sleep is on (1h) unless config agent-sleep-after = off. never while the');
  console.log('                        agent reports a background task, a scheduled wakeup, or a prompt waiting');
  console.log('  dismiss <addr>        Clear the "resume failed" notice on a pane (the shell is already live)');
  console.log('  restart (<addr>... | --stale) [--dry-run] [--json]');
  console.log('  relaunch <addr> --model <m> [--route relay|direct] [--force] [--json]');
  console.log('                        same conversation back up with another model; GPT models go on the relay route');
  console.log('                        Restart running agents on the same conversation (sleep + wake), so they run');
  console.log('                        the claude/codex installed now. --stale = every one older than the install.');
  console.log('                        Skips busy panes and ones with unsent text; asleep ones need nothing');
  console.log('');
  console.log('agents:');
  for (const [key, cfg] of Object.entries(AGENTS)) {
    console.log(`  ${key}    ${cfg.name}`);
  }
  process.exit(EXIT.USAGE);
}

// ───── agent relaunch ─────
// 같은 대화를 다른 모델로 다시 띄운다. 모델과 경로(중계 설정 파일)는 실행 줄에 들어가므로 다음 재우기·깨우기도 그대로다.
// 그 자리 `/model`은 재시작 때 첫 모델로 돌아가고 새 세션 기본값까지 바꾼다(실측 2.1.339) — 그래서 실행 줄을 바꾼다.

export const RELAY_ROUTE_FILE = `${process.env.HOME}/.claude/routes/relay.json`;
const RELAY_HEALTH = `http://127.0.0.1:${process.env.GPT_ROUTE_PORT || '18790'}/health`;

/** Claude Code takes any --model at launch and only fails on the first request ("There's an issue with the selected
 *  model"), so a name is checked before anything goes down: Claude aliases and claude-<family>-<n> ids, or a GPT model
 *  the relay lists. */
export const CLAUDE_ALIASES = new Set(['opus', 'sonnet', 'haiku', 'fable', 'default', 'best', 'opusplan', 'opus[1m]', 'sonnet[1m]']);
export function knownClaudeModel(m: string): boolean {
  return CLAUDE_ALIASES.has(m.toLowerCase()) || /^claude-(opus|sonnet|haiku|fable|mythos)-[0-9][0-9a-z.-]*(\[1m\])?$/i.test(m);
}

export function relaunchEdit(model: string, route: string | null): { model: string; addSettings?: string; removeSettings?: string[] } | { error: string } {
  const gpt = /^gpt-/i.test(model);
  const r = route ?? (gpt ? 'relay' : null);
  if (r && r !== 'relay' && r !== 'direct') return { error: `--route is relay or direct, not ${r}` };
  if (gpt && r === 'direct') return { error: 'a GPT model needs the relay route' };
  if (r === 'relay') return { model, addSettings: RELAY_ROUTE_FILE };
  if (r === 'direct') return { model, removeSettings: [RELAY_ROUTE_FILE] };
  return { model };
}

async function agentRelaunch(args: string[]) {
  const addr = args.find((a) => !a.startsWith('-') && args[args.indexOf(a) - 1] !== '--model' && args[args.indexOf(a) - 1] !== '--route');
  const model = readOption(args, '--model');
  const route = readOption(args, '--route') ?? null;
  const json = hasFlag('--json');
  if (!addr || !model) {
    console.error('usage: ttym agent relaunch <addr> --model <m> [--route relay|direct] [--json]');
    console.error('  the same conversation back up with another model; GPT models go on the relay route (~/.claude/routes/relay.json)');
    process.exit(EXIT.USAGE);
  }
  const edit = relaunchEdit(model, route);
  const fail = (error: string, extra: Record<string, unknown> = {}) => {
    if (json) printOutput({ ok: false, error, ...extra }, true); else console.error(`relaunch: ${error}`);
    process.exit(EXIT.FAIL);
  };
  if ('error' in edit) return fail(edit.error);
  const gpt = /^gpt-/i.test(model);
  if (!gpt && !knownClaudeModel(model) && !hasFlag('--force')) return fail(`unknown model ${model} (Claude aliases: opus, sonnet, haiku, fable; or claude-<family>-<n>; --force to try anyway)`);
  if (gpt && !hasFlag('--force')) {
    try {
      const list: any = await fetch(RELAY_HEALTH.replace('/health', '/models'), { signal: AbortSignal.timeout(8000) }).then((r) => r.json());
      const names = (list?.models ?? []).map((x: any) => x.model);
      if (names.length && !names.includes(model)) return fail(`the relay has no ${model} (it has: ${names.join(', ')})`);
    } catch { /* the health check below reports a dead relay */ }
  }
  if (edit.addSettings) {
    if (!existsSync(edit.addSettings)) return fail(`no route file ${edit.addSettings} (gpt-route settings)`);
    try {
      const h: any = await fetch(RELAY_HEALTH, { signal: AbortSignal.timeout(6000) }).then((r) => r.json());
      if (!h?.upstream?.ok) return fail(`GPT relay upstream is down (${h?.upstream?.status ?? h?.upstream?.error ?? '?'})`);
    } catch { return fail('GPT relay is not answering (gpt-route status)'); }
  }
  const port = getPort();
  await ensureCompatibleServer(port);
  const a = await resolveAddress(port, addr);
  const res: any = await fetchRequest(port, 'POST', `/api/sessions/${a.sessionId}/relaunch`, edit, 150_000);
  if (!res?.ok) return fail(res?.error || 'relaunch failed (server predates relaunch? ttym restart)', { rolledBack: res?.rolledBack ?? null, before: res?.before, after: res?.after });
  if (json) return printOutput({ ok: true, addr: a.label, model, route: edit.addSettings ? 'relay' : edit.removeSettings ? 'direct' : 'same', before: res.before, after: res.after, pid: res.pid }, true);
  console.log(`${a.label}: back up on ${model}${edit.addSettings ? ' (relay route)' : edit.removeSettings ? ' (direct route)' : ''} — pid ${res.pid ?? '?'}`);
  console.log(`  ${res.after.join(' ')}`);
}

// ───── agent restart ─────
// claude·codex를 업데이트해도 이미 떠 있는 프로세스는 옛 바이너리다. sleep + wake(같은 대화로
// resume)를 한 pane씩 돌려 지금 설치된 것으로 다시 띄운다. 자는 pane은 다음 wake가 어차피
// 새 바이너리라 할 일이 없다. 모델은 건드리지 않는다 — resume은 그 대화의 모델을 유지한다.

const SEMVER = /\d+\.\d+\.\d+/;

function whichSync(name) {
  for (const dir of (process.env.PATH || '').split(':')) {
    if (!dir) continue;
    const p = resolve(dir, name);
    try { if (statSync(p).isFile()) return p; } catch {}
  }
  return null;
}

/** The claude/codex a fresh shell would start now. */
function installedAgent(kind) {
  const bin = whichSync(kind);
  if (!bin) return { path: null, version: null };
  let version = null;
  try {
    const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] });
    version = SEMVER.exec(out)?.[0] ?? null;
  } catch {}
  let path = bin;
  try { path = realpathSync(bin); } catch {}
  return { path, version };
}

/** The executable a process is running — lsof on macOS, /proc on Linux. */
function processExe(pid) {
  if (process.platform === 'linux') { try { return realpathSync(`/proc/${pid}/exe`); } catch { return null; } }
  try {
    const out = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'txt', '-Fn'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const line = out.split('\n').find((l) => l.startsWith('n'));
    return line ? line.slice(1) : null;
  } catch { return null; }
}

/**
 * What a running agent is. Claude writes its version into ~/.claude/sessions/<pid>.json;
 * otherwise the version is read off the executable path (…/versions/2.1.293,
 * …/Caskroom/codex/0.159.0/…) — only when the path names the agent, not node.
 */
function runningAgent(kind, pid) {
  let version = null;
  if (kind === 'claude') {
    const home = process.env.CLAUDE_CONFIG_DIR || resolve(process.env.HOME || '/tmp', '.claude');
    try { version = JSON.parse(readFileSync(resolve(home, 'sessions', `${pid}.json`), 'utf8')).version ?? null; } catch {}
  }
  const exe = processExe(pid);
  if (!version && exe && exe.includes(kind)) version = SEMVER.exec(exe)?.[0] ?? null;
  return { exe, version };
}

/** true / false, or null when neither the version nor the executable tells. */
export function isStale(kind, running, installed) {
  if (running.version && installed.version) return running.version !== installed.version;
  if (running.exe && installed.path && running.exe.includes(kind)) return running.exe !== installed.path;
  return null;
}

async function agentRestart(args) {
  const port = getPort();
  const stale = args.includes('--stale');
  const dryRun = args.includes('--dry-run');
  const json = hasFlag('--json');
  const addrs = args.filter((a) => !a.startsWith('-'));
  if (!stale && addrs.length === 0) {
    console.error('usage: ttym agent restart (<addr>... | --stale) [--dry-run] [--json]');
    console.error('  restarts running claude/codex panes on the same conversation so they run the installed version');
    process.exit(EXIT.USAGE);
  }
  await ensureCompatibleServer(port);
  const listed = await fetchJson(port, '/api/agent-processes');
  if (!Array.isArray(listed?.agents)) {
    // An older server answers 404 with a plain-text body, which reads as null here.
    console.error(`agent restart: ${listed?.error ?? 'this server predates agent restart — restart it first (ttym restart)'}`);
    process.exit(EXIT.FAIL);
  }

  const names = new Map();
  for (const ws of (await listWorkspaces(port)) || []) for (const m of ws.members || []) names.set(m.sessionId, `${ws.name}:${m.name}`);
  const label = (id) => names.get(id) ?? `%${id}`;
  const installedBy = {};
  const installed = (kind) => (installedBy[kind] ??= installedAgent(kind));
  const rows = listed.agents.map((a) => {
    if (a.sleeping) return { ...a, running: null, stale: null };
    const running = runningAgent(a.kind, a.pid);
    return { ...a, running, stale: isStale(a.kind, running, installed(a.kind)) };
  });

  const self = parseInt(process.env.TTYM_SESSION_ID || '', 10);
  const plan = [];   // { row, skip? }
  if (addrs.length > 0) {
    for (const addr of addrs) {
      const target = await resolveAddress(port, addr);
      const row = rows.find((r) => r.sessionId === target.sessionId);
      if (!row) plan.push({ row: { sessionId: target.sessionId, kind: '-', running: null }, skip: 'no agent in this pane' });
      else plan.push({ row });
    }
  } else {
    for (const row of rows) if (!row.sleeping && row.stale === true) plan.push({ row });
  }
  for (const p of plan) {
    if (p.skip) continue;
    if (p.row.sessionId === self) p.skip = 'this pane — run it from another one';
    else if (p.row.sleeping) p.skip = 'asleep — its next wake starts the installed version';
    else {
      // A Claude that never got a message has no transcript yet: down, it could not come back.
      const cfg = AGENTS[p.row.kind];
      const meta = await fetchJson(port, `/api/sessions/${p.row.sessionId}/meta`);
      const convId = meta?.[cfg.metaKey] || meta?.[cfg.lastMetaKey];
      if (!convId || !findConversation(convId, p.row.kind)) p.skip = 'no conversation saved yet — nothing to resume';
    }
  }

  const versionText = (row, after = null) => {
    if (!row.running) return '-';
    const from = row.running?.version ?? '?';
    const to = after ?? installed(row.kind)?.version ?? '?';
    return from === to ? from : `${from} → ${to}`;
  };
  const results = [];
  const line = (r) => console.log(`  ${label(r.sessionId).padEnd(28)} ${String(r.kind).padEnd(6)} ${String(r.version).padEnd(18)} ${r.outcome}`);
  let failed = false;
  for (const p of plan) {
    const row = p.row;
    const base = { sessionId: row.sessionId, kind: row.kind, version: versionText(row) };
    if (p.skip) { results.push({ ...base, outcome: `skipped: ${p.skip}`, ok: false }); if (!json) line(results.at(-1)); continue; }
    if (dryRun) { results.push({ ...base, outcome: 'would restart', ok: true }); if (!json) line(results.at(-1)); continue; }
    if (failed) { results.push({ ...base, outcome: 'not tried (stopped after a failure)', ok: false }); if (!json) line(results.at(-1)); continue; }
    const started = Date.now();
    const res = await fetchRequest(port, 'POST', `/api/sessions/${row.sessionId}/restart`, {}, 120_000);
    if (res?.ok) {
      // The new process's own version, not the installed one assumed: Claude writes its
      // sessions file a moment after start, so give it two seconds.
      let after = null;
      for (let i = 0; res.after && i < 10 && !after; i++) {
        after = runningAgent(row.kind, res.after).version;
        if (!after) await new Promise((r) => setTimeout(r, 200));
      }
      const want = installed(row.kind).version;
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      const outcome = after && want && after !== want ? `restarted, but still ${after} (installed ${want})` : `restarted (${secs}s)`;
      results.push({ ...base, version: versionText(row, after ?? '?'), outcome, ok: true, pid: res.after, after });
    } else {
      const error = res?.error ?? 'no response';
      // Down but not back up: stop here so one broken resume does not become ten.
      if (/did not come back/.test(error)) failed = true;
      results.push({ ...base, outcome: `${failed ? 'FAILED' : 'skipped'}: ${error}`, ok: false });
    }
    if (!json) line(results.at(-1));
  }

  const asleep = rows.filter((r) => r.sleeping).length;
  const unknown = rows.filter((r) => !r.sleeping && r.stale === null);
  if (json) return printOutput({ installed: installedBy, results, asleep, unknown: unknown.map((r) => r.sessionId) }, true);
  if (plan.length === 0) console.log(stale ? '  every running agent is on the installed version' : '  nothing to restart');
  if (stale && asleep > 0) console.log(`  ${asleep} asleep — they start the installed version on their next wake`);
  if (unknown.length > 0) console.log(`  version unknown, left alone: ${unknown.map((r) => label(r.sessionId)).join(' ')}`);
  if (failed) process.exit(EXIT.FAIL);
}

// ───── Agent hook entry point ─────

