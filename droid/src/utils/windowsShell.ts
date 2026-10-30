import { execFile, spawnSync, type ExecFileOptions } from 'child_process';
import path from 'path';
import { promisify } from 'util';

import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { stripWholeProcessSandboxBridgeEnv } from '@/sandbox/env';
import { WindowsFamilySweepOutcome } from '@/utils/enums';
import { WindowsPowerShellNotFoundError } from '@/utils/errors';
import type { WindowsProcessIdentity } from '@/utils/types';

const WINDOWS_FORCE_KILL_TIMEOUT_MS = 5_000;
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

/**
 * Runs `file` to completion and resolves with its exit code, or null when a
 * signal or the timeout ended it. Rejects only when it could not be spawned.
 */
function runPowerShellForExitCode(
  file: string,
  args: string[],
  options: ExecFileOptions
): Promise<number | null> {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error) => {
      if (!error) resolve(0);
      else if (typeof error.code === 'number') resolve(error.code);
      else if (error.code === undefined || error.code === null) resolve(null);
      else reject(error);
    });
  });
}

/** Upper bound on how long the sweep waits to confirm its targets are gone. */
const WINDOWS_FAMILY_VERIFY_TIMEOUT_MS = 750;

/**
 * Force-kills one live Windows process tree through the native taskkill path.
 *
 * This intentionally does not search for already-reparented orphans; callers
 * that need that stronger guarantee must fall back to
 * `forceKillWindowsProcessFamily`.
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

/**
 * Force-kill a process and everything descended from it on Windows.
 *
 * `taskkill /T` walks the parent chain as it exists at kill time, so it misses
 * a grandchild whose intermediate parent already exited or was reparented -
 * which is the common shape for anything launched through a subagent or a
 * shell wrapper. With `rootExited`, the children still naming the exited PID
 * as their parent are adopted instead (see `WindowsProcessIdentity`). Nothing
 * is ever matched by command line: an identical command line is no evidence
 * of ownership, so a descendant whose intermediate parent was never recorded
 * by the caller is out of reach here (callers reap recorded descendants
 * through `ProcessTracker`).
 *
 * The script exits 0 when every targeted process is verified gone (a sweep
 * that targeted nothing included), 3 when a target is still alive after the
 * bounded wait, and 4 when the process table read back empty (a failed
 * query). Any other exit, a PowerShell failure, or a timeout is reported as a
 * failed inspection.
 *
 * PowerShell startup plus the CIM query take hundreds of milliseconds, so the
 * sweep never blocks the event loop: a blocked loop stalls the TUI and holds
 * a scheduled exit past its deadline.
 */
export async function sweepWindowsProcessFamily(
  pid: number,
  identity: WindowsProcessIdentity = {}
): Promise<WindowsFamilySweepOutcome> {
  if (process.platform !== 'win32') {
    return WindowsFamilySweepOutcome.InspectionFailed;
  }

  let status: number | null;
  try {
    status = await withWindowsPowerShellFallback((powershellExecutable) =>
      runPowerShellForExitCode(
        powershellExecutable,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          [
            "$ErrorActionPreference = 'SilentlyContinue'",
            '$targetPid = [int]$env:FACTORY_BACKGROUND_PID',
            "$rootExited = $env:FACTORY_BACKGROUND_ROOT_EXITED -eq '1'",
            // Without a proven exit time no child of an exited root is
            // adopted: nothing then excludes a short-lived later holder's.
            '$exitedAt = if ([string]::IsNullOrWhiteSpace($env:FACTORY_BACKGROUND_EXITED_AT)) { [datetime]::MinValue } else { [datetime]::Parse($env:FACTORY_BACKGROUND_EXITED_AT, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime() }',
            '$startedAt = if ([string]::IsNullOrWhiteSpace($env:FACTORY_BACKGROUND_STARTED_AT)) { [datetime]::MaxValue } else { [datetime]::Parse($env:FACTORY_BACKGROUND_STARTED_AT, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime() }',
            '$processes = @(Get-CimInstance Win32_Process)',
            // A machine always has processes, so an empty read is a failed
            // query; treating it as "nothing to kill" would report success.
            'if ($processes.Count -eq 0) { exit 4 }',
            '$killIds = New-Object "System.Collections.Generic.HashSet[int]"',
            // $pid is a read-only automatic variable in PowerShell; using it as a
            // parameter name throws (silenced by SilentlyContinue) and the tree walk
            // never runs, so the fallback would kill nothing yet still report success.
            // Windows never reparents, so a live process can be named as parent
            // by children of an earlier holder of its PID; a real child is
            // never older than its parent.
            'function Add-Tree([int]$procId) {',
            '  if ($killIds.Add($procId)) {',
            '    $parent = $script:processes | Where-Object { [int]$_.ProcessId -eq $procId } | Select-Object -First 1',
            '    $script:processes | Where-Object { $_.ParentProcessId -eq $procId -and ($null -eq $parent -or $null -eq $parent.CreationDate -or ($null -ne $_.CreationDate -and $_.CreationDate -ge $parent.CreationDate)) } | ForEach-Object { Add-Tree ([int]$_.ProcessId) }',
            '  }',
            '}',
            // Windows never reparents, so the exited root's children still name
            // it as parent. A later holder of the PID can have children of its
            // own; only those created after the root started, before its exit
            // time, and before any replacement can have descended from it.
            'if ($rootExited) {',
            '  $replacement = $processes | Where-Object { [int]$_.ProcessId -eq $targetPid } | Select-Object -First 1',
            '  $processes | Where-Object { [int]$_.ParentProcessId -eq $targetPid -and [int]$_.ProcessId -ne $targetPid -and $null -ne $_.CreationDate -and $_.CreationDate.ToUniversalTime() -ge $startedAt -and $_.CreationDate.ToUniversalTime() -lt $exitedAt -and ($null -eq $replacement -or ($null -ne $replacement.CreationDate -and $_.CreationDate -lt $replacement.CreationDate)) } | ForEach-Object { Add-Tree ([int]$_.ProcessId) }',
            '} else { Add-Tree $targetPid }',
            '$targets = @($processes | Where-Object { $killIds.Contains([int]$_.ProcessId) })',
            '$killIds | ForEach-Object { Stop-Process -Id $_ -Force }',
            // Stop-Process errors are silenced above, so a requested kill is
            // only reported as done once each target's identity is gone.
            '$survivors = @()',
            'if ($targets.Count -gt 0) {',
            `  $deadline = [DateTime]::UtcNow.AddMilliseconds(${WINDOWS_FAMILY_VERIFY_TIMEOUT_MS})`,
            '  do {',
            '    $liveById = @{}',
            '    @(Get-CimInstance Win32_Process) | ForEach-Object { $liveById[[int]$_.ProcessId] = $_ }',
            '    if ($liveById.Count -eq 0) { exit 4 }',
            '    $survivors = @($targets | Where-Object { $live = $liveById[[int]$_.ProcessId]; $null -ne $live -and $live.CreationDate -eq $_.CreationDate })',
            '    if ($survivors.Count -eq 0) { break }',
            '    Start-Sleep -Milliseconds 100',
            '  } while ([DateTime]::UtcNow -lt $deadline)',
            '}',
            'if ($survivors.Count -gt 0) { exit 3 }',
            'exit 0',
          ].join('; '),
        ],
        {
          env: stripWholeProcessSandboxBridgeEnv({
            ...process.env,
            FACTORY_BACKGROUND_PID: String(pid),
            FACTORY_BACKGROUND_ROOT_EXITED: identity.rootExited ? '1' : '',
            FACTORY_BACKGROUND_EXITED_AT:
              identity.rootExitedAtMs === undefined
                ? ''
                : new Date(identity.rootExitedAtMs).toISOString(),
            FACTORY_BACKGROUND_STARTED_AT:
              identity.startedAtMs === undefined
                ? ''
                : new Date(identity.startedAtMs).toISOString(),
          }),
          windowsHide: true,
          timeout: WINDOWS_FORCE_KILL_TIMEOUT_MS,
        }
      )
    );
  } catch (error) {
    // The thrown value carries unbounded PowerShell stderr, so only a bounded
    // category of the failure is logged.
    logWarn('[windowsShell] Windows force-kill fallback threw', {
      pid,
      terminalId: identity.terminalId,
      toolId: identity.toolId,
      sessionId: identity.sessionId,
      reason: identity.reason,
      errnoCode: getErrorCode(error),
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return WindowsFamilySweepOutcome.InspectionFailed;
  }

  if (status === 0) {
    return WindowsFamilySweepOutcome.Verified;
  }
  logWarn('[windowsShell] Windows force-kill fallback exited unsuccessfully', {
    pid,
    terminalId: identity.terminalId,
    toolId: identity.toolId,
    sessionId: identity.sessionId,
    reason: identity.reason,
    exitCode: status ?? undefined,
  });
  return status === 3
    ? WindowsFamilySweepOutcome.Survivors
    : WindowsFamilySweepOutcome.InspectionFailed;
}

/**
 * `sweepWindowsProcessFamily` reduced to success: true only when every
 * targeted process is verified gone.
 */
export async function forceKillWindowsProcessFamily(
  pid: number,
  identity: WindowsProcessIdentity = {}
): Promise<boolean> {
  return (
    (await sweepWindowsProcessFamily(pid, identity)) ===
    WindowsFamilySweepOutcome.Verified
  );
}
