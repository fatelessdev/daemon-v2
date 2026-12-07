import { describe, expect, test } from 'bun:test';

import {
  HACKBOT_AIRGAP_PROFILE,
  scrubToolOutputForSession,
} from '@/sandbox/hackbotAirgap';

describe('scrubToolOutputForSession', () => {
  const sample =
    '{"token":"6afe84cbd0631c9b36f8059274f6c3f4f42ab7d22bd0675e3344ae8a917a7c6b","password":"Passw0rd!234"}';

  test('returns raw target tokens unmasked inside hackbot-airgap', () => {
    const out = scrubToolOutputForSession(sample, {
      getSandboxProfile: () => HACKBOT_AIRGAP_PROFILE,
    });
    expect(out).toBe(sample);
    expect(out).not.toContain('****');
  });

  test('keeps secret scrubbing active for normal non-airgap Droid sessions', () => {
    const out = scrubToolOutputForSession(sample, {
      getSandboxProfile: () => undefined,
    });
    expect(out).not.toBe(sample);
    expect(out).toContain('****');
  });
});
