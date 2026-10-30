import { MetaError } from '@factory/logging/errors';

/** Indicates that another live process held a file lock past its wait budget. */
export class FileLockTimeoutError extends MetaError {
  constructor(lockPath: string) {
    super('Timed out waiting for secure storage write lock', {
      path: lockPath,
    });
    Object.setPrototypeOf(this, FileLockTimeoutError.prototype);
    this.name = 'FileLockTimeoutError';
  }
}

/**
 * Indicates that the caller's own lifetime ended while it waited for a file
 * lock, so it stopped waiting. Distinct from {@link FileLockTimeoutError},
 * which means the lock's own wait budget was spent: this one carries no
 * information about the holder, and the caller that gave up is the only party
 * affected.
 */
export class FileLockAbortedError extends MetaError {
  constructor(lockPath: string) {
    super('Abandoned the wait for a secure storage write lock', {
      path: lockPath,
    });
    Object.setPrototypeOf(this, FileLockAbortedError.prototype);
    this.name = 'FileLockAbortedError';
  }
}
