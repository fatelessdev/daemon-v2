import { MetaError } from '@factory/common/errors';
import { logWarn } from '@factory/logging';

import {
  ConcurrencyLimiter,
  PreemptingConcurrencyLimiter,
  PromisePoolOptions,
  TaskResult,
} from './types';

/**
 * Selects the error for the first-submitted failing task (lowest `index`)
 * rather than whichever task rejected first. `errors` is appended in
 * rejection order, so `errors[0]` is race-dependent; callers that want the
 * deterministic "first item in the task list" error a sequential chain
 * would have surfaced should pick from this instead.
 */
export function getFirstTaskError<T>(
  errors: TaskResult<T>[]
): Error | undefined {
  return errors.reduce<TaskResult<T> | undefined>(
    (earliest, current) =>
      !earliest || current.index < earliest.index ? current : earliest,
    undefined
  )?.error;
}

/**
 * Executes an array of promises with a maximum number of concurrent executions
 * @param tasks Array of functions that return promises
 * @param concurrency Maximum number of promises to run at once
 * @param options Configuration options for error handling
 * @returns Promise that resolves with an array of results and any errors
 */
export async function promisePool<T>(
  tasks: (() => Promise<T>)[],
  concurrency: number,
  options: PromisePoolOptions = {}
): Promise<{
  results: (T | undefined)[];
  errors: TaskResult<T>[];
}> {
  const { stopOnError = false, throwErrors = true } = options;

  const results: (T | undefined)[] = new Array(tasks.length);
  const errors: TaskResult<T>[] = [];
  let currentIndex = 0;
  const inProgress = new Set<Promise<void>>();

  // Process tasks until all are complete
  while (currentIndex < tasks.length || inProgress.size > 0) {
    // Fill the pool up to concurrency limit
    while (inProgress.size < concurrency && currentIndex < tasks.length) {
      const taskIndex = currentIndex;
      const task = tasks[taskIndex];
      if (task === undefined) throw new MetaError('Missing promise pool task');

      const promise = task()
        .then((result) => {
          results[taskIndex] = result;
        })
        .catch((error) => {
          const taskError: TaskResult<T> = {
            status: 'rejected',
            error: error instanceof Error ? error : new Error(String(error)),
            index: taskIndex,
          };
          errors.push(taskError);

          if (stopOnError) {
            throw error; // Stop processing if stopOnError is true
          }
        })
        .finally(() => {
          inProgress.delete(promise);
        });

      inProgress.add(promise);
      currentIndex += 1;
    }

    // Wait for at least one promise to complete before next iteration
    if (inProgress.size > 0) {
      try {
        await Promise.race(inProgress);
      } catch (error) {
        if (stopOnError) {
          // Throw immediately if stopOnError is true
          throw error;
        }
        // Otherwise continue processing remaining tasks
        logWarn('Promise pool task failed, continuing', { cause: error });
      }
    }
  }

  // Handle collected errors based on options
  if (throwErrors && errors.length > 0) {
    const errorMessage = `${errors.length} tasks failed:\n${errors
      .map((e) => `- Task ${e.index}: ${e.error?.message}`)
      .join('\n')}`;
    throw new AggregateError(
      errors.map((e) => e.error),
      errorMessage
    );
  }

  return { results, errors };
}

/**
 * Runs tasks submitted at any time, at most `concurrency` at once; the rest
 * start in submission order as running ones settle. Unlike
 * {@link promisePool}, callers need not know every task up front.
 */
export function createConcurrencyLimiter(
  concurrency: number
): ConcurrencyLimiter {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (task) => {
    if (running < concurrency) {
      running += 1;
    } else {
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
    }
    try {
      return await task();
    } finally {
      // Hand the slot straight to the next task so a new submission cannot
      // take it first.
      const next = waiting.shift();
      if (next) {
        next();
      } else {
        running -= 1;
      }
    }
  };
}

/**
 * Runs tasks submitted at any time, at most `concurrency` at once and the
 * rest in submission order, like {@link createConcurrencyLimiter}, but only
 * while they are wanted. A task that is unwanted when its turn comes never
 * starts, and once a wanted task waits, running tasks that are no longer
 * wanted are aborted, newest first, to free a slot for each waiting one. An
 * aborted task keeps its slot until it settles, so the bound holds. Each
 * task's `isWanted` is read whenever the limiter schedules.
 */
export function createPreemptingConcurrencyLimiter(
  concurrency: number
): PreemptingConcurrencyLimiter {
  type Entry = {
    controller: AbortController;
    isWanted: () => boolean;
    onDrop: (() => void) | undefined;
    start: () => void;
    reject: (reason: unknown) => void;
  };
  /** In the order they started. */
  const running: Entry[] = [];
  const waiting: Entry[] = [];
  const drop = (entry: Entry): void => {
    entry.controller.abort();
    entry.onDrop?.();
  };
  const preempt = (): void => {
    let needed =
      waiting.filter((entry) => entry.isWanted()).length -
      running.filter((entry) => entry.controller.signal.aborted).length;
    for (let index = running.length - 1; needed > 0 && index >= 0; index -= 1) {
      const entry = running[index];
      if (entry && !entry.controller.signal.aborted && !entry.isWanted()) {
        drop(entry);
        needed -= 1;
      }
    }
  };
  const startWaiting = (): void => {
    while (running.length < concurrency) {
      const next = waiting.shift();
      if (!next) break;
      if (next.isWanted()) {
        // Taken here rather than once the task resumes, so a submission in
        // between cannot take the same slot.
        running.push(next);
        next.start();
      } else {
        drop(next);
        next.reject(next.controller.signal.reason);
      }
    }
    preempt();
  };
  return async ({ isWanted, onDrop, run }) => {
    const entry: Entry = {
      controller: new AbortController(),
      isWanted,
      onDrop,
      start: () => {},
      reject: () => {},
    };
    if (!isWanted()) {
      drop(entry);
      preempt();
      throw entry.controller.signal.reason;
    }
    if (running.length < concurrency) {
      running.push(entry);
    } else {
      await new Promise<void>((resolve, reject) => {
        entry.start = resolve;
        entry.reject = reject;
        waiting.push(entry);
        preempt();
      });
    }
    try {
      return await run(entry.controller.signal);
    } finally {
      running.splice(running.indexOf(entry), 1);
      startWaiting();
    }
  };
}

/**
 * Maps `items` through `task`, at most `concurrency` at once, and returns the
 * results in the items' order. When a task fails, items after it that have
 * not started are skipped, and the earliest item's error is thrown as it was
 * thrown, as mapping them one at a time would.
 */
export async function mapConcurrently<TItem, TResult>(
  items: readonly TItem[],
  concurrency: number,
  task: (item: TItem) => Promise<TResult>
): Promise<TResult[]> {
  const limit = createConcurrencyLimiter(concurrency);
  let earliestFailedIndex = items.length;
  const skipped = Symbol('skipped');
  const settled = await Promise.allSettled(
    items.map(
      async (item, index) =>
        await limit(async () => {
          if (index > earliestFailedIndex) return skipped;
          let succeeded = false;
          try {
            const value = await task(item);
            succeeded = true;
            return value;
          } finally {
            if (!succeeded) {
              earliestFailedIndex = Math.min(earliestFailedIndex, index);
            }
          }
        })
    )
  );
  const results: TResult[] = [];
  for (const outcome of settled) {
    if (outcome.status === 'rejected') {
      throw outcome.reason instanceof Error
        ? outcome.reason
        : new MetaError('Concurrent task failed', { cause: outcome.reason });
    }
    if (outcome.value !== skipped) results.push(outcome.value);
  }
  return results;
}
