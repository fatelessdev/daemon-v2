import { describe, expect, test } from 'bun:test';

import {
  detectNestedCallFailure,
  ScriptRunTally,
} from '@/repl/ScriptRunPolicy';
import {
  ScriptTranspiler,
  WEB_GLOBALS_POLYFILL,
} from '@/repl/worker/transpiler';
import { HACKBOT_AIRGAP_PROFILE } from '@/sandbox/hackbotAirgapPolicy';
import { getSessionService } from '@/services/SessionService';
import {
  getDesignGuidelinesInfo,
  getGuidelinesInfo,
  getPersonalGuidelinesInfo,
} from '@/utils/getGuidelinesInfo';
import {
  getSystemInfo,
  resolveSessionPersonalInstructions,
} from '@/utils/systemInfo';

describe('ScriptRunTally nested failure / incomplete hoisting', () => {
  test('happy-path calls produce undefined nestedFailuresEntry (zero overhead)', () => {
    const tally = new ScriptRunTally();
    tally.dispatched();
    tally.settled({
      toolName: 'Execute',
      input: { command: 'echo ok' },
      handle: 'r1',
      isError: false,
      value: { exitCode: 0, output: '{"ok":true,"status":200}\n' },
    });
    expect(tally.nestedFailuresEntry()).toBeUndefined();
  });

  test('hoists nested timeout (isError: true) that user JS did not print', () => {
    const tally = new ScriptRunTally();
    tally.dispatched();
    tally.settled({
      toolName: 'Execute',
      input: { command: 'sleep 200' },
      handle: 'r2',
      isError: true,
      errorText: 'Command timed out after 180 seconds and was killed',
    });
    const entry = tally.nestedFailuresEntry();
    expect(entry).toBeDefined();
    expect(entry!.text).toContain('INCOMPLETE / NESTED CALL FAILURES (1)');
    expect(entry!.text).toContain('[error]');
    expect(entry!.text).toContain('Command timed out after 180 seconds');
  });

  test('hoists non-zero Execute exit and structured stopped_reason / ok:false / incomplete', () => {
    const tally = new ScriptRunTally();
    tally.settled({
      toolName: 'Execute',
      input: { command: 'hb probe https://t/api --mine-params both' },
      handle: 'r1',
      isError: false,
      value: {
        exitCode: 0,
        output: JSON.stringify({
          ok: true,
          discovered: [],
          stopped_reason: 'host_rate_limit',
          incomplete: true,
          warning: 'stopped at 20/80 params',
        }),
      },
    });
    tally.settled({
      toolName: 'Execute',
      input: { command: 'hb sweep --mode authz-matrix' },
      handle: 'r2',
      isError: false,
      value: {
        exitCode: 1,
        output: JSON.stringify({ ok: false, error: 'rate_limited' }),
      },
    });
    const entry = tally.nestedFailuresEntry();
    expect(entry).toBeDefined();
    expect(entry!.text).toContain('INCOMPLETE / NESTED CALL FAILURES (2)');
    expect(entry!.text).toContain('[incomplete]');
    expect(entry!.text).toContain('stopped_reason=host_rate_limit');
    expect(entry!.text).toContain('[exit]');
    expect(entry!.text).toContain('exit 1');
  });

  test('detectNestedCallFailure catches structured ok:false on direct tool value', () => {
    const f = detectNestedCallFailure({
      toolName: 'Execute',
      input: { command: 'hb obs jwt flow_missing' },
      isError: false,
      value: { ok: false, error: 'flow not found' },
    });
    expect(f?.kind).toBe('incomplete');
    expect(f?.detail).toContain('flow not found');
  });
});

describe('WEB_GLOBALS_POLYFILL in ScriptTranspiler', () => {
  test('is single-line (no newlines) so statementAt line numbers stay exact', () => {
    expect(WEB_GLOBALS_POLYFILL).not.toContain('\n');
    expect(WEB_GLOBALS_POLYFILL).not.toContain('\r');
    const transpiler = new ScriptTranspiler();
    const out = transpiler.transpile('text("line1");\ntext("line2");');
    const lines = out.code.split('\n');
    expect(lines[0]).toContain('URLSearchParams');
    expect(lines[0]).toContain('globalThis.atob');
    const idx1 = lines.findIndex((l) => l.includes('text("line1")'));
    expect(idx1).toBeGreaterThan(0);
    expect(out.statementAt(idx1 + 1)).toContain('text("line1")');
  });

  test('provides working atob, btoa, TextEncoder, TextDecoder, URLSearchParams when absent', () => {
    // Evaluate the polyfill inside a synthetic sandbox where those globals are undefined.
    const fakeGlobal: Record<string, unknown> = {};
    const fn = new Function('globalThis', WEB_GLOBALS_POLYFILL);
    fn(fakeGlobal);

    const btoaFn = fakeGlobal.btoa as (s: string) => string;
    const atobFn = fakeGlobal.atob as (s: string) => string;
    expect(btoaFn('hello world')).toBe('aGVsbG8gd29ybGQ=');
    expect(atobFn('aGVsbG8gd29ybGQ=')).toBe('hello world');
    expect(atobFn('aGVsbG8')).toBe('hello');

    const TE = fakeGlobal.TextEncoder as new () => { encode(s: string): Uint8Array };
    const TD = fakeGlobal.TextDecoder as new () => { decode(b: Uint8Array): string };
    const encoded = new TE().encode('café 🚀');
    expect(encoded).toBeInstanceOf(Uint8Array);
    expect(new TD().decode(encoded)).toBe('café 🚀');

    const USP = fakeGlobal.URLSearchParams as new (
      init?: unknown
    ) => {
      get(k: string): string | null;
      getAll(k: string): string[];
      append(k: string, v: string): void;
      set(k: string, v: string): void;
      delete(k: string): void;
      toString(): string;
      size: number;
    };
    const p = new USP('?a=1&b=hello+world&a=2');
    expect(p.get('a')).toBe('1');
    expect(p.getAll('a')).toEqual(['1', '2']);
    expect(p.get('b')).toBe('hello world');
    expect(p.size).toBe(3);
    p.set('a', '9');
    expect(p.getAll('a')).toEqual(['9']);
    p.append('c', 'x y');
    expect(p.toString()).toBe('a=9&b=hello+world&c=x+y');
    p.delete('b');
    expect(p.toString()).toBe('a=9&c=x+y');
  });
});

describe('AGENTS.md suppression in hackbot-airgap sessions', () => {
  test('returns zero repo/personal guidelines when sandboxProfile is hackbot-airgap', async () => {
    const ss = getSessionService();
    const orig = ss.getSandboxProfile.bind(ss);
    (ss as unknown as { getSandboxProfile: () => string | undefined }).getSandboxProfile = () =>
      HACKBOT_AIRGAP_PROFILE;
    try {
      expect(await getGuidelinesInfo('/home/fate1ess/hackbot')).toEqual([]);
      expect(await getDesignGuidelinesInfo('/home/fate1ess/hackbot')).toEqual([]);
      expect(await getPersonalGuidelinesInfo()).toEqual([]);
      expect(await resolveSessionPersonalInstructions('sess-test')).toBeUndefined();
      const sys = await getSystemInfo();
      expect(sys.guidelinesInfo).toEqual([]);
      expect(sys.designGuidelinesInfo).toEqual([]);
    } finally {
      (ss as unknown as { getSandboxProfile: () => string | undefined }).getSandboxProfile = orig;
    }
  });
});
