import type { RetrySchedule } from './types';

const DEFAULT_RETRIES = 3;
const DEFAULT_DELAY = 250;
const DEFAULT_BACKOFF_FACTOR = 2;

export class AbortError extends Error {
  constructor(message: string = 'The operation was aborted') {
    super(message);
    Object.setPrototypeOf(this, AbortError.prototype);
    this.name = 'AbortError';
  }
}

export interface RetryOptions<T> {
  /**
   * Maximum total attempts, either fixed or selected from the latest error.
   */
  retries?: number | ((error: unknown) => number);
  delay?: number;
  exponentialBackoff?: boolean;
  backoffFactor?: number;
  /**
   * If true, apply jitter to backoff delays (randomized between 50%-100% of the computed backoff time).
   */
  jitter?: boolean;
  /**
   * Upper bound on the backoff delay, in milliseconds. Applied before jitter,
   * so retries that reach the cap are still spread out.
   */
  maxDelay?: number;
  onRetry?: (error: unknown, attempt: number) => void;
  /** Runs only after another attempt is admitted, before computing its delay. */
  onBeforeRetry?: (error: unknown) => void;
  /**
   * If false, suppress the built-in `logWarn('Retry attempt failed')` emitted on
   * every failed attempt. Set to false when the caller already records each
   * failure via `onRetry` to avoid duplicate warn logs. Defaults to true.
   */
  logRetryWarnings?: boolean;
  onSuccess?: (attempt: number) => void;
  onAllError?: (error: unknown) => T;
  isRetryableError?: (error: unknown) => boolean;
  signal?: AbortSignal;
  /**
   * Custom delay function. When provided, overrides the default delay/backoff/jitter calculation.
   * Receives the error that triggered the retry, the current attempt number (1-based),
   * and the computed base delay (with exponential backoff and `maxDelay` applied if enabled).
   * Returns the delay in milliseconds.
   */
  getDelay?: (error: unknown, attempt: number, baseDelay: number) => number;
  /**
   * The least time, in milliseconds, the failure itself says to wait, such as
   * a server's retry-after hint. Raises the computed delay and never lowers it; return
   * undefined when the failure carries no hint.
   */
  getRetryAfter?: (error: unknown) => number | undefined;
}

export type RetryWarnLogger = (
  message: string,
  metadata?: Record<string, unknown>
) => void;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeRetryDelay(
  {
    delay,
    exponentialBackoff,
    backoffFactor,
    jitter,
    maxDelay,
    getDelay,
    getRetryAfter,
  }: RetrySchedule,
  error: unknown,
  attempts: number
): number {
  const backoffDelay = exponentialBackoff
    ? delay * backoffFactor ** attempts
    : delay;
  const baseDelayTime =
    maxDelay === undefined ? backoffDelay : Math.min(backoffDelay, maxDelay);
  const computedDelay = getDelay
    ? getDelay(error, attempts, baseDelayTime)
    : jitter
      ? baseDelayTime * 0.5 + Math.random() * baseDelayTime * 0.5
      : baseDelayTime;
  const retryAfter = getRetryAfter?.(error);
  return retryAfter === undefined
    ? computedDelay
    : Math.max(computedDelay, retryAfter);
}

/**
 * The wait before the next attempt after `attempts` failed ones (1-based),
 * or null when `retries` allows no further attempt: the schedule
 * `retryWithLogger` follows. Exported for callers that run their own loop on
 * the same schedule, e.g. under a wall-clock deadline. Whether an error is
 * retryable at all stays with the caller.
 */
export function nextRetryDelay(
  schedule: RetrySchedule,
  error: unknown,
  attempts: number
): number | null {
  const { retries } = schedule;
  const retryLimit = typeof retries === 'function' ? retries(error) : retries;
  return attempts >= retryLimit
    ? null
    : computeRetryDelay(schedule, error, attempts);
}

/**
 * Canonical retry implementation shared by the daemon client and
 * `@factory/utils` (which delegates here so there is a single owner).
 * Warn logging is injected because this package cannot depend on
 * `@factory/logging`.
 */
export function retryWithLogger<
  T extends (...args: Parameters<T>) => ReturnType<T>,
>(
  func: T,
  {
    retries = DEFAULT_RETRIES,
    delay = DEFAULT_DELAY,
    exponentialBackoff = false,
    backoffFactor = DEFAULT_BACKOFF_FACTOR,
    jitter = false,
    maxDelay,
    onRetry,
    onBeforeRetry,
    logRetryWarnings = true,
    onSuccess,
    onAllError,
    isRetryableError,
    signal,
    getDelay,
    getRetryAfter,
  }: RetryOptions<ReturnType<T>> = {},
  logWarn: RetryWarnLogger = () => {}
): (...args: Parameters<T>) => Promise<ReturnType<T>> {
  const schedule: RetrySchedule = {
    retries,
    delay,
    exponentialBackoff,
    backoffFactor,
    jitter,
    maxDelay,
    getDelay,
    getRetryAfter,
  };
  return async function retryWrapper(
    ...args: Parameters<T>
  ): Promise<ReturnType<T>> {
    let attempts = 0;
    let funcError: unknown = new Error('No error captured');
    while (typeof retries === 'function' || attempts < retries) {
      try {
        const result = await func(...args);
        if (onSuccess) {
          onSuccess(attempts);
        }
        return result;
      } catch (error) {
        funcError = error;
        attempts += 1;

        if (isRetryableError && !isRetryableError(funcError)) {
          break;
        }

        if (onRetry) {
          onRetry(funcError, attempts);
        }

        if (logRetryWarnings) {
          logWarn('Retry attempt failed', { cause: error });
        }
      }

      const retryLimit =
        typeof retries === 'function' ? retries(funcError) : retries;
      if (attempts >= retryLimit) {
        break;
      }

      if (signal?.aborted) {
        throw new AbortError();
      }
      onBeforeRetry?.(funcError);

      const delayTime = computeRetryDelay(schedule, funcError, attempts);

      if (signal?.aborted) {
        throw new AbortError();
      }

      if (signal) {
        await new Promise<void>((resolve, reject) => {
          // Detached after each wait: with unbounded retries, one listener
          // left behind per wait would pile up on a long-lived signal.
          const abortListener = new AbortController();
          const timer = setTimeout(() => {
            abortListener.abort();
            resolve();
          }, delayTime);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new AbortError());
            },
            { once: true, signal: abortListener.signal }
          );
        });
      } else {
        await sleep(delayTime);
      }
    }

    // Check if aborted after retry loop exits (edge case: abort during final attempt)
    if (signal?.aborted) {
      throw new AbortError();
    }

    if (onAllError) return onAllError(funcError);
    throw funcError;
  };
}
