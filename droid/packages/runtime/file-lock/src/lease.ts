import * as fs from 'fs/promises';

import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { sleep } from '@factory/utils/time';

import { FileLockTimeoutError } from './errors';
import {
  acquireFileLock,
  readFileLockOwner,
  releaseFileLock,
  tryReclaimFileLock,
} from './fileLock';

import type { FileLeaseOptions, FileLeaseWatch } from './types';

/**
 * Fold one look at a lock held by a live process into a waiter's watch.
 * `ageMs` is how long ago the holder last renewed the lock, or null when
 * the lock is gone or its age cannot be read. The waiter may take the lock
 * over once its own looks, none more than `maxLookGapMs` apart, have seen
 * the lease expired for `takeoverWatchMs`. A longer gap starts the watch
 * over: a sleeping machine suspends the holder along with the waiter, and a
 * holder that resumes must get the chance to renew before it loses a turn
 * it may still finish.
 */
export function watchFileLease(
  watch: FileLeaseWatch | null,
  lookAt: number,
  ageMs: number | null,
  options: Pick<
    FileLeaseOptions,
    'staleMs' | 'takeoverWatchMs' | 'maxLookGapMs'
  >
): { watch: FileLeaseWatch | null; takeOver: boolean } {
  if (ageMs === null || ageMs < options.staleMs) {
    return { watch: null, takeOver: false };
  }
  const expiredSince =
    watch !== null && lookAt - watch.lastLookAt <= options.maxLookGapMs
      ? watch.expiredSince
      : lookAt;
  return {
    watch: { expiredSince, lastLookAt: lookAt },
    takeOver: lookAt - expiredSince >= options.takeoverWatchMs,
  };
}

/**
 * Milliseconds since the lock was last renewed, or null when it is gone or
 * cannot be inspected; a lock whose age is unknown is never taken over.
 */
async function leaseAgeMs(lockPath: string): Promise<number | null> {
  try {
    // A lease dated in the future (a clock stepped back, a restored copy)
    // would otherwise never expire; nothing renews it into the future.
    return Math.abs(Date.now() - Math.floor((await fs.stat(lockPath)).mtimeMs));
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      logWarn('File lease age could not be read', {
        path: lockPath,
        cause: error,
      });
    }
    return null;
  }
}

/**
 * One attempt at the lock, which reclaims the lock of a holder that died but
 * never a live holder's; null when someone holds it. A rename Windows refuses
 * while no one holds the lock is retried for up to `waitMs`.
 */
async function tryAcquireFileLock(
  lockPath: string,
  staleMs: number,
  waitMs: number
): Promise<string | null> {
  try {
    return await acquireFileLock(lockPath, {
      waitMs,
      refuseBlocked: true,
      staleMs,
    });
  } catch (error) {
    if (error instanceof FileLockTimeoutError) return null;
    throw error;
  }
}

async function acquireFileLease(
  lockPath: string,
  options: FileLeaseOptions
): Promise<string> {
  const deadline = Date.now() + options.waitMs;
  let watch: FileLeaseWatch | null = null;
  for (;;) {
    // A live holder's lock takes the watch below.
    const token = await tryAcquireFileLock(
      lockPath,
      options.staleMs,
      Math.max(0, deadline - Date.now())
    );
    if (token !== null) return token;
    const lookAt = Date.now();
    const look = watchFileLease(
      watch,
      lookAt,
      await leaseAgeMs(lockPath),
      options
    );
    watch = look.watch;
    if (look.takeOver) {
      logWarn('Taking over a file lease its live holder stopped renewing', {
        path: lockPath,
      });
      // Judged again under the reclaim guard, so a renewal that lands
      // after this look keeps the lock with its holder.
      await tryReclaimFileLock(lockPath, {
        staleMs: options.staleMs,
        reclaimStaleWhileAlive: true,
      });
      watch = null;
      continue;
    }
    const remainingMs = deadline - lookAt;
    if (remainingMs <= 0) {
      throw new FileLockTimeoutError(lockPath);
    }
    await sleep(Math.min(options.lookMs, remainingMs));
  }
}

/** Touch the lock while it is still this holder's. */
async function renewFileLease(lockPath: string, token: string): Promise<void> {
  try {
    if ((await readFileLockOwner(lockPath))?.token !== token) return;
    const now = new Date();
    await fs.utimes(lockPath, now, now);
  } catch (error) {
    logWarn('File lease renewal failed', { path: lockPath, cause: error });
  }
}

/**
 * Run `fn` holding a lock that waiters in other processes take over only
 * from a holder that stopped renewing it. The holder renews every
 * `renewMs` while `fn` runs, so a slow `fn` keeps its turn however long it
 * takes. A holder that died loses the lock at once; a live one that stops
 * renewing loses it only after `staleMs`, and only to a waiter that watched
 * it stay expired for `takeoverWatchMs` (see {@link watchFileLease}).
 *
 * @throws FileLockTimeoutError when no turn came within `waitMs`
 */
export async function withFileLease<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: FileLeaseOptions
): Promise<T> {
  const token = await acquireFileLease(lockPath, options);
  let renewing = Promise.resolve();
  const renewal = setInterval(() => {
    renewing = renewing.then(() => renewFileLease(lockPath, token));
  }, options.renewMs);
  try {
    return await fn();
  } finally {
    clearInterval(renewal);
    await renewing;
    try {
      await releaseFileLock(lockPath, token);
    } catch (error) {
      logWarn('File lease release failed', { path: lockPath, cause: error });
    }
  }
}
