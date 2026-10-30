import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { ProcessRowsSchema, type ProcessRow } from './schemas';

import type { SignalFailure } from './types';

/**
 * A zombie has already exited and no signal can change that, so it is never a
 * running member or survivor. `stat` is the `ps` state column. On Linux, a
 * process whose main thread exited while other threads keep running also reads `Z`,
 * flagged `l` (procps: multithreaded); it is still running and still killable.
 * macOS `ps` has no lowercase `l` flag, so there every `Z` state is a zombie.
 */
export function isZombieState(stat: string): boolean {
  return stat.startsWith('Z') && !stat.includes('l');
}

/**
 * Parses `ps -A -o pid=,ppid=,pgid=,stat=` output, keeping only processes
 * that can still run code. Zombies and processes the macOS kernel is
 * already tearing down (`E`) are dropped, so neither keeps a group "alive".
 */
export function parseProcessRows(output: string): ProcessRow[] {
  return ProcessRowsSchema.parse(
    output
      .trim()
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => line.trim().split(/\s+/))
  ).filter(([, , , state]) => !isZombieState(state) && !state.includes('E'));
}

/** Throws when `ps` fails, times out, or prints rows that do not parse. */
export function readProcessRows(): ProcessRow[] {
  return parseProcessRows(
    execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat='], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  );
}

/** True when `ps` confirms the group has no live member left. */
function isGroupConfirmedEmpty(group: number): boolean {
  try {
    return !readProcessRows().some(([, , id]) => id === group);
  } catch (error) {
    // An unreadable process list confirms nothing; the caller reports EPERM.
    logWarn('Could not confirm that a process group is empty', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return false;
  }
}

/**
 * Sends `signal` to every process in `group`. Resolves false when the group
 * is gone, true when it was signalled, and throws when the signal is denied.
 */
export function signalProcessGroup(
  group: number,
  signal: NodeJS.Signals | 0
): boolean {
  try {
    process.kill(-group, signal);
    return true;
  } catch (error) {
    const code = getErrorCode(error);
    // macOS can report EPERM for an exiting, empty group. Only treat it as
    // gone after ps confirms no live member remains; never mask a real denial.
    if (
      code === 'ESRCH' ||
      (code === 'EPERM' && isGroupConfirmedEmpty(group))
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * SIGTERM every target, poll with signal 0 until all are gone or `graceMs`
 * passes, then SIGKILL the survivors. `send` returns false once a target is
 * gone. A target whose signal throws is recorded and skipped, so one failure
 * never leaves the other targets running.
 */
export async function stopWithGrace<T>({
  targets,
  send,
  graceMs,
  pollMs = 50,
}: {
  targets: Iterable<T>;
  send: (target: T, signal: NodeJS.Signals | 0) => boolean | Promise<boolean>;
  graceMs: number;
  pollMs?: number;
}): Promise<SignalFailure<T>[]> {
  const failures: SignalFailure<T>[] = [];
  const deliver = async (
    candidates: readonly T[],
    signal: NodeJS.Signals | 0
  ): Promise<T[]> => {
    const alive: T[] = [];
    for (const target of candidates) {
      try {
        if (await send(target, signal)) alive.push(target);
      } catch (error) {
        logWarn('A process signal failed', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        failures.push({ target, error });
      }
    }
    return alive;
  };
  let alive = await deliver([...targets], 'SIGTERM');
  const deadline = Date.now() + graceMs;
  while (alive.length > 0 && Date.now() < deadline) {
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    alive = await deliver(alive, 0);
  }
  await deliver(alive, 'SIGKILL');
  return failures;
}
