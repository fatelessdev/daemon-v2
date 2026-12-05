/**
 * Shell Environment Loader
 *
 * Inspired by the shell-env package (https://github.com/sindresorhus/shell-env)
 * but with proper Windows support and simplified for our specific needs.
 *
 * This module provides a way to load fresh environment variables from the user's shell,
 * which is particularly useful in GUI applications like Electron apps that don't
 * inherit environment variables from shell configuration files.
 */

import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { z } from 'zod';

import { resolveShell } from '@factory/environment';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { EXTRA_CA_ENV_VARS } from '../../cli/src/constants';
import {
  SHELL_ENV_MAX_OUTPUT_BYTES,
  SHELL_ENV_OUTPUT_DRAIN_MS,
  SHELL_ENV_TIMEOUT_MS,
} from './constants';

/**
 * Runs a disposable shell and resolves with its stdout. The shell runs
 * user-controlled code (startup scripts, hook output) that may block or leave
 * descendants holding pipes open. Bound execution to `timeoutMs`, output to
 * `maxOutputBytes`, and the post-exit output drain, and end the probe the
 * same way when `abortSignal` aborts: the caller no longer wants the
 * result, so the shell and its process group are killed now, not at the
 * deadline, and not left behind if the caller exits first. A probe that
 * finishes leaves what the shell started running, as a login shell's
 * background jobs expect, unless `killDescendants` kills its process group
 * however it settles. Rejects when the shell fails, is cut short, or exits
 * unsuccessfully.
 */
export function runShellProbe(
  command: string,
  args: string[],
  {
    env,
    cwd,
    timeoutMs = SHELL_ENV_TIMEOUT_MS,
    maxOutputBytes = SHELL_ENV_MAX_OUTPUT_BYTES,
    abortSignal,
    killDescendants = false,
  }: {
    env: NodeJS.ProcessEnv;
    cwd?: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
    abortSignal?: AbortSignal;
    killDescendants?: boolean;
  }
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(
        new MetaError('Shell environment probe aborted', { stage: 'spawn' })
      );
      return;
    }
    const startedAt = Date.now();
    const shell = spawn(command, args, {
      env,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let length = 0;
    let settled = false;
    let exited = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    // Detaches this probe's abort listener once it has settled either way.
    const listening = new AbortController();

    const terminate = (): void => {
      if (shell.pid === undefined) return;
      try {
        // The disposable Unix probe owns a separate process group. Kill its
        // foreground children too, rather than leaving a blocked command behind.
        if (process.platform !== 'win32') {
          process.kill(-shell.pid, 'SIGKILL');
          return;
        }
      } catch (error) {
        if (
          error instanceof Error &&
          'code' in error &&
          error.code === 'ESRCH'
        ) {
          return;
        }
        logWarn('Failed to terminate shell environment probe', {
          errorName: error instanceof Error ? error.name : 'unknown',
        });
      }
      // PowerShell uses -NoProfile and only in-process environment APIs.
      // Also try the direct child if Unix process-group termination failed.
      if (!exited) {
        try {
          shell.kill('SIGKILL');
        } catch (error) {
          logWarn('Failed to terminate shell environment process', {
            errorName: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
    };

    const finish = (error?: MetaError, terminateProcess = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(drainTimer);
      listening.abort();
      if (terminateProcess || killDescendants) terminate();
      shell.stdout.destroy();
      shell.stderr.destroy();
      if (error) {
        chunks.length = 0;
        reject(error);
      } else {
        resolve(Buffer.concat(chunks, length));
        chunks.length = 0;
      }
    };

    const fail = (reason: string, error?: Error): void => {
      finish(
        new MetaError('Shell environment probe failed', {
          reason,
          stage: exited ? 'output_drain' : 'shell_execution',
          durationMs: Date.now() - startedAt,
          length,
          // Spawn/stream errors can contain commands; never log their payloads.
          ...(error ? { errorName: error.name } : {}),
        }),
        true
      );
    };

    const onData = (data: Buffer): void => {
      if (settled) return;
      length += data.length;
      if (length > maxOutputBytes) {
        fail('output_limit');
        return;
      }
      chunks.push(data);
    };

    const onComplete = (
      code: number | null,
      signal: NodeJS.Signals | null
    ): void => {
      if (settled) return;
      if (code !== 0 || signal) {
        finish(
          new MetaError('Shell environment probe exited unsuccessfully', {
            exitCode: code,
            signal,
            durationMs: Date.now() - startedAt,
            length,
          })
        );
      } else {
        finish();
      }
    };

    timeout = setTimeout(() => fail('timeout'), timeoutMs);
    abortSignal?.addEventListener('abort', () => fail('aborted'), {
      signal: listening.signal,
    });
    shell.stdout.on('data', onData);
    shell.stdout.on('error', (error) => fail('stdout_error', error));
    shell.stderr.on('error', (error) => fail('stderr_error', error));
    // Discard stderr without buffering it or allowing pipe backpressure.
    shell.stderr.resume();
    shell.on('error', (error) => fail('spawn_error', error));
    shell.once('exit', (code, signal) => {
      exited = true;
      if (settled) return;
      drainTimer = setTimeout(
        () => onComplete(code, signal),
        SHELL_ENV_OUTPUT_DRAIN_MS
      );
    });
    shell.once('close', onComplete);
  });
}

/**
 * Parse environment output from Unix shell
 */
function coerceNodeEnv(
  value?: string
): NodeJS.ProcessEnv['NODE_ENV'] | undefined {
  if (value === 'development' || value === 'production' || value === 'test') {
    return value;
  }

  return undefined;
}

/**
 * Variables the probe shell sets about itself and its terminal. Children that
 * inherit them see stale values: a non-interactive `bash -c` keeps
 * COLUMNS=80 from the probe and truncates `ps` output to 80 columns.
 */
const SHELL_SESSION_STATE_KEYS = [
  'COLUMNS',
  'LINES',
  'SHLVL',
  '_',
  'PWD',
  'OLDPWD',
] as const;

// This function merges the user's shell environment with process.env.
// We intentionally do NOT inject a default NODE_ENV. This env represents the
// user's actual shell state and is forwarded to spawned terminals; injecting
// NODE_ENV=production would cause tools like npm to skip devDependencies.
function toProcessEnv(
  env: Record<string, string | undefined>
): NodeJS.ProcessEnv {
  const baseEnv = process.env;
  const shellEnv = { ...env };
  for (const key of SHELL_SESSION_STATE_KEYS) delete shellEnv[key];
  const resolvedNodeEnv =
    coerceNodeEnv(env.NODE_ENV) ?? coerceNodeEnv(baseEnv.NODE_ENV);

  const result: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...shellEnv,
    ...(resolvedNodeEnv !== undefined
      ? { NODE_ENV: resolvedNodeEnv }
      : undefined),
  };

  for (const key of Object.keys(result)) {
    if (key.startsWith('BASH_FUNC_')) delete result[key];
  }

  return result;
}

function parseEnvEntries(
  section: string,
  delimiter: string
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of section.split(delimiter)) {
    const firstEquals = entry.indexOf('=');
    if (firstEquals > 0) {
      const key = entry.slice(0, firstEquals);
      const value = entry.slice(firstEquals + 1);
      env[key] = value;
    }
  }

  return env;
}

function parseEnvOutput(
  output: string,
  frameMarker: string
): NodeJS.ProcessEnv {
  const frame = `\0${frameMarker}\0`;
  const frameStart = output.indexOf(frame);
  const frameEnd = output.indexOf(frame, frameStart + frame.length);
  if (frameStart === -1 || frameEnd === -1) {
    throw new MetaError(
      'Failed to parse environment output: missing NUL-delimited frame'
    );
  }

  const envSection = output.slice(frameStart + frame.length, frameEnd);

  return toProcessEnv(parseEnvEntries(envSection, '\0'));
}

function parseLineEnvOutput(
  output: string,
  frameMarker: string
): NodeJS.ProcessEnv {
  const frameStart = output.indexOf(frameMarker);
  const frameEnd = output.indexOf(frameMarker, frameStart + frameMarker.length);
  if (frameStart === -1 || frameEnd === -1) {
    throw new MetaError(
      'Failed to parse environment output: missing shell frame'
    );
  }

  const envSection = output.slice(frameStart + frameMarker.length, frameEnd);

  return toProcessEnv(parseEnvEntries(envSection, '\n'));
}

/** `ConvertTo-Json` output of the environment hashtable: names to values. */
const PowerShellEnvironmentSchema = z.record(z.string(), z.string().nullable());

/**
 * Load environment variables on Windows using PowerShell
 *
 * Properly combines machine + user PATH variables to ensure system-installed
 * tools like Git are available, even when installed at machine level.
 */
export async function loadWindowsEnvironment(
  signal?: AbortSignal
): Promise<NodeJS.ProcessEnv> {
  // PowerShell command to get properly combined environment variables
  // This ensures we get both machine and user PATH entries
  const powershellCmd = `
    # Windows PowerShell 5.1 writes to a redirected pipe using the console
    # OEM/ANSI codepage, which mangles non-ASCII characters (e.g. Polish
    # diacritics in USERPROFILE) once decoded as UTF-8 on the Node side.
    # Force UTF-8 output so values round-trip losslessly (APP-996).
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8

    # Get environment variables from all sources
    $envVars = [Environment]::GetEnvironmentVariables()

    # Properly combine machine + user PATH variables
    $machinePath = [Environment]::GetEnvironmentVariable('PATH', 'Machine')
    $userPath = [Environment]::GetEnvironmentVariable('PATH', 'User')
    $processPath = [Environment]::GetEnvironmentVariable('PATH', 'Process')

    # Combine paths, ensuring we don't have empty segments
    $combinedPath = @()
    if ($machinePath) { $combinedPath += $machinePath }
    if ($userPath) { $combinedPath += $userPath }
    if ($processPath) { $combinedPath += $processPath }

    # Set the combined PATH in our result
    $envVars['PATH'] = $combinedPath -join ';'

    # A custom CA variable saved with setx or System Properties after this
    # app's parent process started is missing from the inherited environment,
    # so read it from the saved User, then Machine, scope. Any process entry
    # wins, even an empty one, and an empty User value hides the Machine one;
    # psbase.Keys is the real key collection, which a variable named Keys would
    # otherwise shadow. A saved %NAME% reference resolves against the saved
    # scopes before this process, which lacks a variable saved after launch.
    function Read-SavedValue($hive, [string]$subKey, [string]$name) {
      $key = $hive.OpenSubKey($subKey)
      if ($null -eq $key) { return $null }
      try {
        $raw = $key.GetValue($name, $null, 'DoNotExpandEnvironmentNames')
        if ($null -eq $raw) { return $null }
        if ($key.GetValueKind($name) -ne 'ExpandString') { return [string]$raw }
        return [regex]::Replace([string]$raw, '%([^%]+)%', {
          param($match)
          foreach ($scope in @('User', 'Machine', 'Process')) {
            $resolved = [Environment]::GetEnvironmentVariable($match.Groups[1].Value, $scope)
            if ($resolved) { return $resolved }
          }
          return $match.Value
        })
      } finally {
        $key.Close()
      }
    }

    foreach ($name in @(${EXTRA_CA_ENV_VARS.map((name) => `'${name}'`).join(', ')})) {
      if ($envVars.psbase.Keys -contains $name) { continue }
      $saved = Read-SavedValue ([Microsoft.Win32.Registry]::CurrentUser) 'Environment' $name
      if ($null -eq $saved) {
        $saved = Read-SavedValue ([Microsoft.Win32.Registry]::LocalMachine) 'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment' $name
      }
      if ($null -ne $saved) { $envVars[$name] = $saved }
    }
    # Convert to JSON and output
    $envVars | ConvertTo-Json
  `;

  const output = await runShellProbe(
    'powershell.exe',
    ['-NoProfile', '-Command', powershellCmd],
    { env: process.env, abortSignal: signal }
  );

  const parsed = PowerShellEnvironmentSchema.safeParse(
    JSON.parse(output.toString('utf-8'))
  );
  if (!parsed.success) {
    throw new MetaError('PowerShell environment output has an invalid shape');
  }
  const freshEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value !== null) freshEnv[key] = value;
  }

  return toProcessEnv(freshEnv);
}

/**
 * Load environment variables on Unix/Mac using shell
 */
async function loadUnixEnvironment(
  customShellPath?: string,
  signal?: AbortSignal
): Promise<NodeJS.ProcessEnv> {
  // Match the daemon's shell resolution so a parent-loaded environment reads
  // the same startup files the daemon would have probed.
  const shellPath = customShellPath || resolveShell();
  const frameMarker = `_FACTORY_SHELL_ENV_${randomUUID()}_`;
  const shellDollar = '$';
  const isFish = path.basename(shellPath) === 'fish';
  // The serializer's files hold the full `export -p` dump, credentials
  // included. A timeout or output-limit SIGKILL skips the shell's EXIT trap,
  // so this process owns the (0700) directory and removes it either way.
  // Created synchronously so the probe still spawns within this call.
  const scratchDir = isFish
    ? undefined
    : fs.mkdtempSync(path.join(os.tmpdir(), 'factory-shell-env-'));
  const quotedScratchDir =
    scratchDir === undefined ? '' : `'${scratchDir.replaceAll("'", "'\\''")}'`;

  const args = isFish
    ? ['-ilc', `echo -n '${frameMarker}'; env; echo -n '${frameMarker}'`]
    : [
        '-ilc',
        [
          `printf '\\000%s\\000' '${frameMarker}' || exit`,
          `exports_file=${quotedScratchDir}/exports`,
          `names_file=${quotedScratchDir}/names`,
          'trap \'rm -f "$exports_file" "$names_file"\' 0',
          'export -p > "$exports_file" || exit',
          "LC_ALL=C sed -n -e 's/^declare -x \\([A-Za-z_][A-Za-z0-9_]*\\)\\(=.*\\)\\{0,1\\}$/\\1/p' -e 's/^export -[^ ]* \\([A-Za-z_][A-Za-z0-9_]*\\).*$/\\1/p' -e 's/^export \\([A-Za-z_][A-Za-z0-9_]*\\)\\(=.*\\)\\{0,1\\}$/\\1/p' \"$exports_file\" > \"$names_file\" || exit",
          'seen_names=',
          'while IFS= read -r name; do',
          '  case "$seen_names" in *"|$name|"*) continue ;; esac',
          '  command printenv "$name" >/dev/null 2>&1 || continue',
          '  seen_names="$seen_names|$name|"',
          `  eval "value=\\${shellDollar}{$name-}" || exit`,
          `  printf '%s=%s\\000' "$name" "$value" || exit`,
          'done < "$names_file" || exit',
          `printf '\\000%s\\000' '${frameMarker}'`,
        ].join('\n'),
      ];

  // Environment variables to disable shell features that might block
  const shellEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DISABLE_AUTO_UPDATE: 'true', // Disables Oh My Zsh auto-update prompt that can block the process
  };
  for (const key of Object.keys(shellEnv)) {
    if (key.startsWith('BASH_FUNC_')) delete shellEnv[key];
  }

  let output: string;
  try {
    // Decode only once, preserving UTF-8 sequences split across pipe chunks.
    output = (
      await runShellProbe(shellPath, args, {
        env: shellEnv,
        abortSignal: signal,
      })
    ).toString('utf-8');
  } finally {
    if (scratchDir !== undefined) {
      try {
        await fs.promises.rm(scratchDir, { recursive: true, force: true });
      } catch (error) {
        logWarn('Failed to remove shell environment scratch directory', {
          errorName: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
  }
  return isFish
    ? parseLineEnvOutput(output, frameMarker)
    : parseEnvOutput(output, frameMarker);
}

/**
 * Windows identity/path variables that the Electron main process already
 * resolves correctly via the Unicode APIs. Shell-derived values for these
 * keys have historically been mojibake-corrupted for usernames outside the
 * active ANSI codepage (CLI-799 / APP-996), so a shell-env merge must never
 * overwrite them. The shell-env load exists to pick up PATH/SHELL and other
 * shell configuration, not identity paths.
 */
const WINDOWS_PROTECTED_ENV_KEYS = [
  'USERPROFILE',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'USERNAME',
  'ONEDRIVE',
] as const;

/**
 * Merge a shell-derived environment over a base environment (typically
 * `process.env`), preserving the base values of Windows identity/path keys.
 */
export function mergeShellEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  shellEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...baseEnv, ...shellEnv };
  if (platform === 'win32') {
    for (const key of WINDOWS_PROTECTED_ENV_KEYS) {
      if (baseEnv[key] !== undefined) {
        merged[key] = baseEnv[key];
      }
    }
  }
  return merged;
}

/**
 * Loads environment variables from the user's shell.
 *
 * @param shellPath Optional custom shell path for Unix systems
 * @param options.signal Ends the probe early, killing the shell's process
 *   group, when the caller no longer wants its result
 * @returns Environment variables, or process.env on failure, on abort, or
 *   when the probe exceeds `SHELL_ENV_TIMEOUT_MS`
 */
export async function loadShellEnvironment(
  shellPath?: string,
  { signal }: { signal?: AbortSignal } = {}
): Promise<NodeJS.ProcessEnv> {
  try {
    // Platform-specific implementation
    let env: NodeJS.ProcessEnv;

    if (process.platform === 'win32') {
      env = await loadWindowsEnvironment(signal);
    } else {
      env = await loadUnixEnvironment(shellPath, signal);
    }

    return env;
  } catch (err) {
    logWarn('Failed to load shell environment, falling back to process.env', {
      // JSON parse errors can include environment values. Only our own
      // sanitized errors are safe to include in diagnostics.
      ...(err instanceof MetaError
        ? { cause: err }
        : { errorName: err instanceof Error ? err.name : 'unknown' }),
    });
    return process.env;
  }
}
