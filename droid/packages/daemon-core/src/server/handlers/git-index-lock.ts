import { logWarn } from '@factory/logging';
import { sleep } from '@factory/utils/time';

import type { ProcessResult } from './types';

/**
 * Most commands report index contention as
 * `fatal: Unable to create '<repo>/.git/index.lock': File exists.`, but
 * builtin `git stash` (default since git 2.36) reports it as
 * `error: could not write index`. That second message also covers permanent
 * write failures, where retrying only costs the backoff before the caller
 * sees the same error.
 */
const INDEX_LOCK_STDERR_PATTERNS = [
  /index\.lock'?:? File exists/i,
  /could not write index/i,
];

/**
 * Backoff schedule for index-lock retries. An opportunistic `git status`
 * index write-back can hold the lock for ~2s on a large repo with a cold
 * stat cache, so the schedule spans that before giving up.
 */
const INDEX_LOCK_RETRY_DELAYS_MS = [100, 200, 400, 800, 1000];

function isGitIndexLockError(stderr: string): boolean {
  return INDEX_LOCK_STDERR_PATTERNS.some((pattern) => pattern.test(stderr));
}

/**
 * Retries a mutating git command while another process holds the index lock.
 * Any other failure (including a checkout blocked by local changes) is
 * returned to the caller untouched on the first attempt.
 */
export async function retryOnGitIndexLock(
  args: string[],
  run: () => Promise<ProcessResult>
): Promise<ProcessResult> {
  let result = await run();

  for (const delayMs of INDEX_LOCK_RETRY_DELAYS_MS) {
    if (result.exitCode === 0 || !isGitIndexLockError(result.stderr)) {
      return result;
    }

    logWarn('[Daemon] git index.lock is held by another process, retrying', {
      command: args[0],
      delay: delayMs,
    });
    await sleep(delayMs);
    result = await run();
  }

  return result;
}
