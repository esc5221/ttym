import type { AgentState } from './app-shared.js';

/** The one reading of an agent's state every badge shows (roster, header, peek, favicon, tab). */
export type AgentStatus = 'ended' | 'asleep' | 'needs' | 'working' | 'booting' | 'idle' | 'none';
export function agentStatus(agent: AgentState | undefined, dead = false): AgentStatus {
  if (dead) return 'ended';
  const sleep = agent?.sleep?.state;
  if (sleep === 'sleeping' || sleep === 'waking') return 'asleep';   // a prompt cannot be answered before waking
  if (agent?.waiting) return 'needs';
  if (agent?.active) return 'working';
  if (agent?.agent?.phase === 'booting') return 'booting';
  return agent?.kind ? 'idle' : 'none';
}

