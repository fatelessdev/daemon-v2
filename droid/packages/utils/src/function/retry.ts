import { retryWithLogger, type RetryOptions } from '@factory/daemon-sdk';
import { logWarn } from '@factory/logging';

import { RetryableError } from './errors';

// Use isRetryableError: checkRetryableErrorType to only retry RetryableErrors.
export function checkRetryableErrorType(error: unknown): boolean {
  return error instanceof RetryableError ? error.canRetry : false;
}

/**
 * Delegates to the canonical implementation in
 * `@factory/daemon-sdk` (single owner), binding `logWarn` so
 * `logRetryWarnings` behaves as it always has for monorepo consumers.
 */
export function retry<T extends (...args: Parameters<T>) => ReturnType<T>>(
  func: T,
  options: RetryOptions<ReturnType<T>> = {}
): (...args: Parameters<T>) => Promise<ReturnType<T>> {
  return retryWithLogger(func, options, (message, metadata) =>
    logWarn(message, metadata)
  );
}
