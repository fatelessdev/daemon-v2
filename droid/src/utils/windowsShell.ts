import { execFile, spawnSync } from 'child_process';
import path from 'path';
import { promisify } from 'util';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { UNKNOWN_START_TOKEN } from '@factory/runtime/host/constants';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { stripWholeProcessSandboxBridgeEnv } from '@/sandbox/env';
import { WindowsFamilySweepOutcome } from '@/utils/enums';
import { WindowsPowerShellNotFoundError } from '@/utils/errors';
import {
  readProcessTable,
  startTokenAtMs,
  terminateWindowsProcess,
} from '@/utils/processTable';
import type { OsProcessRow, WindowsProcessIdentity } from '@/utils/types';

const WINDOWS_TREE_KILL_TIMEOUT_MS = 2_000;
const WINDOWS_POWERSHELL_PROBE_TIMEOUT_MS = 5_000;
const execFileAsync = promisify(execFile);

const WINDOWS_POWERSHELL_CANDIDATES = ['pwsh.exe', 'powershell.exe'] as const;

/**
 * Restore rg after a profile changes Path. `param(` and `using` must stay the
 * first statement, so those commands are left alone; `#requires` is ignored
 * under -Command, so it does not need to lead.
 */
export function withRipgrepPathOnWindowsCommand(
  command: string,
  rgPath: string | undefined
): string {
  if (!rgPath || /(?:^|[\r\n])\s*(?:param\s*\(|using\s)/i.test(command)) {
    return command;
  }
  const directory = path.win32.dirname(rgPath).replaceAll("'", "''");
  return `$env:Path = '${directory};' + $env:Path; ${command}`;
}

type WindowsPowerShellExecutable =
  (typeof WINDOWS_POWERSHELL_CANDIDATES)[number];

let cachedWindowsPowerShellExecutable:
  | WindowsPowerShellExecutable
  | null
  | undefined;
let pendingWindowsPowerShellResolution:
  | Promise<WindowsPowerShellExecutable>
  | undefined;

function getCandidateOrder(): readonly WindowsPowerShellExecutable[] {
  if (!cachedWindowsPowerShellExecutable) {
    return WINDOWS_POWERSHELL_CANDIDATES;
  }

  return [
    cachedWindowsPowerShellExecutable,
    ...WINDOWS_POWERSHELL_CANDIDATES.filter(
      (candidate) => candidate !== cachedWindowsPowerShellExecutable
    ),
  ];
}

function extractErrorText(error: unknown): string {
  if (!error || typeof error !== 'object') {
    return String(error ?? '');
  }

  const nodeError = error as NodeJS.ErrnoException & {
    stderr?: string;
  };

  return [nodeError.message, nodeError.stderr]
    .filter((value): value is string => Boolean(value))
    .join('\n')
    .toLowerCase();
}

function isMissingExecutableError(
  error: unknown,
  executable: WindowsPowerShellExecutable
): boolean {
  const nodeError = error as NodeJS.ErrnoException;

  if (nodeError?.code === 'ENOENT') {
    return true;
  }

  const text = extractErrorText(error);
  if (!text.includes(executable.toLowerCase())) {
    return false;
  }

  return (
    text.includes('not found') ||
    text.includes('is not recognized') ||
    text.includes('enoent')
  );
}

function isTimedOutProcessError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'killed' in error &&
    error.killed === true
  );
}

interface WindowsPowerShellFallbackOptions {
  /** Try the next candidate when one is killed by its timeout. */
  fallBackOnTimeout?: boolean;
}

async function tryWindowsPowerShellCandidates<T>({
  candidates,
  fn,
  options,
  index = 0,
  firstTimeoutError,
}: {
  candidates: readonly WindowsPowerShellExecutable[];
  fn: (shellExecutable: WindowsPowerShellExecutable) => Promise<T>;
  options: WindowsPowerShellFallbackOptions;
  index?: number;
  firstTimeoutError?: unknown;
}): Promise<T> {
  if (index >= candidates.length) {
    // A hung executable is not proof of absence; leave the resolver retryable.
    if (firstTimeoutError !== undefined) {
      throw firstTimeoutError;
    }
    cachedWindowsPowerShellExecutable = null;
    throw new WindowsPowerShellNotFoundError();
  }

  const candidate = candidates[index];

  try {
    const result = await fn(candidate);
    cachedWindowsPowerShellExecutable = candidate;
    return result;
  } catch (error) {
    const timedOut =
      options.fallBackOnTimeout === true && isTimedOutProcessError(error);
    if (!timedOut && !isMissingExecutableError(error, candidate)) {
      throw error;
    }
    return await tryWindowsPowerShellCandidates({
      candidates,
      fn,
      options,
      index: index + 1,
      firstTimeoutError: firstTimeoutError ?? (timedOut ? error : undefined),
    });
  }
}

export async function withWindowsPowerShellFallback<T>(
  fn: (shellExecutable: WindowsPowerShellExecutable) => Promise<T>,
  options: WindowsPowerShellFallbackOptions = {}
): Promise<T> {
  if (cachedWindowsPowerShellExecutable === null) {
    throw new WindowsPowerShellNotFoundError();
  }

  return await tryWindowsPowerShellCandidates({
    candidates: getCandidateOrder(),
    fn,
    options,
  });
}

export function withWindowsPowerShellFallbackSync<T>(
  fn: (shellExecutable: WindowsPowerShellExecutable) => T
): T {
  if (cachedWindowsPowerShellExecutable === null) {
    throw new WindowsPowerShellNotFoundError();
  }

  const candidates = getCandidateOrder();

  for (const candidate of candidates) {
    try {
      const result = fn(candidate);
      cachedWindowsPowerShellExecutable = candidate;
      return result;
    } catch (error) {
      if (!isMissingExecutableError(error, candidate)) {
        throw error;
      }
    }
  }

  cachedWindowsPowerShellExecutable = null;
  throw new WindowsPowerShellNotFoundError();
}

/** Probe without loading profiles or blocking the session's RPC event loop. */
export async function resolveWindowsPowerShellExecutable(): Promise<WindowsPowerShellExecutable> {
  if (cachedWindowsPowerShellExecutable === null) {
    throw new WindowsPowerShellNotFoundError();
  }

  if (cachedWindowsPowerShellExecutable) {
    return cachedWindowsPowerShellExecutable;
  }

  if (pendingWindowsPowerShellResolution) {
    return await pendingWindowsPowerShellResolution;
  }

  pendingWindowsPowerShellResolution = withWindowsPowerShellFallback(
    async (candidate) => {
      await execFileAsync(
        candidate,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'exit 0'],
        {
          timeout: WINDOWS_POWERSHELL_PROBE_TIMEOUT_MS,
          killSignal: 'SIGKILL',
          windowsHide: true,
        }
      );
      return candidate;
    },
    { fallBackOnTimeout: true }
  );

  try {
    return await pendingWindowsPowerShellResolution;
  } finally {
    pendingWindowsPowerShellResolution = undefined;
  }
}

export function resetWindowsPowerShellResolverForTests(): void {
  cachedWindowsPowerShellExecutable = undefined;
  pendingWindowsPowerShellResolution = undefined;
}

/** Upper bound on how long the sweep waits to confirm its targets are gone. */
const WINDOWS_FAMILY_VERIFY_TIMEOUT_MS = 750;
const WINDOWS_FAMILY_VERIFY_POLL_MS = 100;

/**
 * Force-kills one live Windows process tree through the native taskkill path.
 *
 * This intentionally does not search for already-reparented orphans; callers
 * that need that stronger guarantee must fall back to
 * `sweepWindowsProcessFamily`.
 */
export function forceKillWindowsProcessTree(pid: number): boolean {
  if (process.platform !== 'win32') return false;

  const result = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
    env: stripWholeProcessSandboxBridgeEnv(process.env),
    stdio: 'ignore',
    windowsHide: true,
    timeout: WINDOWS_TREE_KILL_TIMEOUT_MS,
  });
  if (result.error !== undefined || result.status !== 0) {
    return false;
  }
  return true;
}

/** A known start token strictly before another; unknown tokens order with nothing. */
function startsBefore(left: string, right: string): boolean {
  return (
    left !== UNKNOWN_START_TOKEN &&
    right !== UNKNOWN_START_TOKEN &&
    left < right
  );
}

/** A known start token at or after another; unknown tokens order with nothing. */
function startsAtOrAfter(left: string, right: string): boolean {
  return (
    left !== UNKNOWN_START_TOKEN &&
    right !== UNKNOWN_START_TOKEN &&
    left >= right
  );
}

/**
 * The snapshot rows a sweep of `rootPid` targets.
 *
 * A live root's family follows parent links, which the table already cuts
 * where a later holder of a PID would claim an earlier holder's children. An
 * exited root's children still name it as creator, and only those created
 * after the root started, before its exit, and before any replacement holder
 * of its PID can have descended from it; without both bounds none is
 * adopted. A snapshot with no row at `rootPid` still means the root is not
 * running, whatever the caller claimed, and only the exited rule's caller
 * bounds select; a present row under a caller that did not observe an exit
 * is the root itself, terminated or live, so the live rule adopts its
 * children, unless it was created after the caller already knew the root's
 * PID. A kill-set PID with no row is never a target: there is nothing to pin
 * its identity to. The sweep never targets its own process, which could not
 * report the outcome.
 */
function selectWindowsFamily(
  rows: readonly OsProcessRow[],
  rootPid: number,
  identity: WindowsProcessIdentity
): OsProcessRow[] {
  const killIds = new Set<number>();
  const addTree = (parent: OsProcessRow): void => {
    if (killIds.has(parent.pid) || parent.pid === process.pid) return;
    killIds.add(parent.pid);
    for (const child of rows) {
      if (child.parentPid === parent.pid && child.pid !== parent.pid) {
        addTree(child);
      }
    }
  };
  const root = rows.find((row) => row.pid === rootPid);
  const replaced =
    root !== undefined &&
    identity.rootKnownAtMs !== undefined &&
    startsAtOrAfter(
      root.startToken,
      startTokenAtMs(identity.rootKnownAtMs + 1)
    );
  if (!identity.rootExited && root !== undefined && !replaced) {
    addTree(root);
  } else if (
    identity.startedAtMs !== undefined &&
    identity.rootExitedAtMs !== undefined
  ) {
    // Reached with no row at `rootPid`, or with a row there that is a later
    // holder of the PID (`rootExited` set, or created after `rootKnownAtMs`).
    const startedAt = startTokenAtMs(identity.startedAtMs);
    const exitedAt = startTokenAtMs(identity.rootExitedAtMs);
    for (const child of rows) {
      if (
        child.creatorPid === rootPid &&
        child.pid !== rootPid &&
        startsAtOrAfter(child.startToken, startedAt) &&
        startsBefore(child.startToken, exitedAt) &&
        (root === undefined || startsBefore(child.startToken, root.startToken))
      ) {
        addTree(child);
      }
    }
  }
  return rows.filter((row) => killIds.has(row.pid));
}

async function readNonEmptyProcessTable(): Promise<OsProcessRow[]> {
  // A machine always has processes: an empty read is a failed read, and
  // treating it as "nothing to kill" would report success.
  const rows = await readProcessTable({ memory: false });
  if (rows.length === 0) {
    throw new MetaError('Windows process table read back empty', {
      reason: 'empty_table',
    });
  }
  return rows;
}

const rowIdentity = (row: OsProcessRow): string =>
  `${row.pid}:${row.startToken}`;

/**
 * Force-kill a process and everything descended from it on Windows.
 *
 * `taskkill /T` walks the parent chain as it exists at kill time, so it misses
 * a grandchild whose intermediate parent already exited or was reparented -
 * which is the common shape for anything launched through a subagent or a
 * shell wrapper. The sweep instead reads the process table in-process,
 * selects the family from parent links and creation order (with `rootExited`,
 * the children still naming the exited PID as their creator are adopted; see
 * `WindowsProcessIdentity`), and terminates each target through a handle
 * whose creation time still matches the snapshot, so a reused PID is never
 * touched. Nothing is ever matched by command line: an identical command line
 * is no evidence of ownership, so a descendant whose intermediate parent was
 * never recorded by the caller is out of reach here (callers reap recorded
 * descendants through `ProcessTracker`).
 *
 * Resolves `Verified` when every target is gone from a re-read of the table
 * (a sweep that targeted nothing included), `Survivors` when a target is
 * still listed after the bounded wait, and `InspectionFailed` when the table
 * could not be read, which is logged here. Survivors are reported by the
 * caller that owns the cleanup.
 */
export async function sweepWindowsProcessFamily(
  pid: number,
  identity: WindowsProcessIdentity = {}
): Promise<WindowsFamilySweepOutcome> {
  if (process.platform !== 'win32') {
    return WindowsFamilySweepOutcome.InspectionFailed;
  }

  try {
    const targets = selectWindowsFamily(
      await readNonEmptyProcessTable(),
      pid,
      identity
    );
    if (targets.length === 0) return WindowsFamilySweepOutcome.Verified;
    await Promise.all(targets.map((row) => terminateWindowsProcess(row)));
    const deadline = Date.now() + WINDOWS_FAMILY_VERIFY_TIMEOUT_MS;
    for (;;) {
      const live = new Set((await readNonEmptyProcessTable()).map(rowIdentity));
      if (!targets.some((row) => live.has(rowIdentity(row)))) {
        return WindowsFamilySweepOutcome.Verified;
      }
      if (Date.now() >= deadline) return WindowsFamilySweepOutcome.Survivors;
      await new Promise((resolve) => {
        setTimeout(resolve, WINDOWS_FAMILY_VERIFY_POLL_MS);
      });
    }
  } catch (error) {
    // Set only by this sweep and its reader, so its fields stay bounded.
    const metadata = error instanceof MetaError ? error.metadata : undefined;
    // The message is dropped so the record carries only bounded categories.
    logWarn('[windowsShell] Windows force-kill fallback threw', {
      pid,
      terminalId: identity.terminalId,
      toolId: identity.toolId,
      sessionId: identity.sessionId,
      reason: identity.reason,
      errnoCode: getErrorCode(error),
      errorName: error instanceof Error ? error.name : 'unknown',
      failureReason:
        typeof metadata?.reason === 'string' ? metadata.reason : undefined,
      statusCode:
        typeof metadata?.statusCode === 'string'
          ? metadata.statusCode
          : undefined,
    });
    return WindowsFamilySweepOutcome.InspectionFailed;
  }
}

/**
 * Quote one argument the way the MSVC runtime (and Node's own Windows spawn)
 * parses it back.
 */
export function quoteWindowsArg(arg: string): string {
  if (arg === '') return '""';
  if (!/[\s"]/.test(arg)) return arg;
  let quoted = '"';
  let backslashes = 0;
  for (const char of arg) {
    if (char === '\\') {
      backslashes++;
      continue;
    }
    quoted +=
      char === '"'
        ? `${'\\'.repeat(backslashes * 2 + 1)}"`
        : `${'\\'.repeat(backslashes)}${char}`;
    backslashes = 0;
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
}

export function quoteWindowsCommandLine(argv: readonly string[]): string {
  return argv.map(quoteWindowsArg).join(' ');
}
