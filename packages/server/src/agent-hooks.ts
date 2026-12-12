/**
 * The old hook scripts' body (POST /api/internal/sessions/:id/hook). The state machine (agent-state.ts) decides what
 * an event means; this file only reads the body and names how a turn can end without an answer.
 *
 * What used to live here — hookPatch, stopPatch, staleTurnOutcome, the screen fallbacks — turned hooks into meta
 * flags and then repaired the flags a lost hook had left (docs/local/261212_agent-state.html, git history before
 * 2026-12-12). The state machine reads levels instead, so there is nothing to repair.
 */

/** meta.claudeInterrupted — how the last turn ended without an answer. Cleared by the next prompt or a normal Stop. */
export interface Interrupted {
  at: number;
  /**
   * error: StopFailure (API error, connection lost), or an API error on screen ·
   * interrupted: the turn ended with no Stop — Esc (before any output it leaves no trace on screen but
   * the prompt back in the composer), a denied prompt, or, rarely, a Stop that never reached us.
   */
  reason: 'error' | 'interrupted' | 'cancelled';
  message?: string;
}

export interface HookEvent {
  event: string;
  agentId?: string;
  tool?: string;
  notificationType?: string;
  message?: string;
}

export function parseHookEvent(body: unknown): HookEvent | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (typeof b.event !== 'string' || !b.event) return null;
  const str = (v: unknown, max = 200) => (typeof v === 'string' && v ? v.slice(0, max) : undefined);
  return { event: b.event, agentId: str(b.agentId, 64), tool: str(b.tool, 64), notificationType: str(b.notificationType, 64), message: str(b.message) };
}
