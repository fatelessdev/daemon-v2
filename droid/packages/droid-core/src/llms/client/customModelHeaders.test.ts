import { describe, expect, test } from 'bun:test';

import { resolveCustomModelHeaders } from './customModelHeaders';

describe('resolveCustomModelHeaders', () => {
  test('sends the session id for the placeholder only', () => {
    expect(
      resolveCustomModelHeaders(
        { 'x-opencode-session': '{sessionId}', 'x-other': 'kept {sessionId}' },
        'ses_1'
      )
    ).toEqual({ 'x-opencode-session': 'ses_1', 'x-other': 'kept {sessionId}' });
  });

  test('gives a call without a session an id of its own', () => {
    const headers = { 'x-opencode-session': '{sessionId}', 'x-again': '{sessionId}' };
    const first = resolveCustomModelHeaders(headers, undefined);
    const second = resolveCustomModelHeaders(headers, undefined);
    expect(first['x-opencode-session']).toMatch(/^[0-9a-f-]{36}$/);
    expect(first['x-again']).toBe(first['x-opencode-session']);
    expect(second['x-opencode-session']).not.toBe(first['x-opencode-session']);
  });

  test('leaves headers alone without a placeholder', () => {
    const plain = { authorization: 'Bearer x' };
    expect(resolveCustomModelHeaders(plain, 'ses_1')).toBe(plain);
    expect(resolveCustomModelHeaders(plain, undefined)).toBe(plain);
  });
});
