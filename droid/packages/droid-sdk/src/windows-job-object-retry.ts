import {
  JOB_OBJECT_EXIT_WINDOW_MS,
  retryWindowsJobObjectStartup,
  WINDOWS_JOB_OBJECT_ERROR_MARKER,
} from '@factory/droid-sdk-core/process';
import { logWarn } from '@factory/logging';

import { DroidConnectionEndedError } from './errors';
import { createSpawnError } from './managed-process';

import type { SpawnWithRetryOptions } from './types';
import type { StartupExit } from '@factory/droid-sdk-core/process';
import type { ChildProcess } from 'child_process';

/**
 * What a child did within its early window. It names no reason, so whether
 * it is retried rests on the Job Object marker and its exit alone.
 */
interface EarlyExitObservation extends StartupExit {
  exited: boolean;
  stderr: string;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Watches a freshly-spawned child for `gracePeriodMs`, returning an
 * observation describing whether it stayed alive or exited/errored in the
 * window.
 */
function observeEarlySpawnFailure(
  childProcess: ChildProcess,
  gracePeriodMs: number,
  sleep: (ms: number) => Promise<void>
): Promise<EarlyExitObservation> {
  const observation: EarlyExitObservation = {
    exited: false,
    code: null,
    signal: null,
    error: null,
    stderr: '',
    jobObjectMarker: false,
    reason: null,
    early: true,
  };

  const stderrListener = (data: Buffer | string): void => {
    observation.stderr += data.toString();
  };
  const exitListener = (
    code: number | null,
    signal: NodeJS.Signals | null
  ): void => {
    observation.exited = true;
    observation.code = code;
    observation.signal = signal;
  };
  const errorListener = (err: Error): void => {
    observation.error = err;
  };

  childProcess.stderr?.on('data', stderrListener);
  childProcess.once('exit', exitListener);
  childProcess.once('error', errorListener);

  const cleanup = (): void => {
    childProcess.stderr?.off('data', stderrListener);
    childProcess.off('exit', exitListener);
    childProcess.off('error', errorListener);
  };

  return new Promise((resolve) => {
    const resolveAndCleanup = (): void => {
      cleanup();
      observation.jobObjectMarker = observation.stderr.includes(
        WINDOWS_JOB_OBJECT_ERROR_MARKER
      );
      resolve(observation);
    };
    const onExitResolve = (): void => {
      // Small microtask buffer so any synchronous stderr events emitted
      // just before/with exit are captured before we detach listeners.
      setImmediate(resolveAndCleanup);
    };

    childProcess.once('exit', onExitResolve);
    childProcess.once('error', onExitResolve);
    void sleep(gracePeriodMs).then(() => {
      childProcess.off('exit', onExitResolve);
      childProcess.off('error', onExitResolve);
      resolveAndCleanup();
    });
  });
}

/**
 * Wraps a Node `child_process.spawn` factory with automatic retries on the
 * Windows Job Object spawn failure class. On non-Windows platforms (or when
 * `enabled: false`) this simply invokes `spawnFactory()` once.
 *
 * On Windows, after each spawn we watch for early exits within
 * `gracePeriodMs`; a child that ended there is disposed of and retried as
 * {@link retryWindowsJobObjectStartup} decides. Only a child that survives
 * the window is returned. Observed child failures reject with a
 * DroidConnectionEndedError. A synchronous throw from spawnFactory passes
 * through unchanged and is never retried.
 */
export async function spawnWithWindowsJobObjectRetry(
  spawnFactory: () => ChildProcess,
  options: SpawnWithRetryOptions = {}
): Promise<ChildProcess> {
  const enabled = options.enabled ?? process.platform === 'win32';
  if (!enabled) {
    return spawnFactory();
  }

  const gracePeriodMs = options.gracePeriodMs ?? JOB_OBJECT_EXIT_WINDOW_MS;
  const sleep = options.sleep ?? defaultSleep;
  const logPrefix = options.logPrefix ?? '[spawnWithWindowsJobObjectRetry]';

  return await retryWindowsJobObjectStartup<ChildProcess, EarlyExitObservation>(
    async () => {
      const child = spawnFactory();
      const observation = await observeEarlySpawnFailure(
        child,
        gracePeriodMs,
        sleep
      );

      if (!observation.exited && !observation.error) {
        return { started: child };
      }

      try {
        await options.disposeEarlyExited?.(child);
      } catch (disposeErr) {
        logWarn('spawnWithWindowsJobObjectRetry: dispose error', {
          cause:
            disposeErr instanceof Error
              ? disposeErr
              : new Error(String(disposeErr)),
          name: logPrefix,
        });
      }

      return {
        exited: observation,
        error: observation.error
          ? createSpawnError(observation.error, options)
          : new DroidConnectionEndedError(
              'Droid process exited during startup',
              {
                cwd: options.cwd,
                execPath: options.execPath,
                exitCode: observation.code,
                signal: observation.signal,
                stderrTail: observation.stderr.slice(-256),
              }
            ),
      };
    },
    {
      enabled,
      maxRetries: options.maxRetries,
      backoffMs: options.backoffMs,
      sleep,
      onRetry: (exit, retry, maxRetries) => {
        logWarn('spawnWithWindowsJobObjectRetry: retrying on early failure', {
          name: logPrefix,
          attempt: retry,
          maxAttempts: maxRetries,
          exitCode: exit.code,
          signal: exit.signal,
          stderrTail: exit.stderr.slice(-256),
        });
      },
    }
  );
}
