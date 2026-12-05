/**
 * Windows-specific retry logic for file operations.
 *
 * On Windows, A/V software can lock files for up to 60 seconds (e.g., Parity Bit9),
 * causing EPERM/EACCES/EBUSY errors. This module follows the graceful-fs pattern
 * used by npm: retry for up to DAEMON_UPDATE_FILE_LOCK_RETRY_MS using
 * setTimeout to yield the scheduler.
 *
 * Yielding is critical because busy-looping starves the A/V process of CPU,
 * preventing it from releasing the lock.
 */

import { setTimeout as sleep } from 'timers/promises';

import { DAEMON_UPDATE_FILE_LOCK_RETRY_MS } from '@factory/droid-sdk-core/protocol/daemon';
import { logInfo } from '@factory/logging';
import { isWindowsSharingViolation } from '@factory/utils/errors/errorCode';

const MAX_BACKOFF_MS = 100;
const BACKOFF_INCREMENT_MS = 10;

/**
 * Run a synchronous file operation, retrying it while Windows reports a file
 * locked, for up to DAEMON_UPDATE_FILE_LOCK_RETRY_MS. The operation must
 * leave the files as it found them whenever it throws a lock error.
 */
export async function retryWhileLocked(operation: () => void): Promise<void> {
  const start = Date.now();
  for (let backoff = 0; ;) {
    try {
      operation();
      return;
    } catch (error) {
      const durationMs = Date.now() - start;
      if (
        isWindowsSharingViolation(error) &&
        durationMs < DAEMON_UPDATE_FILE_LOCK_RETRY_MS
      ) {
        logInfo('Retrying Windows file operation through a lock', {
          durationMs,
          delay: backoff,
          cause: error,
        });
        await sleep(backoff);
        backoff = Math.min(backoff + BACKOFF_INCREMENT_MS, MAX_BACKOFF_MS);
        continue;
      }
      throw error;
    }
  }
}
