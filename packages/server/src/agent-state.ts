/**
 * Agent state: one pure state machine per pane (docs/local/261212_agent-state.html, spec docs/spec/AgentPane.tla).
 *
 * What runs in a pane and what it is doing is decided here and nowhere else. Two kinds of input:
 *
 *   level   what is true now and reads the same when read again: the process under the pane (`proc`),
 *           Claude's own status record ~/.claude/sessions/<pid>.json (`status`), the clock (`tick`).
 *   edge    what changed a moment ago and may be lost, late or doubled: agent hooks (`hook`).
 *
 * Level decides; edges only make the answer arrive sooner. A lost Stop, a hook from a process that already
 * exited, a server restart in the middle of a turn — the next level reading puts the state right, so no flag
 * needs an expiry. Every fact belongs to one agent instance (the pid that runs it). When that pid is gone the
 * instance is gone, and its turn, wait and session id go with it: nothing a dead process said survives it.
 *
 * Hooks name their instance by pid: the hook runs as a child of the agent, so its parent pid is the agent's
 * (measured on Claude Code 2.1.346, docs/local/261212_probe-claude-hooks.jsonl). An event from another pid is
 * dropped. Old hook scripts send no pid; theirs are taken for the current instance.
 */

export type AgentKind = 'claude' | 'codex' | 'agy';
export type Phase = 'booting' | 'idle' | 'running' | 'waiting' | 'compacting' | 'unknown';
export type Source = 'process' | 'status' | 'hook' | 'tick';
export type Outcome = 'done' | 'interrupted' | 'error' | 'ended' | 'lost';

export interface Waiting {
  for: string;          // 'permission prompt' | 'question' | 'dialog' | what Claude's status record says
  tool?: string;
  agentId?: string;     // a subagent's prompt
}

export interface Turn {
  id: string | null;    // Claude's prompt_id (Codex: turn_id); null when only a level reading saw the turn
  startedAt: number;
  origin: 'prompt' | 'agent' | 'unknown';  // 'agent' = a turn the agent opened itself (task notification)
  prompt?: string;      // first 200 characters, to match what deliver typed
}

export interface LastTurn {
  id: string | null;
  outcome: Outcome;
  at: number;
  reason?: string;      // Interrupt source/reason, StopFailure kind
}

export interface InFlight {
  tasks: number;
  crons: number;
}

export interface Instance {
  pid: number;
  kind: AgentKind;
  sessionId: string | null;
  phase: Phase;
  since: number;        // when phase last changed
  source: Source;       // what set the phase
  seenAt: number;       // first seen (process scan or hook)
  waiting?: Waiting;
  turn?: Turn;
  inFlight?: InFlight;
  bgShell?: boolean;    // Claude status `shell`: resting, a background shell still runs
  statusAt?: number;    // statusUpdatedAt of the last status record applied
  hookAt?: number;      // when the agent emitted the last hook applied (same clock as statusAt): newer of the two wins
  record?: 'busy' | 'idle' | 'waiting' | 'shell';  // what that record said
  idleSince?: number;   // status said idle/shell while a turn was open (a Stop should follow at once)
}

export interface PaneState {
  instance: Instance | null;
  lastTurn: LastTurn | null;      // the conversation's last turn, kept after the process ends
  lastSessionId: { kind: AgentKind; id: string } | null;  // for resume: which conversation ran here last
}

export const EMPTY: PaneState = { instance: null, lastTurn: null, lastSessionId: null };

/** How long a turn may stay open after the status record says idle before the missing Stop counts as lost. */
export const STOP_GRACE_MS = 2_000;
/** A process seen without any status record or hook for this long is `unknown`, not booting forever. */
export const BOOT_SILENT_MS = 30_000;
/** Codex keeps no status record and sends its first hook on its first turn: a quiet screen this long means it is up. */
export const CODEX_QUIET_MS = 1_500;

export type HookName =
  | 'SessionStart' | 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure'
  | 'PermissionRequest' | 'Notification' | 'SubagentStop' | 'Stop' | 'StopFailure' | 'Interrupt'
  | 'PreCompact' | 'PostCompact' | 'SessionEnd';

export interface HookEv {
  type: 'hook';
  at: number;
  kind: AgentKind;
  name: HookName;
  pid?: number;           // the agent's pid (hook's parent); absent from old hook scripts
  sessionId?: string;
  turnId?: string;        // Claude prompt_id · Codex turn_id
  source?: string;        // SessionStart source · Interrupt source
  reason?: string;        // Interrupt reason · StopFailure error · SessionEnd reason
  tool?: string;
  agentId?: string;       // a subagent's event
  notificationType?: string;
  prompt?: string;
  inFlight?: InFlight;
}

export type Ev =
  | { type: 'proc'; at: number; found: { pid: number; kind: AgentKind } | null }
  | { type: 'status'; at: number; pid: number; status: 'busy' | 'idle' | 'waiting' | 'shell' | null; waitingFor?: string | null; updatedAt?: number; sessionId?: string }
  | HookEv
  | { type: 'tick'; at: number; quietFor?: number };   // quietFor: ms since the pane last printed anything

const HOOKS = new Set<string>(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure',
  'PermissionRequest', 'Notification', 'SubagentStop', 'Stop', 'StopFailure', 'Interrupt', 'PreCompact', 'PostCompact', 'SessionEnd']);
export const isHookName = (s: unknown): s is HookName => typeof s === 'string' && HOOKS.has(s);

function phase(i: Instance, p: Phase, at: number, source: Source): Instance {
  return i.phase === p ? { ...i, source: i.source } : { ...i, phase: p, since: at, source };
}

function closeTurn(s: PaneState, i: Instance, at: number, outcome: Outcome, reason?: string, id?: string | null): PaneState {
  const turn = i.turn;
  const { turn: _t, waiting: _w, idleSince: _s, ...rest } = i;
  const lastTurn: LastTurn = { id: id ?? turn?.id ?? null, outcome, at, ...(reason ? { reason } : {}) };
  return { ...s, instance: rest as Instance, lastTurn: turn || id ? lastTurn : s.lastTurn };
}

function newInstance(pid: number, kind: AgentKind, at: number, source: Source): Instance {
  return { pid, kind, sessionId: null, phase: 'booting', since: at, source, seenAt: at };
}

/** One step. Pure: the same state and event always give the same state. */
export function reduce(s: PaneState, e: Ev): PaneState {
  switch (e.type) {
    case 'proc': {
      const i = s.instance;
      if (!e.found) {
        if (!i) return s;
        // The agent is gone. An open turn ended without its Stop.
        const after = i.turn ? closeTurn(s, i, e.at, 'lost', 'process exited') : s;
        return { ...after, instance: null };
      }
      if (i && i.pid === e.found.pid) return i.kind === e.found.kind ? s : { ...s, instance: { ...i, kind: e.found.kind } };
      // A different process: a new instance. Whatever the old one said is dropped with it.
      const after = i?.turn ? closeTurn(s, i, e.at, 'lost', 'process replaced') : s;
      return { ...after, instance: newInstance(e.found.pid, e.found.kind, e.at, 'process') };
    }

    case 'status': {
      let i = s.instance;
      if (!i || i.pid !== e.pid || i.kind !== 'claude') return s;
      // The record names the conversation too: after a restart the id is back without waiting for a SessionStart.
      if (e.sessionId && i.sessionId !== e.sessionId) {
        i = { ...i, sessionId: e.sessionId };
        s = { ...s, instance: i, lastSessionId: { kind: 'claude', id: e.sessionId } };
      }
      // A record older than what we already know says nothing new: older than the last record, or than the last hook
      // (a Stop lands ~30 ms before the record goes idle — re-reading the busy record then must not reopen the turn).
      if (e.updatedAt !== undefined && i.statusAt !== undefined && e.updatedAt < i.statusAt) return s;
      if (e.updatedAt !== undefined && i.hookAt !== undefined && e.updatedAt < i.hookAt) return s;
      let n: Instance = { ...i, ...(e.updatedAt !== undefined ? { statusAt: e.updatedAt } : {}), ...(e.status ? { record: e.status } : {}) };
      const stale = e.updatedAt !== undefined && n.turn && e.updatedAt < n.turn.startedAt;
      switch (e.status) {
        case 'busy':
          if (n.phase === 'compacting') return { ...s, instance: n };
          n = { ...phase(n, 'running', e.at, 'status'), bgShell: false };
          delete n.idleSince;
          if (n.waiting) delete n.waiting;   // the prompt was answered (no hook says so — the record does)
          if (!n.turn) n.turn = { id: null, startedAt: e.updatedAt ?? e.at, origin: 'unknown' };
          return { ...s, instance: n };
        case 'waiting':
          // A prompt is up inside a turn — open one if we never saw it start (a restart mid-prompt, a lost hook).
          if (!n.turn) n = { ...n, turn: { id: null, startedAt: e.updatedAt ?? e.at, origin: 'unknown' } };
          delete n.idleSince;
          return { ...s, instance: { ...phase(n, 'waiting', e.at, 'status'), waiting: n.waiting ?? { for: e.waitingFor || 'input' } } };
        case 'idle':
        case 'shell': {
          if (stale) return { ...s, instance: n };
          n = { ...n, bgShell: e.status === 'shell' };
          if (n.waiting) delete n.waiting;
          // Compaction shows as busy in the record; an idle record written after it began means it is over
          // (PostCompact may be late or lost).
          if (n.phase === 'compacting' && (e.updatedAt ?? e.at) <= n.since) return { ...s, instance: n };
          if (n.turn) {
            // The turn is over by the record; Stop/Interrupt normally lands within ~100 ms. Until the grace runs
            // out (tick) the turn stays open so the hook can name the outcome.
            return { ...s, instance: { ...phase(n, 'idle', e.at, 'status'), idleSince: n.idleSince ?? e.at } };
          }
          return { ...s, instance: phase(n, 'idle', e.at, 'status') };
        }
        default:
          return { ...s, instance: n };
      }
    }

    case 'tick': {
      const i = s.instance;
      if (!i) return s;
      if (i.turn && i.idleSince !== undefined && e.at - i.idleSince >= STOP_GRACE_MS) {
        return closeTurn(s, i, e.at, 'lost', 'no Stop after the agent went idle');
      }
      // Compacting with the record idle for a while: PostCompact was lost or overtaken (hooks race each other).
      if (i.phase === 'compacting' && (i.record === 'idle' || i.record === 'shell') && e.at - i.since >= 5_000) {
        return { ...s, instance: phase(i, i.turn ? 'running' : 'idle', e.at, 'tick') };
      }
      if (i.kind !== 'claude' && i.phase === 'booting' && e.quietFor !== undefined && e.quietFor >= CODEX_QUIET_MS
          && e.at - i.since >= CODEX_QUIET_MS) {
        return { ...s, instance: phase(i, 'idle', e.at, 'tick') };
      }
      if (i.phase === 'booting' && i.source === 'process' && e.at - i.since >= BOOT_SILENT_MS) {
        return { ...s, instance: phase(i, 'unknown', e.at, 'tick') };
      }
      return s;
    }

    case 'hook':
      return onHook(s, e);
  }
}

function onHook(s: PaneState, e: HookEv): PaneState {
  let i = s.instance;
  if (e.pid !== undefined) {
    if (!i) {
      // The hook outran the process scan. Take its word for the pid; the next scan confirms or replaces it.
      i = newInstance(e.pid, e.kind, e.at, 'hook');
      s = { ...s, instance: i };
    } else if (i.pid !== e.pid) {
      return s;   // another process — a nested agent, a dead one, or (Codex) another pane's
    }
  } else if (!i) {
    // An old script without a pid and no process known: nothing to attach it to except the outcome of a turn.
    if (e.name === 'Stop' || e.name === 'StopFailure' || e.name === 'Interrupt') return { ...s, lastTurn: { id: e.turnId ?? null, outcome: outcomeOf(e), at: e.at } };
    return s;
  }
  if (!i) return s;
  if (i.kind !== e.kind && i.source !== 'hook') return s;
  // No pid to tell who said it (Codex runs hooks from a shared app-server whose environment names the first pane):
  // an event about another conversation than this instance's is another pane's. A SessionStart may still name a new one.
  if (e.pid === undefined && i.sessionId && e.sessionId && e.sessionId !== i.sessionId && e.name !== 'SessionStart') return s;
  // A hook older than the last status record arrived late (hooks race each other and the record). The record is
  // newer and wins the phase; a late hook may still name how the open turn ended, nothing else.
  if (i.statusAt !== undefined && e.at < i.statusAt) {
    const closes = (e.name === 'Stop' || e.name === 'StopFailure' || e.name === 'Interrupt') && !e.agentId && i.turn
      && (e.turnId !== undefined && i.turn.id !== null ? i.turn.id === e.turnId : i.turn.startedAt <= e.at);
    if (!closes) return s;
    const st = closeTurn(s, i, e.at, outcomeOf(e), reasonOf(e), e.turnId ?? i.turn!.id);
    return { ...st, instance: e.inFlight ? { ...st.instance!, inFlight: e.inFlight } : st.instance };
  }
  const main = !e.agentId;
  let n: Instance = main ? { ...i, hookAt: Math.max(i.hookAt ?? 0, e.at) } : i;
  if (e.sessionId && (e.name === 'SessionStart' || !n.sessionId)) n = { ...n, sessionId: e.sessionId };
  const last = n.sessionId ? { kind: n.kind, id: n.sessionId } : s.lastSessionId;
  s = { ...s, lastSessionId: last };

  switch (e.name) {
    case 'SessionStart': {
      if (e.source === 'compact') return { ...s, instance: n };          // PostCompact closes compacting
      if (e.source === 'clear') return { ...s, instance: phase(n, 'idle', e.at, 'hook') };
      // startup/resume: Claude is ready when its record says idle; Codex has no record and sends this on its
      // first turn, so for Codex the agent is plainly up.
      if (n.kind !== 'claude') return { ...s, instance: phase(n, n.phase === 'booting' || n.phase === 'unknown' ? 'idle' : n.phase, e.at, 'hook') };
      return { ...s, instance: n };
    }
    case 'UserPromptSubmit': {
      // A new prompt while an earlier turn is still open: that one ended without its own Stop.
      let st: PaneState = { ...s, instance: n };
      // Same turn, said twice: a turn seen without an id (the record said busy, or an old hook script) takes the id
      // of the first prompt hook that names one. Only a different named turn means the earlier one ended unseen.
      if (n.turn && n.turn.id !== null && e.turnId !== undefined && n.turn.id !== e.turnId) st = closeTurn(st, n, e.at, 'lost', 'next prompt arrived');
      else if (n.turn) {
        const t = n.turn;
        const merged = { ...t, id: t.id ?? e.turnId ?? null, ...(e.prompt ? { prompt: e.prompt.slice(0, 200) } : {}),
          origin: e.prompt?.startsWith('<task-notification>') ? 'agent' as const : t.origin === 'unknown' ? 'prompt' as const : t.origin };
        const next = { ...phase(n, 'running', e.at, 'hook'), turn: merged, bgShell: false };
        delete next.waiting; delete next.idleSince;
        return { ...st, instance: next };
      }
      const cur = st.instance!;
      const prompt = (e.prompt ?? '').slice(0, 200);
      const turn: Turn = {
        id: e.turnId ?? null, startedAt: e.at,
        origin: prompt.startsWith('<task-notification>') ? 'agent' : 'prompt',
        ...(prompt ? { prompt } : {}),
      };
      const next = { ...phase(cur, 'running', e.at, 'hook'), turn, bgShell: false };
      delete next.waiting; delete next.idleSince;
      return { ...st, instance: next };
    }
    case 'PreToolUse':
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      if (n.waiting && (n.waiting.agentId ?? null) === (e.agentId ?? null)) { n = { ...n }; delete n.waiting; }
      if (!main) return { ...s, instance: n };
      if (n.phase === 'waiting' || n.phase === 'idle' || n.phase === 'booting' || n.phase === 'unknown') {
        n = phase(n, 'running', e.at, 'hook');
        if (!n.turn) n = { ...n, turn: { id: e.turnId ?? null, startedAt: e.at, origin: 'unknown' } };
        delete n.idleSince;
      }
      return { ...s, instance: n };
    }
    case 'PermissionRequest':
      return { ...s, instance: { ...phase(n, 'waiting', e.at, 'hook'), waiting: { for: 'permission prompt', ...(e.tool ? { tool: e.tool } : {}), ...(e.agentId ? { agentId: e.agentId } : {}) } } };
    case 'Notification': {
      const t = e.notificationType;
      if ((t === 'permission_prompt' || t === 'elicitation_dialog') && n.phase !== 'waiting' && n.turn) {
        return { ...s, instance: { ...phase(n, 'waiting', e.at, 'hook'), waiting: { for: t === 'elicitation_dialog' ? 'question' : 'permission prompt' } } };
      }
      return { ...s, instance: n };
    }
    case 'SubagentStop':
      if (n.waiting?.agentId && n.waiting.agentId === e.agentId) {
        n = { ...n }; delete n.waiting;
        if (n.phase === 'waiting') n = phase(n, 'running', e.at, 'hook');
      }
      return { ...s, instance: n };
    case 'Stop':
    case 'StopFailure':
    case 'Interrupt': {
      if (!main) return { ...s, instance: n };
      // An earlier turn's end arriving late: the open turn began after it (TLC found this, docs/spec/AgentPane.tla).
      if (n.turn && n.turn.startedAt > e.at && (e.turnId === undefined || n.turn.id !== e.turnId)) return { ...s, instance: n };
      const st = closeTurn({ ...s, instance: n }, n, e.at, outcomeOf(e), reasonOf(e), e.turnId ?? null);
      const after = st.instance!;
      const withFlight = e.inFlight ? { ...after, inFlight: e.inFlight } : after;
      return { ...st, instance: phase(withFlight, 'idle', e.at, 'hook') };
    }
    case 'PreCompact':
      return { ...s, instance: phase(n, 'compacting', e.at, 'hook') };
    case 'PostCompact':
      return { ...s, instance: phase(n, n.turn ? 'running' : 'idle', e.at, 'hook') };
    case 'SessionEnd': {
      const st = n.turn ? closeTurn({ ...s, instance: n }, n, e.at, 'ended', e.reason) : { ...s, instance: n };
      const after = { ...st.instance!, sessionId: null };
      return { ...st, instance: phase(after, 'idle', e.at, 'hook') };
    }
  }
}

function outcomeOf(e: HookEv): Outcome {
  return e.name === 'Stop' ? 'done' : e.name === 'StopFailure' ? 'error' : 'interrupted';
}
function reasonOf(e: HookEv): string | undefined {
  if (e.name === 'Interrupt') return [e.source, e.reason].filter(Boolean).join(':') || undefined;
  if (e.name === 'StopFailure') return e.reason;
  return undefined;
}

// ───── the one answer clients read ─────

export interface SleepView { state: 'sleeping' | 'waking' | 'failed'; since?: number; reason?: string; error?: string }

export interface AgentView {
  pane: number;
  sleep: SleepView | null;
  agent: null | {
    kind: AgentKind;
    pid: number;
    sessionId: string | null;
    phase: Phase;
    since: number;
    source: Source;
    waiting?: Waiting;
    turn?: { id: string | null; startedAt: number; origin: Turn['origin'] };
    inFlight?: InFlight;
    bgShell?: boolean;
  };
  lastTurn: LastTurn | null;
  lastSessionId: PaneState['lastSessionId'];
  /** Legacy fields (CMD.AGENT before v2, /api/agent-states): computed from the above, never stored. */
  kind: 'claude-code' | 'codex' | 'agy' | null;
  active: boolean;
  waiting: string | null;
  interrupted: { at: number; reason: 'error' | 'interrupted' | 'cancelled'; message?: string } | null;
}

export function viewOf(pane: number, s: PaneState, sleep: SleepView | null): AgentView {
  const i = s.instance;
  const agent = i ? {
    kind: i.kind, pid: i.pid, sessionId: i.sessionId, phase: i.phase, since: i.since, source: i.source,
    ...(i.waiting ? { waiting: i.waiting } : {}),
    ...(i.turn ? { turn: { id: i.turn.id, startedAt: i.turn.startedAt, origin: i.turn.origin } } : {}),
    ...(i.inFlight && (i.inFlight.tasks || i.inFlight.crons) ? { inFlight: i.inFlight } : {}),
    ...(i.bgShell ? { bgShell: true } : {}),
  } : null;
  const lt = s.lastTurn;
  const interrupted = lt && (lt.outcome === 'interrupted' || lt.outcome === 'error') && !(i?.turn)
    ? { at: lt.at, reason: lt.outcome === 'error' ? 'error' as const : (lt.reason?.startsWith('user') ? 'cancelled' as const : 'interrupted' as const), ...(lt.reason ? { message: lt.reason } : {}) }
    : null;
  const legacyKind = i ? (i.kind === 'claude' ? 'claude-code' : i.kind) : null;
  return {
    pane, sleep, agent, lastTurn: lt, lastSessionId: s.lastSessionId,
    kind: legacyKind,
    active: !!i && (i.phase === 'running' || i.phase === 'compacting'),
    waiting: i?.phase === 'waiting' ? (i.waiting?.for ?? 'input') : null,
    interrupted,
  };
}

/** Busy for sleep/restart purposes: anything but a resting agent with nothing in flight. */
export function busyReason(s: PaneState): string | null {
  const i = s.instance;
  if (!i) return null;
  if (i.phase !== 'idle') return i.phase === 'waiting' ? `waiting: ${i.waiting?.for ?? 'input'}` : i.phase;
  if (i.turn) return 'turn open';
  if (i.bgShell) return 'background shell';
  if (i.inFlight && (i.inFlight.tasks || i.inFlight.crons)) return `in flight: ${i.inFlight.tasks} task(s), ${i.inFlight.crons} cron(s)`;
  return null;
}
