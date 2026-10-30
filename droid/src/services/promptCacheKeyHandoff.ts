import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

import { z } from 'zod';

import { logWarn } from '@factory/logging';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import { mutateJsonFileAtomic } from '@factory/runtime/json-store';

/**
 * Prompt cache key handoff. A session that ends offers its
 * `prompt_cache_key` to the same user's next fresh session on this machine
 * that sends the same prompt prefix, so that session's first request reads
 * the prefix the finished one cached instead of starting cold. Every session
 * runs in its own droid process, so the pool is a file they all share, and a
 * key leaves it when claimed: it never has two live owners.
 */

/**
 * OpenAI keeps a cached prefix for about 30 minutes after the request that
 * last used it; the margin covers the wait for the next first request.
 */
const HANDOFF_WINDOW_MS = 25 * 60 * 1000;

/**
 * The pool is read before a session's first request, so another process's
 * write may delay that request by at most this long; past it, the session
 * keeps its own key.
 */
const POOL_LOCK_WAIT_MS = 200;

const PromptCacheKeyPoolSchema = z.object({
  released: z.array(
    z.object({
      key: z.string(),
      owner: z.string(),
      prefix: z.string(),
      usedAt: z.number(),
    })
  ),
});

type PromptCacheKeyPool = z.infer<typeof PromptCacheKeyPoolSchema>;
type ReleasedPromptCacheKey = PromptCacheKeyPool['released'][number];

/** Sessions trade keys only when the hashes of their prompt prefixes match. */
function hashPromptPrefix(promptPrefix: readonly unknown[]): string {
  return createHash('sha256')
    .update(JSON.stringify(promptPrefix))
    .digest('base64url');
}

async function updatePool(
  update: (
    released: ReleasedPromptCacheKey[],
    now: number
  ) => ReleasedPromptCacheKey[]
): Promise<void> {
  const poolPath = getFactoryHomeOperationalPath(
    'state',
    'prompt-cache-keys.json'
  );
  await fs.promises.mkdir(path.dirname(poolPath), { recursive: true });
  await mutateJsonFileAtomic(
    poolPath,
    `${poolPath}.bak`,
    (data): data is PromptCacheKeyPool =>
      PromptCacheKeyPoolSchema.safeParse(data).success,
    () => ({ released: [] }),
    (pool) => {
      const now = Date.now();
      const before = JSON.stringify(pool.released);
      pool.released = update(
        pool.released.filter((entry) => now - entry.usedAt < HANDOFF_WINDOW_MS),
        now
      );
      return JSON.stringify(pool.released) !== before;
    },
    // A claim that fails to save must not stay claimable, so failures throw
    // and the session keeps its own key.
    { throwOnError: true, lock: { waitMs: POOL_LOCK_WAIT_MS } }
  );
}

/**
 * Runs on a session's first main-agent request in a process. Takes `key`,
 * the session's current key, back out of the pool, so nothing claims it
 * while the session runs again. With `claim`, also claims the most recently
 * used key the same owner released for the same prompt prefix.
 */
export async function takePromptCacheKey(params: {
  key: string;
  owner: string;
  promptPrefix: readonly unknown[];
  claim: boolean;
}): Promise<{ key: string; idleMs: number } | undefined> {
  const outcome: { claimed?: { key: string; idleMs: number } } = {};
  try {
    const prefix = hashPromptPrefix(params.promptPrefix);
    await updatePool((released, now) => {
      const remaining = released.filter((entry) => entry.key !== params.key);
      const newest = params.claim
        ? remaining
            .filter(
              (entry) => entry.owner === params.owner && entry.prefix === prefix
            )
            .sort((a, b) => b.usedAt - a.usedAt)[0]
        : undefined;
      if (!newest) return remaining;
      outcome.claimed = { key: newest.key, idleMs: now - newest.usedAt };
      return remaining.filter((entry) => entry !== newest);
    });
  } catch (error) {
    logWarn('[PromptCache] Could not take a key from the handoff pool', {
      cause: error,
    });
    return undefined;
  }
  return outcome.claimed;
}

/**
 * Runs when a session ends in the process that used its key last, at
 * `usedAt`: offers the key to the owner's next fresh session with the same
 * prompt prefix while the provider may still hold that prefix.
 */
export async function releasePromptCacheKey({
  promptPrefix,
  ...released
}: Omit<ReleasedPromptCacheKey, 'prefix'> & {
  promptPrefix: readonly unknown[];
}): Promise<void> {
  if (Date.now() - released.usedAt >= HANDOFF_WINDOW_MS) return;
  try {
    const entry = { ...released, prefix: hashPromptPrefix(promptPrefix) };
    await updatePool((pool) => [
      ...pool.filter((other) => other.key !== entry.key),
      entry,
    ]);
  } catch (error) {
    logWarn('[PromptCache] Could not release a key to the handoff pool', {
      cause: error,
    });
  }
}
