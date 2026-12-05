import { MetaError } from '@factory/logging/errors';

/**
 * Message of the rejection produced by `withTimeout`. Shared with
 * `isTimeoutError` so the producer and the narrower never diverge.
 */
const TIMEOUT_ERROR_MESSAGE = 'Operation timed out';

/**
 * The rejection `withTimeout` produces for a bound of `timeoutMs`, for a
 * caller that finds a bound spent by other means than the timer.
 */
export function timeoutError(timeoutMs: number): MetaError {
  return new MetaError(TIMEOUT_ERROR_MESSAGE, { timeout: timeoutMs });
}

/**
 * Cap a transport timeout by an absolute deadline, refusing work once it expires.
 * Without a deadline, retain the caller's default (including an SDK default).
 */
export function getRemainingTimeoutMs(
  deadlineAt: number | undefined,
  timeoutMs?: number,
  now = Date.now()
): number | undefined {
  if (deadlineAt === undefined) return timeoutMs;
  const remaining = deadlineAt - now;
  if (remaining <= 0) throw new MetaError('Operation deadline exceeded');
  return timeoutMs === undefined ? remaining : Math.min(timeoutMs, remaining);
}

/**
 * Race a promise against a timeout. If `promise` settles first, the timeout
 * timer is cleared so it does not keep the event loop alive (important in
 * vitest and in long-lived processes that call this frequently).
 */
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(timeoutError(timeoutMs)), timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

/**
 * `call`, joined while it is in flight: a caller whose argument's key has a
 * call pending gets that call instead of starting another. A call into an
 * unavailable resource, such as a stalled mount, can stay pending
 * indefinitely and hold a threadpool thread meanwhile.
 *
 * With `timeoutMs`, every caller gets the call bounded by one deadline from
 * when it started: a caller that arrives after the deadline lapsed is refused
 * at once, and the stalled call holds nothing for the callers that gave up.
 */
export function joinInFlight<A, T>(
  call: (arg: A) => Promise<T>,
  { keyOf, timeoutMs }: { keyOf: (arg: A) => string; timeoutMs?: number }
): (arg: A) => Promise<T> {
  const inFlight = new Map<string, Promise<T>>();
  return (arg) => {
    const key = keyOf(arg);
    const joined = inFlight.get(key);
    if (joined) return joined;
    const pending = call(arg);
    const settle = () => {
      inFlight.delete(key);
    };
    pending.then(settle, settle);
    const shared =
      timeoutMs === undefined ? pending : withTimeout(pending, timeoutMs);
    inFlight.set(key, shared);
    return shared;
  };
}

/**
 * Narrows an unknown error to the rejection produced by `withTimeout`, so
 * callers can distinguish a deadline breach from any other failure.
 */
export function isTimeoutError(error: unknown): error is MetaError {
  return (
    error instanceof MetaError &&
    error.message === TIMEOUT_ERROR_MESSAGE &&
    typeof error.metadata?.timeout === 'number'
  );
}

/**
 * Narrows an unknown error to the reason an `AbortSignal.timeout(...)`
 * deadline aborts with, a DOM `TimeoutError`; a fetch bound by that signal
 * rejects with the reason itself.
 */
export function isAbortTimeoutError(error: unknown): error is Error {
  return error instanceof Error && error.name === 'TimeoutError';
}
