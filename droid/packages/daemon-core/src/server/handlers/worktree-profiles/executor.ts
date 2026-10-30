import { Buffer } from 'node:buffer';
import { spawn, type ChildProcess } from 'node:child_process';

import { logWarn } from '@factory/logging';
import { getProcessEnvironment } from '@factory/runtime/environment';
import { wrapWorkloadCommand } from '@factory/runtime/shell';
import { scrubSecrets } from '@factory/utils/secretScrubber';

import {
  CLEANUP_SCRIPT_TIMEOUT_MS,
  ENV_STRIP_PATTERNS,
  MAX_COMMAND_OUTPUT_BYTES,
  REPO_ROOT_ENV_VAR,
  TOTAL_PROFILE_TIMEOUT_MS,
} from './constants';
import { WorktreeProfileExecutionError } from './errors';

import type {
  ExecuteProfileOptions,
  WorktreeSetupExecutionOutcome,
} from './types';
import type { WorktreeSetupProfileFile } from '@factory/droid-sdk-core/protocol/daemon';

/**
 * How long after the interpreter exits to keep collecting piped output that
 * has not been delivered yet.
 */
const OUTPUT_DRAIN_MS = 500;

/**
 * Build a sanitized environment for script execution. Strips all
 * FACTORY_*, DROID_*, and credential-related variables so that setup
 * scripts cannot access Factory credentials or tokens. The resolved login
 * PATH is injected as PATH and passed through the same strip patterns as
 * every other variable.
 */
function buildSanitizedEnv(
  source: Readonly<Record<string, string | undefined>>,
  loginPath: string | undefined,
  repoRoot: string
): Record<string, string> {
  const merged: Record<string, string | undefined> = {
    ...getProcessEnvironment(),
    ...source,
  };
  if (loginPath !== undefined) {
    merged.PATH = loginPath;
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) continue;
    const shouldStrip = ENV_STRIP_PATTERNS.some((pattern) => pattern.test(key));
    if (!shouldStrip) {
      env[key] = value;
    }
  }
  // Assigned last so the daemon's own environment cannot shadow the repo root
  // the worktree was actually cut from.
  env[REPO_ROOT_ENV_VAR] = repoRoot;
  return env;
}

/**
 * Truncate output to a maximum number of bytes, scrubbing null bytes and
 * non-printable control characters, and masking secret-shaped values (the
 * output ends up in the session transcript, which may be persisted and
 * synced). Secrets are masked before truncation so a token straddling the
 * byte cap cannot survive as a recognizable prefix.
 */
function scrubOutput(output: string): string {
  const cleaned = scrubSecrets(
    Array.from(output)
      .filter((character) => {
        const code = character.charCodeAt(0);
        return (
          code >= 32 ||
          character === '\n' ||
          character === '\r' ||
          character === '\t'
        );
      })
      .join('')
  );
  const buf = Buffer.from(cleaned, 'utf-8');
  if (buf.length <= MAX_COMMAND_OUTPUT_BYTES) return cleaned;
  return `${buf.subarray(0, MAX_COMMAND_OUTPUT_BYTES).toString('utf-8')}…[truncated]`;
}

function appendBoundedOutput(current: string, chunk: Buffer): string {
  if (Buffer.byteLength(current, 'utf-8') >= MAX_COMMAND_OUTPUT_BYTES) {
    return current;
  }
  return scrubOutput(`${current}${chunk.toString('utf-8')}`);
}

/**
 * Kill a process and its entire process tree. Uses process group kill
 * when available (POSIX) to ensure child processes spawned by the script
 * are also terminated.
 */
function killProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    // On POSIX, kill the entire process group if the child was spawned
    // with detached: true (sets pgid to child pid).
    if (child.pid && process.platform !== 'win32') {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch (error) {
        logWarn('[Daemon] Failed to terminate worktree setup process group', {
          cause: error,
        });
      }
    }
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        try {
          if (process.platform !== 'win32') {
            process.kill(-child.pid, 'SIGKILL');
          }
        } catch (error) {
          logWarn('[Daemon] Failed to kill worktree setup process group', {
            cause: error,
          });
        }
        child.kill('SIGKILL');
      }
    }, 3000);
  } catch (error) {
    logWarn('[Daemon] Failed to terminate worktree setup process', {
      cause: error,
    });
  }
}

/**
 * Resolve the interpreter used to run a setup script: a non-login bash shell
 * on macOS/Linux, PowerShell on Windows. Both skip profile/rc files so they
 * cannot re-introduce the credential variables `buildSanitizedEnv` strips; the
 * login PATH is injected explicitly instead. The script is passed as a single
 * argument, never concatenated into a command line, so the interpreter is the
 * only shell involved.
 */
function resolveScriptInterpreter(script: string): {
  program: string;
  args: string[];
} {
  if (process.platform === 'win32') {
    return {
      program: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', script],
    };
  }
  return { program: 'bash', args: ['-c', script] };
}

/**
 * Execute a setup script with a timeout. Resolves with the exit code and
 * the scrubbed combined stdout/stderr output.
 */
function executeScript({
  script,
  timeoutMs,
  cwd,
  repoRoot,
  env = {},
  loginPath,
  signal,
}: ExecuteProfileOptions & {
  script: string;
  timeoutMs: number;
}): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve, reject) => {
    const sanitizedEnv = buildSanitizedEnv(env, loginPath, repoRoot);
    const { program, args } = resolveScriptInterpreter(script);

    const workload = wrapWorkloadCommand(program, args);
    const child = spawn(workload.command, workload.args, {
      cwd,
      env: sanitizedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      // The script body is passed as an argv element to the interpreter, so
      // no additional shell layer is inserted here.
      shell: false,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    let onAbort: () => void;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    onAbort = () => {
      cleanup();
      killProcessTree(child);
      reject(new WorktreeProfileExecutionError('Setup script cancelled'));
    };

    timer = setTimeout(() => {
      cleanup();
      killProcessTree(child);
      reject(
        new WorktreeProfileExecutionError(
          `Setup script timed out after ${timeoutMs}ms`,
          { timeout: timeoutMs }
        )
      );
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort);

    child.stdout?.on('data', (data: Buffer) => {
      stdout = appendBoundedOutput(stdout, data);
    });
    child.stderr?.on('data', (data: Buffer) => {
      stderr = appendBoundedOutput(stderr, data);
    });

    child.on('error', (err) => {
      cleanup();
      killProcessTree(child);
      reject(
        new WorktreeProfileExecutionError('Failed to spawn setup script', {
          cause: err,
        })
      );
    });

    // Resolved on 'exit', not 'close': a background process the script
    // leaves running (the very thing a cleanup script exists to tear down
    // later) inherits the stdio pipes and holds 'close' off until it exits,
    // which would stall session start until the timeout killed the process
    // tree — the started service included. Output already produced gets a
    // short drain window, ended early by 'close' when nothing holds the
    // pipes open.
    child.on('exit', (code) => {
      if (settled) return;
      cleanup();
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        const output = scrubOutput(`${stdout}\n${stderr}`.trim());
        resolve({ exitCode: code ?? -1, output });
      };
      const drainTimer = setTimeout(finish, OUTPUT_DRAIN_MS);
      child.once('close', () => {
        clearTimeout(drainTimer);
        finish();
      });
    });
  });
}

/**
 * Run a profile script in the given working directory. The script runs
 * through the platform interpreter (`bash -c`, or PowerShell on Windows) with
 * a sanitized environment stripped of FACTORY_* and credential variables (with
 * the login PATH and the repo root injected explicitly), a single total
 * timeout owned by `executeScript`, bounded scrubbed error output, and
 * cancellation/process-tree cleanup.
 *
 * The script is user- or agent-authored and reviewed in the setup-profile
 * modal before it is ever stored, so shell interpretation is intentional
 * here: setup steps routinely need pipelines, `&&`, and shell built-ins.
 * Repository files are never executed directly.
 *
 * No telemetry or logging of prompts, script content, profile content, repo
 * content, or output is performed.
 */
async function runProfileScript(
  script: string,
  timeoutMs: number,
  options: ExecuteProfileOptions
): Promise<WorktreeSetupExecutionOutcome> {
  if (options.signal?.aborted) {
    return { success: false, errorMessage: 'Profile execution cancelled' };
  }

  let result;
  try {
    result = await executeScript({ ...options, script, timeoutMs });
  } catch (error) {
    // Setup script details and output must never be logged, so this line
    // deliberately carries no error fields; the message goes to the caller.
    logWarn('[Daemon] Worktree setup script execution threw before completing');
    return {
      success: false,
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  if (result.exitCode !== 0) {
    return {
      success: false,
      exitCode: result.exitCode,
      errorMessage: `Setup script failed with exit code ${result.exitCode}`,
      output: result.output,
    };
  }

  return { success: true, exitCode: result.exitCode, output: result.output };
}

/** Execute a profile's setup script in a freshly created worktree. */
export async function executeProfile(
  profile: WorktreeSetupProfileFile,
  options: ExecuteProfileOptions
): Promise<WorktreeSetupExecutionOutcome> {
  const script = profile.script?.trim();
  if (!script) {
    return { success: true };
  }
  return await runProfileScript(script, TOTAL_PROFILE_TIMEOUT_MS, options);
}

/** Run a profile's cleanup script before removing its worktree. */
export async function executeProfileCleanup(
  profile: WorktreeSetupProfileFile,
  options: ExecuteProfileOptions
): Promise<WorktreeSetupExecutionOutcome> {
  const script = profile.cleanupScript?.trim();
  if (!script) {
    return { success: true };
  }
  return runProfileScript(script, CLEANUP_SCRIPT_TIMEOUT_MS, options);
}
