import { describe, expect, it } from 'vitest';
import { buildResumeArgs, isStale, withoutNameFlag, relaunchEdit, RELAY_ROUTE_FILE, knownClaudeModel } from './agent.js';

const base = ['claude', '--resume', 'abc123'];

describe('buildResumeArgs — 어디서 온 플래그가 어느 순서로 붙나', () => {
  it('아무 것도 없으면 기본 명령 그대로', () => {
    expect(buildResumeArgs({ baseArgs: base })).toEqual(base);
  });

  it('설정 창에서 정한 값만 있을 때', () => {
    expect(buildResumeArgs({ baseArgs: base, config: '--dangerously-skip-permissions' }))
      .toEqual([...base, '--dangerously-skip-permissions']);
  });

  it('env 는 config 뒤에 온다 — 이 셸에서만 다르게 하려는 것이므로', () => {
    expect(buildResumeArgs({ baseArgs: base, config: '--model opus', env: '--model haiku' }))
      .toEqual([...base, '--model', 'opus', '--model', 'haiku']);
  });

  it('명령줄에 직접 적은 것이 맨 뒤', () => {
    expect(buildResumeArgs({ baseArgs: base, config: '--a', env: '--b', extra: ['--c'] }))
      .toEqual([...base, '--a', '--b', '--c']);
  });

  it('공백은 여러 개여도 하나로 보고, 빈 값은 아무것도 안 붙인다', () => {
    expect(buildResumeArgs({ baseArgs: base, config: '  --x   --y  ', env: '   ' }))
      .toEqual([...base, '--x', '--y']);
  });

  it('없는 값(undefined·null)에 안 넘어진다', () => {
    expect(buildResumeArgs({ baseArgs: base, config: undefined, env: null as unknown as string }))
      .toEqual(base);
  });

  it('절전이 돌려준 argv 에 config 가 이미 있으면 또 붙이지 않는다', () => {
    const dsp = '--dangerously-skip-permissions';
    expect(buildResumeArgs({ baseArgs: base, config: dsp, extra: [dsp] })).toEqual([...base, dsp]);
  });

  it('이미 쌓인 중복도 한 번으로 줄어든다', () => {
    const dsp = '--dangerously-skip-permissions';
    expect(buildResumeArgs({ baseArgs: base, config: dsp, extra: [dsp, dsp, dsp, '--fork-session', dsp] }))
      .toEqual([...base, '--fork-session', dsp]);
  });

  it('sleep/wake 를 몇 번 돌아도 길이가 늘지 않는다', () => {
    let args = buildResumeArgs({ baseArgs: base, config: '--dangerously-skip-permissions' });
    for (let i = 0; i < 5; i++) {
      args = buildResumeArgs({ baseArgs: base, config: '--dangerously-skip-permissions', extra: args.slice(3) });
    }
    expect(args).toEqual([...base, '--dangerously-skip-permissions']);
  });

  it('값이 붙은 플래그는 값까지 같아야 같은 것 — 다른 값은 둘 다 남는다', () => {
    expect(buildResumeArgs({ baseArgs: base, config: '--model opus', extra: ['--model', 'haiku'] }))
      .toEqual([...base, '--model', 'opus', '--model', 'haiku']);
  });

  it('겹치면 마지막 자리에 남긴다 — 뒤엣것이 이기는 순서가 안 바뀌게', () => {
    expect(buildResumeArgs({ baseArgs: base, config: '--model a', env: '--model b', extra: ['--model', 'a'] }))
      .toEqual([...base, '--model', 'b', '--model', 'a']);
  });

  it('codex 의 -c key=val 도 같은 규칙', () => {
    const cfg = ['-c', 'check_for_update_on_startup=false'];
    expect(buildResumeArgs({ baseArgs: ['codex', 'resume', 'x'], extra: [...cfg, ...cfg] }))
      .toEqual(['codex', 'resume', 'x', ...cfg]);
  });
});

describe('agent restart: which running agents are stale', () => {
  const installed = { path: '/Users/x/.local/share/claude/versions/2.1.293', version: '2.1.293' };
  it('versions decide when both are known', () => {
    expect(isStale('claude', { exe: null, version: '2.1.288' }, installed)).toBe(true);
    expect(isStale('claude', { exe: '/somewhere/else', version: '2.1.293' }, installed)).toBe(false);
  });
  it('otherwise the executable path, but only one that names the agent (not node)', () => {
    const codex = { path: '/opt/homebrew/Caskroom/codex/0.160.0/bin/codex', version: null };
    expect(isStale('codex', { exe: '/opt/homebrew/Caskroom/codex/0.159.0/bin/codex', version: null }, codex)).toBe(true);
    expect(isStale('codex', { exe: codex.path, version: null }, codex)).toBe(false);
    expect(isStale('claude', { exe: '/opt/homebrew/bin/node', version: null }, { path: '/x/cli.js', version: null })).toBeNull();
    expect(isStale('claude', { exe: null, version: null }, installed)).toBeNull();
  });
});

describe('withoutNameFlag — fork는 원본 이름을 물려받지 않는다', () => {
  it('drops -n X, --name X and --name=X, keeps the rest', () => {
    expect(withoutNameFlag(['-n', 'pa', '--permission-mode', 'bypassPermissions'])).toEqual(['--permission-mode', 'bypassPermissions']);
    expect(withoutNameFlag(['--name', 'pa', '--model', 'opus'])).toEqual(['--model', 'opus']);
    expect(withoutNameFlag(['--name=pa', '--x'])).toEqual(['--x']);
  });
});

describe('relaunchEdit — 모델과 경로가 한 묶음으로', () => {
  it('GPT goes on the relay route by itself; a Claude model keeps the route unless told', () => {
    expect(relaunchEdit('gpt-6.2-astra', null)).toEqual({ model: 'gpt-6.2-astra', addSettings: RELAY_ROUTE_FILE });
    expect(relaunchEdit('sonnet', null)).toEqual({ model: 'sonnet' });
    expect(relaunchEdit('sonnet', 'direct')).toEqual({ model: 'sonnet', removeSettings: [RELAY_ROUTE_FILE] });
    expect(relaunchEdit('gpt-6.2-astra', 'direct')).toEqual({ error: 'a GPT model needs the relay route' });
    expect(relaunchEdit('opus', 'elsewhere')).toMatchObject({ error: expect.stringContaining('--route') });
  });
});

describe('knownClaudeModel — 모르는 이름은 내리기 전에 거절', () => {
  it('aliases and claude-<family>-<n> ids pass; anything else does not', () => {
    for (const m of ['opus', 'Sonnet', 'haiku', 'fable', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-sonnet-5-5[1m]']) expect(knownClaudeModel(m)).toBe(true);
    for (const m of ['claude-nope-9', 'gpt-6.2-astra', 'sonet', '', 'claude-opus']) expect(knownClaudeModel(m)).toBe(false);
  });
});

describe('agent install: legacy inline hooks', () => {
  it('replaces the old `ttym meta --codex-session` SessionStart command with the script', async () => {
    const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { AGENTS, agentInstall, isLegacyHook } = await import('./agent.js');
    const dir = mkdtempSync(join(tmpdir(), 'ttym-hooks-'));
    const settingsPath = join(dir, 'hooks.json');
    const legacy = '[ -z "$TTYM_SESSION_ID" ] && exit 0; jq -r .session_id | xargs -I{} ttym meta $TTYM_SESSION_ID --codex-session {}';
    writeFileSync(settingsPath, JSON.stringify({ hooks: { SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: legacy, timeout: 5 }] }] } }));
    const cfg = { ...AGENTS.codex, settingsPath };
    expect(isLegacyHook(legacy, cfg)).toBe(true);
    const log = console.log; console.log = () => {};
    try { agentInstall(cfg); } finally { console.log = log; }
    const after = JSON.parse(readFileSync(settingsPath, 'utf8'));
    const cmds = after.hooks.SessionStart[0].hooks.map((h: { command: string }) => h.command);
    expect(cmds).toEqual([AGENTS.codex.hooks[0]!.command]);
    expect(after.hooks.Stop[0].hooks[0].command).toBe(AGENTS.codex.hooks[1]!.command);
  });
});
