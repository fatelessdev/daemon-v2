import { MetaError } from '@factory/common/errors';
import { logWarn } from '@factory/logging';

import { ConcurrencyLimiter, PromisePoolOptions, TaskResult } from './types';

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
