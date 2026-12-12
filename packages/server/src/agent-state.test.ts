import { describe, expect, it } from 'vitest';
import { EMPTY, STOP_GRACE_MS, busyReason, reduce, viewOf, type AgentKind, type Ev, type HookEv, type PaneState } from './agent-state.js';

// ───── a small model of the real world: one pane, one agent at a time ─────
//
// Each world action changes what is true and emits what ttym would see: level readings (process scan, Claude's
// status record) and hooks. The test then delivers the hooks badly — lost, doubled, swapped, from other pids —
// and checks that after one level reconcile the state machine says what the world is (docs/spec AgentPane.tla:
// KindSound, NoGhost, EventBelongs, Converges).

type Real = 'booting' | 'idle' | 'running' | 'waiting';
interface World { pid: number; kind: AgentKind | null; real: Real | 'none'; t: number; turn: number; nextPid: number }
type Action = 'spawnClaude' | 'spawnCodex' | 'exit' | 'prompt' | 'perm' | 'approve' | 'stop' | 'esc' | 'compact' | 'crash';
const ACTIONS: Action[] = ['spawnClaude', 'spawnCodex', 'exit', 'prompt', 'perm', 'approve', 'stop', 'esc', 'compact', 'crash'];

interface Out { level: Ev[]; hooks: HookEv[] }

// every emission gets its own moment, in the order the world made it (hooks ~30 ms before the record)
function status(w: World, s: 'busy' | 'idle' | 'waiting' | 'shell', waitingFor?: string): Ev {
  w.t += 10;
  return { type: 'status', at: w.t, pid: w.pid, status: s, updatedAt: w.t, ...(waitingFor ? { waitingFor } : {}) };
}
function hook(w: World, name: HookEv['name'], extra: Partial<HookEv> = {}): HookEv {
  w.t += 10;
  return { type: 'hook', at: w.t, kind: w.kind!, name, pid: w.pid, sessionId: `s${w.pid}`, ...extra };
}

/** null when the action does not apply in this world. */
function act(w: World, a: Action): { w: World; out: Out } | null {
  const n: World = { ...w, t: w.t + 100 };
  const out: Out = { level: [], hooks: [] };
  const claude = n.kind === 'claude';
  switch (a) {
    case 'spawnClaude': case 'spawnCodex': {
      if (n.pid) return null;
      n.pid = n.nextPid++; n.kind = a === 'spawnClaude' ? 'claude' : 'codex'; n.real = 'idle';
      out.level.push({ type: 'proc', at: n.t, found: { pid: n.pid, kind: n.kind } });
      if (n.kind === 'claude') { out.hooks.push(hook(n, 'SessionStart', { source: 'startup' })); out.level.push(status(n, 'idle')); }
      else { n.t += 2000; out.level.push({ type: 'tick', at: n.t, quietFor: 2000 }); }
      return { w: n, out };
    }
    case 'exit': case 'crash':
      if (!n.pid) return null;
      if (a === 'exit' && claude) out.hooks.push(hook(n, 'SessionEnd', { reason: 'prompt_input_exit' }));
      n.pid = 0; n.kind = null; n.real = 'none';
      out.level.push({ type: 'proc', at: n.t, found: null });
      return { w: n, out };
    case 'prompt':
      if (n.real !== 'idle') return null;
      n.turn++; n.real = 'running';
      out.hooks.push(hook(n, 'UserPromptSubmit', { turnId: `p${n.turn}`, prompt: `q${n.turn}` }));
      if (claude) out.level.push(status(n, 'busy'));
      return { w: n, out };
    case 'perm':
      if (n.real !== 'running') return null;
      n.real = 'waiting';
      if (claude) out.level.push(status(n, 'waiting', 'permission prompt'));
      out.hooks.push(hook(n, 'PermissionRequest', { tool: 'Bash', turnId: `p${n.turn}` }));
      return { w: n, out };
    case 'approve':
      if (n.real !== 'waiting') return null;
      n.real = 'running';
      if (claude) out.level.push(status(n, 'busy'));
      out.hooks.push(hook(n, 'PostToolUse', { tool: 'Bash', turnId: `p${n.turn}` }));
      return { w: n, out };
    case 'stop':
      if (n.real !== 'running') return null;
      n.real = 'idle';
      out.hooks.push(hook(n, 'Stop', { turnId: `p${n.turn}` }));
      if (claude) out.level.push(status(n, 'idle'));
      return { w: n, out };
    case 'esc':
      if (n.real !== 'running' && n.real !== 'waiting') return null;
      n.real = 'idle';
      if (claude) out.level.push(status(n, 'idle'));
      out.hooks.push(hook(n, 'Interrupt', { source: 'user', reason: 'stop', turnId: `p${n.turn}` }));
      return { w: n, out };
    case 'compact':
      if (n.real !== 'idle' || !claude) return null;
      out.hooks.push(hook(n, 'PreCompact', { source: 'manual' }));
      out.level.push(status(n, 'busy'));
      out.hooks.push(hook(n, 'SessionStart', { source: 'compact' }));
      out.hooks.push(hook(n, 'PostCompact'));
      out.level.push(status(n, 'idle'));
      return { w: n, out };
  }
}

const W0: World = { pid: 0, kind: null, real: 'none', t: 1_000, turn: 0, nextPid: 100 };

function traces(len: number): Array<{ w: World; steps: Out[]; names: Action[] }> {
  const res: Array<{ w: World; steps: Out[]; names: Action[] }> = [];
  const go = (w: World, steps: Out[], names: Action[]) => {
    res.push({ w, steps, names });
    if (names.length === len) return;
    for (const a of ACTIONS) {
      const r = act(w, a);
      if (r) go(r.w, [...steps, r.out], [...names, a]);
    }
  };
  go(W0, [], []);
  return res;
}

type Policy = (hooks: HookEv[], i: number) => HookEv[];
const POLICIES: Record<string, Policy> = {
  all: (h) => h,
  none: () => [],
  doubled: (h) => h.flatMap((x) => [x, x]),
  reversed: (h) => [...h].reverse(),
  evenLost: (h, i) => h.filter((_, k) => (k + i) % 2 === 0),
  oddLost: (h, i) => h.filter((_, k) => (k + i) % 2 === 1),
};

/** Feed one step: level readings and hooks interleaved the way the policy says (hooks first: they outrun the record). */
function feed(s: PaneState, out: Out, policy: Policy, i: number, lateLevel: boolean): PaneState {
  const hooks = policy(out.hooks, i);
  const order: Ev[] = lateLevel ? [...hooks, ...out.level] : [...out.level, ...hooks];
  return order.reduce(reduce, s);
}

/** What a reconcile reads at the end: the process and, for Claude, its status record now. Then the grace passes. */
function reconcile(s: PaneState, w: World): PaneState {
  const t = w.t + 50;
  s = reduce(s, { type: 'proc', at: t, found: w.pid ? { pid: w.pid, kind: w.kind! } : null });
  if (w.pid && w.kind === 'claude') {
    const st = w.real === 'running' ? 'busy' : w.real === 'waiting' ? 'waiting' : 'idle';
    s = reduce(s, { type: 'status', at: t, pid: w.pid, status: st, updatedAt: t, ...(st === 'waiting' ? { waitingFor: 'permission prompt' } : {}) });
  }
  return reduce(s, { type: 'tick', at: t + STOP_GRACE_MS + 10, quietFor: STOP_GRACE_MS + 10 });
}

describe('agent state machine — every world trace × hook delivery', () => {
  const all = traces(6);

  it('explores a meaningful space', () => {
    expect(all.length).toBeGreaterThan(1000);
  });

  for (const [pname, policy] of Object.entries(POLICIES)) {
    for (const lateLevel of [false, true]) {
      it(`invariants hold — hooks ${pname}, level ${lateLevel ? 'after' : 'before'} hooks`, () => {
        for (const { w, steps, names } of all) {
          let s: PaneState = EMPTY;
          steps.forEach((out, i) => { s = feed(s, out, policy, i, lateLevel); });
          s = reconcile(s, w);
          const v = viewOf(1, s, null);
          const at = names.join(' → ') || '(nothing)';
          // NoGhost + KindSound: the answer names exactly the process that runs, or none
          if (!w.pid) expect(v.agent, at).toBeNull();
          else {
            expect(v.agent?.pid, at).toBe(w.pid);
            expect(v.agent?.kind, at).toBe(w.kind);
          }
          // Converges (Claude: the record is the truth): after a reconcile the phase is the world's
          if (w.pid && w.kind === 'claude') {
            expect(v.agent?.phase, at).toBe(w.real);
            if (w.real === 'idle') expect(v.agent?.turn, at).toBeUndefined();   // no turn left open
            expect(v.active, at).toBe(w.real === 'running');
            expect(v.waiting !== null, at).toBe(w.real === 'waiting');
          }
          // Codex is the honest weak model: with every hook delivered it follows the world too
          if (w.pid && w.kind === 'codex' && pname === 'all') {
            expect(v.agent?.phase, at).toBe(w.real);
          }
        }
      });
    }
  }

  it('EventBelongs: hooks from another pid change nothing', () => {
    for (const { steps } of all) {
      let clean: PaneState = EMPTY;
      let noisy: PaneState = EMPTY;
      steps.forEach((out, i) => {
        clean = feed(clean, out, POLICIES.all!, i, false);
        noisy = feed(noisy, out, POLICIES.all!, i, false);
        for (const h of out.hooks) noisy = reduce(noisy, { ...h, pid: 999 });
      });
      // a foreign hook may only add itself as the instance when none is known yet — then the scan replaces it
      if (clean.instance) expect(noisy.instance).toEqual(clean.instance);
    }
  });

  it('server restart anywhere: memory wiped mid-trace, one reconcile puts it right', () => {
    for (const { w, steps } of all) {
      for (let cut = 0; cut <= steps.length; cut++) {
        let s: PaneState = EMPTY;
        steps.forEach((out, i) => { if (i === cut) s = EMPTY; s = feed(s, out, POLICIES.all!, i, false); });
        s = reconcile(s, w);
        if (!w.pid) expect(s.instance).toBeNull();
        else expect(s.instance?.pid).toBe(w.pid);
        if (w.pid && w.kind === 'claude') expect(s.instance?.phase).toBe(w.real);
      }
    }
  });

  it('random loss, duplication and shuffling of hooks across neighbouring steps (seeded)', () => {
    let seed = 12345;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (const { w, steps } of all) {
      for (let run = 0; run < 4; run++) {
        // all emissions of the trace, hooks mangled, then delivered with a bounded shuffle (window 3)
        const evs: Ev[] = [];
        for (const out of steps) {
          const merged = [...out.level, ...out.hooks].sort((a, b) => a.at - b.at);
          for (const e of merged) {
            if (e.type === 'hook' && rnd() < 0.3) continue;
            evs.push(e);
            if (e.type === 'hook' && rnd() < 0.2) evs.push(e);
          }
        }
        for (let i = 0; i < evs.length; i++) {
          const j = Math.min(evs.length - 1, i + Math.floor(rnd() * 3));
          if (evs[i]!.type === 'hook' && evs[j]!.type === 'hook') [evs[i], evs[j]] = [evs[j]!, evs[i]!];
        }
        const s = reconcile(evs.reduce(reduce, EMPTY), w);
        if (!w.pid) expect(s.instance).toBeNull();
        else expect(s.instance?.kind).toBe(w.kind);
        if (w.pid && w.kind === 'claude') expect(s.instance?.phase).toBe(w.real);
      }
    }
  });

  it('a reconcile on its own is enough: no hooks at all, only level readings, gives the same answer', () => {
    for (const { w, steps } of all) {
      let s: PaneState = EMPTY;
      for (const out of steps) s = out.level.reduce(reduce, s);
      s = reconcile(s, w);
      if (w.pid && w.kind === 'claude') expect(s.instance?.phase).toBe(w.real);
    }
  });
});

describe('agent state machine — named cases from the bug history', () => {
  const claude = (pid = 7): Ev => ({ type: 'proc', at: 1000, found: { pid, kind: 'claude' } });
  const h = (name: HookEv['name'], at: number, extra: Partial<HookEv> = {}): HookEv => ({ type: 'hook', at, kind: 'claude', name, pid: 7, ...extra });

  it('15 s send delay (2026-12-12): a pane with Codex history that now runs Claude is Claude', () => {
    let s: PaneState = { ...EMPTY, lastSessionId: { kind: 'codex', id: 'old' } };
    s = reduce(s, claude());
    expect(viewOf(1, s, null).kind).toBe('claude-code');
  });

  it('09608d5: Esc gives no Stop — the turn closes on Interrupt, and on the record alone if that is lost too', () => {
    let s = [claude(), h('UserPromptSubmit', 1100, { turnId: 'a' })].reduce(reduce, EMPTY);
    const viaHook = reduce(s, h('Interrupt', 1200, { source: 'user', reason: 'stop', turnId: 'a' }));
    expect(viaHook.instance?.turn).toBeUndefined();
    expect(viaHook.lastTurn).toMatchObject({ id: 'a', outcome: 'interrupted' });
    expect(viewOf(1, viaHook, null).interrupted?.reason).toBe('cancelled');
    s = reduce(s, { type: 'status', at: 1200, pid: 7, status: 'idle', updatedAt: 1200 });
    expect(s.instance?.turn).toBeDefined();                       // grace: the hook may still name it
    s = reduce(s, { type: 'tick', at: 1200 + STOP_GRACE_MS });
    expect(s.instance?.turn).toBeUndefined();
    expect(s.lastTurn?.outcome).toBe('lost');
  });

  it('9ddf835: a normal Stop is not overwritten by the record that follows it', () => {
    let s = [claude(), h('UserPromptSubmit', 1100, { turnId: 'a' }), h('Stop', 1200, { turnId: 'a' })].reduce(reduce, EMPTY);
    s = reduce(s, { type: 'status', at: 1230, pid: 7, status: 'idle', updatedAt: 1230 });
    s = reduce(s, { type: 'tick', at: 9000 });
    expect(s.lastTurn).toMatchObject({ id: 'a', outcome: 'done' });
  });

  it('a stale record (written before the prompt) does not close a fresh turn', () => {
    let s = [claude(), h('UserPromptSubmit', 1100, { turnId: 'a' })].reduce(reduce, EMPTY);
    s = reduce(s, { type: 'status', at: 1150, pid: 7, status: 'idle', updatedAt: 1050 });
    expect(s.instance?.phase).toBe('running');
    expect(s.instance?.turn?.id).toBe('a');
  });

  it('crash mid-turn: the instance and its turn go; nothing it said survives', () => {
    let s = [claude(), h('UserPromptSubmit', 1100, { turnId: 'a' }), h('PermissionRequest', 1200)].reduce(reduce, EMPTY);
    s = reduce(s, { type: 'proc', at: 1300, found: null });
    const v = viewOf(1, s, null);
    expect(v.agent).toBeNull();
    expect(v.active).toBe(false);
    expect(v.waiting).toBeNull();
    expect(s.lastTurn?.outcome).toBe('lost');
  });

  it('wake: a new pid is a new instance, booting until its record says idle', () => {
    let s = [claude(7), h('UserPromptSubmit', 1100, { turnId: 'a' }), h('Stop', 1200, { turnId: 'a' })].reduce(reduce, EMPTY);
    s = reduce(s, { type: 'proc', at: 2000, found: null });
    s = reduce(s, { type: 'proc', at: 3000, found: { pid: 8, kind: 'claude' } });
    expect(s.instance).toMatchObject({ pid: 8, phase: 'booting' });
    s = reduce(s, { type: 'hook', at: 3500, kind: 'claude', name: 'SessionStart', pid: 8, sessionId: 'x', source: 'resume' });
    expect(s.instance?.phase).toBe('booting');
    s = reduce(s, { type: 'status', at: 3600, pid: 8, status: 'idle', updatedAt: 3600 });
    expect(s.instance?.phase).toBe('idle');
    expect(s.lastSessionId).toEqual({ kind: 'claude', id: 'x' });
  });

  it('a subagent prompt closes with that subagent', () => {
    let s = [claude(), h('UserPromptSubmit', 1100, { turnId: 'a' }), h('PermissionRequest', 1200, { agentId: 'sub1', tool: 'Bash' })].reduce(reduce, EMPTY);
    expect(viewOf(1, s, null).waiting).toBe('permission prompt');
    s = reduce(s, h('SubagentStop', 1300, { agentId: 'sub1' }));
    expect(s.instance?.phase).toBe('running');
  });

  it('busyReason: background shell and in-flight crons keep a resting pane awake', () => {
    let s = [claude(), h('UserPromptSubmit', 1100, { turnId: 'a' }), h('Stop', 1200, { turnId: 'a', inFlight: { tasks: 0, crons: 1 } })].reduce(reduce, EMPTY);
    s = reduce(s, { type: 'status', at: 1230, pid: 7, status: 'idle', updatedAt: 1230 });
    expect(busyReason(s)).toMatch(/cron/);
    s = reduce(s, h('UserPromptSubmit', 1300, { turnId: 'b' }));
    s = reduce(s, h('Stop', 1400, { turnId: 'b', inFlight: { tasks: 0, crons: 0 } }));
    s = reduce(s, { type: 'status', at: 1430, pid: 7, status: 'shell', updatedAt: 1430 });
    expect(busyReason(s)).toBe('background shell');
    s = reduce(s, { type: 'status', at: 1500, pid: 7, status: 'idle', updatedAt: 1500 });
    expect(busyReason(s)).toBeNull();
  });

  it('a turn the agent opens itself (task notification) is marked as the agent\'s', () => {
    const s = [claude(), h('UserPromptSubmit', 1100, { turnId: 'n', prompt: '<task-notification>\n<task-id>x' })].reduce(reduce, EMPTY);
    expect(s.instance?.turn?.origin).toBe('agent');
  });
});

describe('agent state machine — level readings carry the conversation id', () => {
  it('a restart learns the session id from the status record, without a SessionStart', () => {
    let s = reduce(EMPTY, { type: 'proc', at: 1, found: { pid: 7, kind: 'claude' } });
    s = reduce(s, { type: 'status', at: 2, pid: 7, status: 'idle', updatedAt: 2, sessionId: 'abc' });
    expect(s.instance?.sessionId).toBe('abc');
    expect(s.lastSessionId).toEqual({ kind: 'claude', id: 'abc' });
  });
  it('a busy record re-read after a newer Stop does not reopen the turn (same clock, newer wins)', () => {
    let s = reduce(EMPTY, { type: 'proc', at: 1, found: { pid: 7, kind: 'claude' } });
    s = reduce(s, { type: 'status', at: 2, pid: 7, status: 'busy', updatedAt: 100 });
    s = reduce(s, { type: 'hook', at: 200, kind: 'claude', name: 'Stop', pid: 7, turnId: 'a' });
    s = reduce(s, { type: 'status', at: 210, pid: 7, status: 'busy', updatedAt: 100 });   // the record has not caught up
    expect(s.instance?.phase).toBe('idle');
    expect(s.instance?.turn).toBeUndefined();
  });
});

describe('agent state machine — Codex hooks without a pid', () => {
  it("another conversation's event (another pane's, via the shared app-server) changes nothing", () => {
    let s = reduce(EMPTY, { type: 'proc', at: 1, found: { pid: 9, kind: 'codex' } });
    s = reduce(s, { type: 'hook', at: 2, kind: 'codex', name: 'SessionStart', sessionId: 'mine' });
    s = reduce(s, { type: 'hook', at: 3, kind: 'codex', name: 'UserPromptSubmit', sessionId: 'mine', turnId: 't1' });
    const before = s;
    s = reduce(s, { type: 'hook', at: 4, kind: 'codex', name: 'Stop', sessionId: 'theirs', turnId: 'x' });
    expect(s).toEqual(before);
    s = reduce(s, { type: 'hook', at: 5, kind: 'codex', name: 'Stop', sessionId: 'mine', turnId: 't1' });
    expect(s.instance?.phase).toBe('idle');
    expect(s.lastTurn).toMatchObject({ id: 't1', outcome: 'done' });
  });
});
