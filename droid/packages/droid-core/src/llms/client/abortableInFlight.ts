import type { AbortableInFlight } from './types';

/**
 * Starts shared work under an internal controller so multiple callers can join
 * without transferring ownership to the first caller.
 */
export function startAbortableInFlight<T>(
  run: (signal: AbortSignal) => Promise<T>
): AbortableInFlight<T> {
  const controller = new AbortController();
  const entry: AbortableInFlight<T> = {
    completed: false,
    controller,
    promise: run(controller.signal),
    waiters: 0,
  };
  const markCompleted = (): void => {
    entry.completed = true;
  };
  entry.promise.then(markCompleted, markCompleted);
  return entry;
}

/**
 * Joins shared work with an independently cancellable waiter. The underlying
 * operation is aborted only after its final waiter departs.
 */
export function waitForAbortableInFlight<T>(
  entry: AbortableInFlight<T>,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) {
    if (entry.waiters === 0 && !entry.completed) {
      entry.controller.abort();
    }
    return Promise.reject(
      new DOMException('The operation was aborted', 'AbortError')
    );
  }

  entry.waiters += 1;
  let settled = false;
  return new Promise((resolve, reject) => {
    let onAbort: () => void;
    const release = (): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      entry.waiters -= 1;
      if (
        entry.waiters === 0 &&
        !entry.completed &&
        !entry.controller.signal.aborted
      ) {
        entry.controller.abort();
      }
    };
    onAbort = (): void => {
      release();
      reject(new DOMException('The operation was aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (value) => {
        release();
        resolve(value);
      },
      (error) => {
        release();
        reject(error);
      }
    );
  });
}
