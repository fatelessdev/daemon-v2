import { describe, expect, test } from 'bun:test';

import {
  normalizeScriptToolInput,
  scriptCliLlmSchema,
  scriptCliSchema,
} from './schema';

describe('scriptCliSchema alias normalization', () => {
  test('recovers command-only JS script calls', () => {
    const parsed = scriptCliSchema.safeParse({
      command: 'const x = await tools.Read({ file_path: "/tmp/a" }); text(x);',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.script).toContain('tools.Read');
    }
  });

  test('strips stray dummy command/code/content keys when script is present', () => {
    for (const extra of [
      { command: 'x' },
      { command: '' },
      { code: 'noop' },
      { content: 'noop' },
    ]) {
      const parsed = scriptCliSchema.safeParse({
        ...extra,
        script: 'text("ok");',
      });
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.script).toBe('text("ok");');
      }
    }
  });

  test('rejects genuine Execute and Create tool payloads sent to Script', () => {
    const execPayload = scriptCliSchema.safeParse({
      command: 'ls -la',
      riskLevel: 'low',
      summary: 'List files',
    });
    expect(execPayload.success).toBe(false);

    const createPayload = scriptCliSchema.safeParse({
      file_path: '/tmp/foo.txt',
      content: 'hello',
    });
    expect(createPayload.success).toBe(false);
  });

  test('keeps advertised scriptCliLlmSchema strictly single-key', () => {
    const strictReject = scriptCliLlmSchema.safeParse({
      command: 'x',
      script: 'text("ok");',
    });
    expect(strictReject.success).toBe(false);
    expect(
      scriptCliLlmSchema.safeParse(
        normalizeScriptToolInput({ command: 'x', script: 'text("ok");' })
      ).success
    ).toBe(true);
  });
});
