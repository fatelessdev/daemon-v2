// Daemon (factory-deviations row 220, docs/claude-plan-relay.md): the Claude
// plan relay sends Droid's request with Claude Code's billing and identity
// blocks in front. Whatever the two requests hold, the merged body must be
// Droid's, carry nothing of Claude Code's own messages, keep Droid's cache
// marks (and add none), and carry a billing code that matches the messages
// actually sent.
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';

import { compose } from '@factory/droid-core/llms/provider/anthropic/claude-plan/relay/compose';
import {
  billingCode,
  firstUserText,
} from '@factory/droid-core/llms/provider/anthropic/claude-plan/relay/fingerprint';
import { WorkerPool } from '@factory/droid-core/llms/provider/anthropic/claude-plan/relay/workers';

const CC_ONLY = 'CC-ONLY-MARKER';
const VERSION = '2.1.329';

const cacheMark = fc.option(fc.constant({ type: 'ephemeral' }), { nil: undefined });

const text = fc.string({ maxLength: 40 }).filter((s) => !s.includes(CC_ONLY));

const textBlock = fc
  .record({ text, mark: cacheMark })
  .map(({ text: t, mark }) => ({ type: 'text', text: t, ...(mark ? { cache_control: mark } : {}) }));

const droidSystem = fc.oneof(text, fc.array(textBlock, { maxLength: 4 }));

const droidMessages = fc.array(
  fc.record({
    role: fc.constantFrom('user', 'assistant'),
    content: fc.oneof(text, fc.array(textBlock, { minLength: 1, maxLength: 3 })),
  }),
  { minLength: 1, maxLength: 5 }
);

const droidBody = fc.record(
  {
    model: fc.constantFrom('claude-haiku-5-5', 'claude-opus-5-5'),
    max_tokens: fc.integer({ min: 1, max: 64000 }),
    stream: fc.boolean(),
    system: droidSystem,
    messages: droidMessages,
    tools: fc.array(
      fc.record({ name: text, description: text, input_schema: fc.constant({ type: 'object' }) }),
      { maxLength: 3 }
    ),
    thinking: fc.option(fc.constant({ type: 'adaptive' }), { nil: undefined }),
    metadata: fc.constant({ user_id: 'droid' }),
  },
  { requiredKeys: ['model', 'max_tokens', 'messages'] }
);

/** Claude Code's request for a turn the relay fed `fed`. */
function ccBody(fed: string) {
  return {
    model: 'claude-haiku-5-5',
    system: [
      {
        type: 'text',
        text: `x-anthropic-billing-header: cc_version=${VERSION}.${billingCode(fed, VERSION)}; cc_entrypoint=daemon;`,
        cache_control: { type: 'ephemeral' },
      },
      { type: 'text', text: 'You are Claude Code.', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: `${CC_ONLY} system`, cache_control: { type: 'ephemeral' } },
    ],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: `<system-reminder>${CC_ONLY}</system-reminder>` },
          { type: 'text', text: fed, cache_control: { type: 'ephemeral' } },
        ],
      },
    ],
    tools: [{ name: `${CC_ONLY}Tool`, input_schema: { type: 'object' } }],
    metadata: { user_id: 'cc' },
  };
}

const marks = (value: unknown) => JSON.stringify(value).split('"cache_control"').length - 1;

describe('the Claude plan relay', () => {
  test("sends Droid's request behind Claude Code's billing and identity blocks", () => {
    fc.assert(
      fc.property(
        droidBody,
        fc.array(fc.constantFrom('a', 'b', 'context-1m'), { maxLength: 3 }),
        fc.array(fc.constantFrom('b', 'oauth-2025-04-20', 'c'), { maxLength: 3 }),
        fc.boolean(),
        (droid, droidBetas, ccBetas, ccSawSameText) => {
          const sent = firstUserText(droid.messages);
          // The relay feeds Claude Code Droid's first user text; it may hash
          // a different one (it trims or adds to its own message).
          const fed = ccSawSameText ? sent : `${sent} extra`;
          const cc = ccBody(fed);
          const result = compose({
            droidBody: droid,
            ccBody: cc,
            droidBetas,
            ccBetas,
            fedText: fed,
          });
          expect(result.ok).toBe(true);
          if (!result.ok) return;
          const { body } = result;

          const { system, metadata, ...rest } = body as Record<string, unknown>;
          const { system: droidSys, metadata: _m, ...droidRest } = droid;
          expect(rest).toEqual(droidRest);

          const blocks = system as Record<string, unknown>[];
          expect(blocks[0]!.cache_control).toBeUndefined();
          expect(blocks[1]).toEqual({ type: 'text', text: 'You are Claude Code.' });
          expect(blocks[0]!.text).toBe(
            `x-anthropic-billing-header: cc_version=${VERSION}.${billingCode(sent, VERSION)}; cc_entrypoint=daemon;`
          );
          const droidBlocks =
            typeof droidSys === 'string'
              ? droidSys
                ? [{ type: 'text', text: droidSys }]
                : []
              : (droidSys ?? []);
          expect(blocks.slice(2)).toEqual(droidBlocks);

          expect(metadata).toEqual(cc.metadata);
          expect(JSON.stringify(body)).not.toContain(CC_ONLY);
          expect(marks(body)).toBe(marks({ ...droid, metadata: undefined }));
          for (const beta of [...droidBetas, ...ccBetas]) {
            expect(result.betas).toContain(beta);
          }
          expect(new Set(result.betas).size).toBe(result.betas.length);
        }
      ),
      { numRuns: 300 }
    );
  });

  test('shutdown kills the worker and removes the scratch folder', async () => {
    const fakeDir = mkdtempSync(join(tmpdir(), 'relay-fake-claude-'));
    const isWindows = process.platform === 'win32';
    const fakeClaude = join(fakeDir, isWindows ? 'claude.cmd' : 'claude');
    writeFileSync(
      fakeClaude,
      isWindows ? '@echo off\r\nping -n 60 127.0.0.1 >nul\r\n' : '#!/bin/sh\nexec sleep 60\n'
    );
    if (!isWindows) chmodSync(fakeClaude, 0o755);

    const before = new Set(
      readdirSync(tmpdir()).filter((name) => name.startsWith('daemon-claude-plan-'))
    );
    const pool = new WorkerPool(fakeClaude, (turnId) => `http://127.0.0.1:1/t/${turnId}`);
    try {
      const worker = pool.take('claude-haiku-5-5');
      const created = readdirSync(tmpdir()).filter(
        (name) => name.startsWith('daemon-claude-plan-') && !before.has(name)
      );
      expect(created).toHaveLength(1);
      const scratchRoot = join(tmpdir(), created[0]!);
      expect(existsSync(scratchRoot)).toBe(true);
      expect(worker.alive).toBe(true);

      pool.shutdown();

      expect(existsSync(scratchRoot)).toBe(false);
      await worker.exited;
      expect(worker.alive).toBe(false);
    } finally {
      pool.dispose();
      rmSync(fakeDir, { recursive: true, force: true });
    }
  });
});
