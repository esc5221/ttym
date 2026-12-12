/**
 * The agent-state machine (agent-state.ts) wired to the world: one serialized queue per pane, level readings
 * every second (and at once when Claude rewrites a status record), hooks as they come.
 *
 * This is the only writer of agent state. Everything that asks "what runs in pane N and what is it doing" —
 * push, /api/agents, /api/agent-states, sleep, submit, await — reads `view(N)`.
 */
import { watch, type FSWatcher } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { EMPTY, reduce, viewOf, busyReason, type AgentView, type Ev, type HookEv, type PaneState, type SleepView, type AgentKind } from './agent-state.js';

export interface TrackedSession { id: number; childPid?: number | null; lastOutputAt: number }

export interface TrackerDeps {
  sessions(): TrackedSession[];
  /** The agent under a pane's shell (or the pane process itself), by its own process table read. */
  findAgent(shellPid: number): Promise<{ pid: number; kind: AgentKind } | null>;
  sleepOf(id: number): SleepView | null;
  onChange(view: AgentView, prev: AgentView | null): void;
  /** Under memory pressure: run the level pass only every Nth tick (pressure.ts throttleEvery, as the old sweep did). */
  throttle?(): number;
  /** Turn ends: await settles on these (the event carries the turn it closed). */
  onTurnEnd?(id: number, ev: { turnId: string | null; startedAt: number | null; outcome: string; hook: HookEv | null }): void;
  now?(): number;
  claudeHome?: string;
  log?(line: string): void;
}

export interface StatusRecord { status: 'busy' | 'idle' | 'waiting' | 'shell' | null; waitingFor: string | null; updatedAt?: number; sessionId?: string }

export async function readStatusRecord(home: string, pid: number): Promise<StatusRecord | null> {
  try {
    const raw = JSON.parse(await readFile(resolve(home, 'sessions', `${pid}.json`), 'utf8')) as Record<string, unknown>;
    const st = raw.status;
    const status = st === 'busy' || st === 'idle' || st === 'waiting' || st === 'shell' ? st : null;
    const at = typeof raw.statusUpdatedAt === 'number' ? raw.statusUpdatedAt : typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined;
    return { status, waitingFor: typeof raw.waitingFor === 'string' ? raw.waitingFor : null, ...(at !== undefined ? { updatedAt: at } : {}),
      ...(typeof raw.sessionId === 'string' && raw.sessionId ? { sessionId: raw.sessionId } : {}) };
  } catch { return null; }
}

const same = (a: AgentView | null, b: AgentView) => !!a && JSON.stringify(a) === JSON.stringify(b);

export class AgentTracker {
  private states = new Map<number, PaneState>();
  private views = new Map<number, AgentView>();
  private queues = new Map<number, Promise<void>>();
  private prompts = new Map<number, Array<{ at: number; prompt: string }>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private watcher: FSWatcher | null = null;
  private soon: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private readonly startedAt = Date.now();
  private readonly home: string;

  constructor(private deps: TrackerDeps) {
    this.home = deps.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR || resolve(process.env.HOME || '/tmp', '.claude'));
  }

  private now() { return this.deps.now?.() ?? Date.now(); }

  start(intervalMs = 1000) {
    let tick = 0;
    this.timer = setInterval(() => { if (tick++ % Math.max(1, this.deps.throttle?.() ?? 1) === 0) void this.reconcile(); }, intervalMs);
    this.timer.unref?.();
    try {
      // Claude rewrites sessions/<pid>.json on every status change: read it within ~50 ms instead of waiting a tick.
      this.watcher = watch(resolve(this.home, 'sessions'), () => {
        if (this.soon) return;
        this.soon = setTimeout(() => { this.soon = null; void this.reconcile(); }, 40);
      });
      this.watcher.on('error', () => { this.watcher?.close(); this.watcher = null; });
    } catch { /* no sessions dir yet: the interval covers it */ }
    void this.reconcile();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.watcher?.close();
    if (this.soon) clearTimeout(this.soon);
  }

  /** Serialize per pane: reducers see events one at a time, in arrival order. */
  ingest(id: number, ev: Ev): Promise<AgentView> {
    const prev = this.queues.get(id) ?? Promise.resolve();
    const next = prev.then(() => this.apply(id, ev));
    this.queues.set(id, next.catch(() => {}));
    return next.then(() => this.view(id));
  }

  private apply(id: number, ev: Ev) {
    if (ev.type === 'hook' && ev.name === 'UserPromptSubmit' && !ev.agentId) {
      const list = (this.prompts.get(id) ?? []).filter((p) => ev.at - p.at < 60_000);
      list.push({ at: ev.at, prompt: ev.prompt ?? '' });
      this.prompts.set(id, list.slice(-8));
    }
    const before = this.states.get(id) ?? EMPTY;
    const after = reduce(before, ev);
    if (after !== before) this.states.set(id, after);
    // A turn closed by this event: tell whoever waits on it.
    if (before.instance?.turn && !after.instance?.turn && after.lastTurn && after.lastTurn !== before.lastTurn) {
      this.deps.onTurnEnd?.(id, { turnId: after.lastTurn.id, startedAt: before.instance.turn.startedAt, outcome: after.lastTurn.outcome, hook: ev.type === 'hook' ? ev : null });
    } else if (ev.type === 'hook' && (ev.name === 'Stop' || ev.name === 'StopFailure' || ev.name === 'SessionEnd' || ev.name === 'Interrupt') && !ev.agentId
               && !before.instance?.turn
               // the same end said twice (an old hook script beside the new one, a retried curl): not a second turn
               && !(before.lastTurn && ev.at - before.lastTurn.at < 3_000 && (ev.turnId === undefined || ev.turnId === before.lastTurn.id))) {
      // A turn end for a turn we never saw open (hook-only Codex, an old script, a server restart mid-turn).
      this.deps.onTurnEnd?.(id, { turnId: ev.turnId ?? null, startedAt: null, outcome: ev.name === 'Stop' ? 'done' : ev.name === 'StopFailure' ? 'error' : ev.name === 'Interrupt' ? 'interrupted' : 'ended', hook: ev });
    }
    this.publish(id);
  }

  /** Re-derive the view (sleep comes from the sleeper) and push when it changed. */
  publish(id: number) {
    const v = viewOf(id, this.states.get(id) ?? EMPTY, this.deps.sleepOf(id));
    const prev = this.views.get(id) ?? null;
    if (same(prev, v)) return;
    this.views.set(id, v);
    this.deps.onChange(v, prev);
  }

  view(id: number): AgentView {
    return this.views.get(id) ?? viewOf(id, this.states.get(id) ?? EMPTY, this.deps.sleepOf(id));
  }

  state(id: number): PaneState { return this.states.get(id) ?? EMPTY; }
  /** Prompts the agent took (UserPromptSubmit) since `t` — how deliver knows its text went in, without the screen. */
  promptsSince(id: number, t: number): string[] { return (this.prompts.get(id) ?? []).filter((p) => p.at >= t).map((p) => p.prompt); }
  busy(id: number): string | null { return busyReason(this.state(id)); }
  all(): AgentView[] { return this.deps.sessions().map((s) => this.view(s.id)); }

  forget(id: number) { this.states.delete(id); this.views.delete(id); this.queues.delete(id); this.prompts.delete(id); }

  /** One pass of level readings for every pane. Never overlaps itself. */
  async reconcile(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const at = this.now();
      const live = this.deps.sessions();
      const ids = new Set(live.map((s) => s.id));
      for (const id of [...this.states.keys()]) if (!ids.has(id)) this.forget(id);
      await Promise.all(live.map(async (s) => {
        const found = s.childPid ? await this.deps.findAgent(s.childPid).catch(() => undefined) : null;
        if (found === undefined) return;   // the process table could not be read: say nothing rather than "gone"
        await this.ingest(s.id, { type: 'proc', at, found });
        if (found?.kind === 'claude') {
          const rec = await readStatusRecord(this.home, found.pid);
          // Every pass, not only when the record changed: re-applying a level reading is what puts a wrong answer right
          // (an earlier turn's late Stop, a hook that raced the record). The reducer ignores records older than it knows.
          if (rec && rec.status) {
            await this.ingest(s.id, { type: 'status', at, pid: found.pid, status: rec.status, waitingFor: rec.waitingFor, ...(rec.updatedAt !== undefined ? { updatedAt: rec.updatedAt } : {}), ...(rec.sessionId ? { sessionId: rec.sessionId } : {}) });
          }
        }
        // no output since this server started (lastOutputAt 0): quiet for at least that long
        const quietFor = at - (s.lastOutputAt || this.startedAt);
        await this.ingest(s.id, { type: 'tick', at, ...(quietFor !== undefined ? { quietFor } : {}) });
        this.publish(s.id);   // sleep changes come from the sleeper, not an event
      }));
    } finally {
      this.running = false;
    }
  }
}

// ───── hook payloads → events ─────

/** The body ttym-agent-hook.sh sends (and spools): the agent's own hook input, trimmed, plus its pid. */
/** `at` is when the server received it; a spooled event (bodyTime) keeps the time the hook wrote — second-grained. */
export function hookEventFrom(body: Record<string, unknown>, at: number, bodyTime = false): HookEv | null {
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const name = str(body.event) ?? str(body.hook_event_name);
  const kind = body.agent === 'codex' ? 'codex' : 'claude';
  const valid = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest',
    'Notification', 'SubagentStop', 'Stop', 'StopFailure', 'Interrupt', 'PreCompact', 'PostCompact', 'SessionEnd']);
  if (!name || !valid.has(name)) return null;
  const pid = typeof body.pid === 'number' && body.pid > 1 ? body.pid : undefined;
  // The hook's own time when it is millisecond-precise (ttym-agent-hook.sh); old scripts and seconds-only times fall back
  // to receipt (live) or their own coarse time (spool, bodyTime).
  const own = typeof body.at === 'number' && body.at > 0 ? body.at : undefined;
  const t = own !== undefined && (body.atMs === true || bodyTime) ? Math.min(own, at) : at;
  const inFlight = body.inFlight && typeof body.inFlight === 'object'
    ? { tasks: Number((body.inFlight as Record<string, unknown>).tasks) || 0, crons: Number((body.inFlight as Record<string, unknown>).crons) || 0 }
    : undefined;
  return {
    type: 'hook', at: t, kind, name: name as HookEv['name'],
    ...(pid ? { pid } : {}),
    ...(str(body.sessionId) ? { sessionId: str(body.sessionId) } : {}),
    ...(str(body.turnId) ? { turnId: str(body.turnId) } : {}),
    ...(str(body.source) ? { source: str(body.source) } : {}),
    ...(str(body.reason) ? { reason: str(body.reason) } : {}),
    ...(str(body.tool) ? { tool: str(body.tool) } : {}),
    ...(str(body.agentId) ? { agentId: str(body.agentId) } : {}),
    ...(str(body.notificationType) ? { notificationType: str(body.notificationType) } : {}),
    ...(typeof body.prompt === 'string' ? { prompt: body.prompt.slice(0, 200) } : {}),
    ...(inFlight ? { inFlight } : {}),
  };
}
