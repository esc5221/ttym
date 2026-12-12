import { describe, expect, it } from 'vitest';
import { agentStatus } from './agent-status.js';

describe('agentStatus — the one reading every badge shows', () => {
  it('orders ended, asleep, needs, working, booting, idle, none', () => {
    expect(agentStatus({ kind: 'claude-code', active: true, waiting: 'permission prompt' }, true)).toBe('ended');
    expect(agentStatus({ kind: 'claude-code', active: false, waiting: 'x', sleep: { state: 'sleeping', since: 0, rssBefore: 0, reason: 'idle' } })).toBe('asleep');
    expect(agentStatus({ kind: 'claude-code', active: true, waiting: 'permission prompt' })).toBe('needs');
    expect(agentStatus({ kind: 'claude-code', active: true })).toBe('working');
    expect(agentStatus({ kind: 'claude-code', active: false, agent: { kind: 'claude', pid: 1, sessionId: null, phase: 'booting', since: 0, source: 'process' } })).toBe('booting');
    expect(agentStatus({ kind: 'codex', active: false })).toBe('idle');
    expect(agentStatus({ kind: null, active: false })).toBe('none');
    expect(agentStatus(undefined)).toBe('none');
  });
});
