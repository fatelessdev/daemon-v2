import { spawnSync } from 'child_process';

import type {
  EndChildProcessOptions,
  StartupAttempt,
  StartupExit,
  WindowsJobObjectRetryOptions,
} from './types';
import type { ChildProcess } from 'child_process';

const DEFAULT_BACKOFF_MS: readonly number[] = [50, 150, 400];
const DEFAULT_MAX_RETRIES = 2;

/** How long a POSIX child has to exit after SIGTERM before it gets SIGKILL. */
const FORCED_EXIT_TIMEOUT_MS = 3000;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Whether a child ended as a failed Job Object assignment ends it: at once,
 * without a reason of its own, and with the marker on stderr or, since the
 * failure does not always reach stderr, a nonzero exit with no `error`
 * event. A child that said why it ended, or ended later, refused on its own,
 * and another start cannot change that.
 */
function isWindowsJobObjectExit({
  code,
  error,
  jobObjectMarker,
  reason,
  early,
}: StartupExit): boolean {
  return (
    early &&
    reason === null &&
    (jobObjectMarker || (error === null && code !== 0))
  );
}

/**
 * Runs `attempt` until it starts a child. When retrying is enabled, an attempt
 * whose child ended as a failed Job Object assignment ends it runs again, up
 * to `maxRetries` times; any other ending rejects with that attempt's error.
 * An attempt disposes of a child that ended before it reports the ending, and
 * a throw from `attempt` is never retried.
 */
export async function retryWindowsJobObjectStartup<
  T,
  E extends StartupExit = StartupExit,
>(
  attempt: () => Promise<StartupAttempt<T, E>>,
  {
    enabled = process.platform === 'win32',
    maxRetries = DEFAULT_MAX_RETRIES,
    backoffMs = DEFAULT_BACKOFF_MS,
    sleep = defaultSleep,
    onRetry,
  }: WindowsJobObjectRetryOptions<E> = {}
): Promise<T> {
  for (let retry = 1; ; retry++) {
    const outcome = await attempt();
    if ('started' in outcome) return outcome.started;
    if (
      !enabled ||
      retry > maxRetries ||
      !isWindowsJobObjectExit(outcome.exited)
    ) {
      throw outcome.error;
    }
    onRetry?.(outcome.exited, retry, maxRetries);
    await sleep(backoffMs[retry - 1] ?? backoffMs[backoffMs.length - 1] ?? 400);
  }
}

/** Ends a Windows child with its whole process tree, or the child alone when `taskkill` fails. */
function killWindowsTree(
  child: ChildProcess,
  pid: number,
  onTreeKillFailure: EndChildProcessOptions['onTreeKillFailure']
): void {
  const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  if (!result.error && result.status === 0) return;
  onTreeKillFailure?.({ pid, status: result.status, cause: result.error });
  child.kill('SIGKILL');
}

/**
 * Asks `child` to exit and resolves once it has. A child still running
 * `graceMs` later is ended: on POSIX with SIGTERM, then SIGKILL three seconds
 * after; on Windows at once, with its process tree. Resolves at once for a
 * child that never spawned or has already exited. Its timers hold this
 * process open, so the parent outlives a child it waits for.
 */
export async function endChildProcess(
  child: ChildProcess,
  { askToExit, graceMs, onTreeKillFailure }: EndChildProcessOptions
): Promise<void> {
  const { pid } = child;
  if (
    pid === undefined ||
    child.exitCode !== null ||
    (child.signalCode !== null && child.signalCode !== undefined)
  ) {
    return;
  }
  await new Promise<void>((resolve) => {
    let forcedExit: NodeJS.Timeout | undefined;
    const gracefulExit = setTimeout(() => {
      if (child.exitCode !== null) return;
      if (process.platform === 'win32') {
        killWindowsTree(child, pid, onTreeKillFailure);
        return;
      }
      child.kill('SIGTERM');
      forcedExit = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      }, FORCED_EXIT_TIMEOUT_MS);
    }, graceMs);
    child.once('exit', () => {
      clearTimeout(gracefulExit);
      clearTimeout(forcedExit);
      resolve();
    });
    askToExit();
  });
}
