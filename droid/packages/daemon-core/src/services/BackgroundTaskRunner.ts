import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import type { DaemonBackgroundTask } from '../server/types';

const SHUTDOWN_TIMEOUT_MS = 5_000;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

interface TaskState {
  task: DaemonBackgroundTask;
  timer?: ReturnType<typeof setTimeout>;
  deadline?: ReturnType<typeof setTimeout>;
  controller?: AbortController;
  completion?: Promise<void>;
}

/** Runs independent, cooperative tasks without blocking daemon startup or heartbeats. */
export class BackgroundTaskRunner {
  private readonly tasks: TaskState[];

  private running = false;

  private stopping: Promise<void> | undefined;

  constructor(tasks: readonly DaemonBackgroundTask[]) {
    const names = new Set<string>();
    for (const task of tasks) {
      if (!task.name.trim() || names.has(task.name)) {
        throw new MetaError(
          'Background task names must be unique and nonempty'
        );
      }
      names.add(task.name);
      for (const [name, value, minimum] of [
        ['intervalMs', task.intervalMs, 1],
        ['timeoutMs', task.timeoutMs, 1],
        ['initialDelayMs', task.initialDelayMs ?? task.intervalMs, 0],
      ] as const) {
        if (
          !Number.isInteger(value) ||
          value < minimum ||
          value > MAX_TIMER_DELAY_MS
        ) {
          throw new MetaError('Invalid background task timer', { name, value });
        }
      }
    }
    // Copy explicitly: spreading a class instance would drop a prototype run().
    this.tasks = tasks.map((task) => ({
      task: {
        name: task.name,
        intervalMs: task.intervalMs,
        timeoutMs: task.timeoutMs,
        initialDelayMs: task.initialDelayMs,
        run: (context) => task.run(context),
      },
    }));
  }

  start(): void {
    if (this.running) return;
    if (this.stopping) {
      throw new MetaError(
        'Background tasks from the previous run have not stopped'
      );
    }
    this.running = true;
    for (const state of this.tasks) {
      if (state.completion) {
        // Its settling run reschedules it, so one stuck task cannot fail a daemon restart.
        logWarn(
          '[Daemon] Deferring background task until its previous run stops',
          {
            name: state.task.name,
          }
        );
        continue;
      }
      this.schedule(state, state.task.initialDelayMs ?? state.task.intervalMs);
    }
  }

  /** Cancels all tasks together and waits for a bounded cooperative shutdown. */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.running = false;
    const completions: Promise<void>[] = [];
    for (const state of this.tasks) {
      clearTimeout(state.timer);
      clearTimeout(state.deadline);
      state.timer = undefined;
      state.deadline = undefined;
      if (state.completion) completions.push(state.completion);
      state.controller?.abort();
    }
    if (completions.length === 0) return Promise.resolve();
    this.stopping = this.drain(completions).finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  private schedule(state: TaskState, delayMs: number): void {
    state.timer = setTimeout(() => {
      state.timer = undefined;
      if (!this.running) return;
      const controller = new AbortController();
      state.controller = controller;
      state.deadline = setTimeout(() => {
        logWarn('[Daemon] Background task exceeded its deadline', {
          name: state.task.name,
          durationMs: state.task.timeoutMs,
        });
        controller.abort();
      }, state.task.timeoutMs);
      state.deadline.unref();

      // Assign the in-flight promise before invoking code that can throw synchronously.
      state.completion = Promise.resolve().then(async () => {
        try {
          if (!controller.signal.aborted) {
            await state.task.run({ signal: controller.signal });
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            // Task errors can contain credentials or filesystem paths.
            logWarn('[Daemon] Background task failed', {
              name: state.task.name,
              errorName: error instanceof Error ? error.name : typeof error,
            });
          }
        } finally {
          clearTimeout(state.deadline);
          state.deadline = undefined;
          state.controller = undefined;
          state.completion = undefined;
          // An aborted task retains its slot until the underlying work settles.
          if (this.running) this.schedule(state, state.task.intervalMs);
        }
      });
    }, delayMs);
    state.timer.unref();
  }

  private async drain(completions: Promise<void>[]): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(completions),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS);
        }),
      ]);
      for (const state of this.tasks) {
        if (state.controller) {
          logWarn('[Daemon] Background task did not stop before shutdown', {
            name: state.task.name,
          });
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
