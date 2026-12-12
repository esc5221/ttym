import { describe, expect, it } from 'vitest';
import { parseHookEvent } from './agent-hooks.js';

describe('parseHookEvent', () => {
  it('takes what the hook forwards, drops empties, refuses a body without an event', () => {
    expect(parseHookEvent({ event: 'PermissionRequest', agentId: null, tool: 'Bash', notificationType: null, message: '' })).toEqual({ event: 'PermissionRequest', tool: 'Bash' });
    expect(parseHookEvent({})).toBeNull();
    expect(parseHookEvent(null)).toBeNull();
  });
});
