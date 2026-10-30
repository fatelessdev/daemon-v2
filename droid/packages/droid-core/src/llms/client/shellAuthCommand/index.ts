/**
 * Shared runner for trusted, locally-configured auth shell commands.
 *
 * Used by the Bedrock credential hooks (`awsAuthRefresh` /
 * `awsCredentialExport`) and by the generic custom-model `apiKeyHelper`.
 * These commands come from trusted settings sources (personal or org-managed),
 * not from model output, so they run under `shell: true`. The trust boundary
 * (which settings levels may define them) is enforced upstream at
 * settings-resolution time, not here.
 */
import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from 'node:child_process';
import { win32 as windowsPath } from 'node:path';

import { logWarn, logWarnOnce, MetaError } from '@factory/logging';

import { AuthCommandFailureReason } from '../enums';

export function createAbortError(): DOMException {
  return new DOMException('The operation was aborted', 'AbortError');
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw createAbortError();
  }
}

const AUTH_COMMAND_FAILURE_REASONS: readonly AuthCommandFailureReason[] =
  Object.values(AuthCommandFailureReason);

/** Reads the bounded failure class off an auth-command `MetaError`, if any. */
export function getAuthCommandFailureReason(
  error: unknown
): AuthCommandFailureReason | undefined {
  const reason =
    error instanceof MetaError ? error.metadata?.failureReason : undefined;
  return AUTH_COMMAND_FAILURE_REASONS.find((known) => known === reason);
}

interface ShellExecOptions {
  signal: AbortSignal;
  environment: Record<string, string | undefined>;
  cwd?: string;
  /** Injected as `AWS_PROFILE` for the child process when set. */
  awsProfile?: string;
  timeoutMs?: number;
  /** Internal one-shot helpers must not leave credential-process descendants. */
  cleanupProcessTreeOnExit?: boolean;
}

interface ShellExecResult {
  exitCode: number;
  stdout: string;
}

interface ActiveAuthCommand {
  shutdown: () => Promise<void>;
}

const MAX_CAPTURED_OUTPUT_BYTES = 64 * 1024;
const PROCESS_TERMINATION_GRACE_MS = 2_000;
const PROCESS_EXIT_POLL_MS = 25;
const activeAuthCommands = new Set<ActiveAuthCommand>();
let shutdownStarted = false;

function isTrustedWindowsSystemRoot(
  candidate: string | undefined
): candidate is string {
  if (!candidate) return false;
  const normalizedCandidate = windowsPath.normalize(candidate);
  const driveRoot = windowsPath.parse(normalizedCandidate).root;
  return (
    /^[A-Za-z]:\\$/.test(driveRoot) &&
    normalizedCandidate.toLowerCase() ===
      windowsPath.join(driveRoot, 'Windows').toLowerCase()
  );
}

function getWindowsTaskkillPath(
  environment: Record<string, string | undefined>
): string {
  const systemRoot = Object.entries(environment).find(
    ([name]) => name.toLowerCase() === 'systemroot'
  )?.[1];
  const trustedRoot = isTrustedWindowsSystemRoot(systemRoot)
    ? systemRoot
    : 'C:\\Windows';
  return windowsPath.join(trustedRoot, 'System32', 'taskkill.exe');
}

function signalPosixProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals
): void {
  if (child.pid === undefined) {
    child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
      return;
    }
    logWarn(
      '[LLM] Failed to signal auth command process group; falling back to child process',
      { cause: error }
    );
    child.kill(signal);
  }
}

function terminateWindowsProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
  environment: Record<string, string | undefined>
): Promise<void> {
  if (child.pid === undefined) {
    child.kill(signal);
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const taskkill = spawn(
      getWindowsTaskkillPath(environment),
      ['/PID', String(child.pid), '/T', '/F'],
      { stdio: 'ignore', windowsHide: true }
    );
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    const finish = (succeeded: boolean): void => {
      if (finished) return;
      finished = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (!succeeded) child.kill(signal);
      resolve();
    };
    timeoutHandle = setTimeout(() => {
      taskkill.kill('SIGKILL');
      finish(false);
    }, PROCESS_TERMINATION_GRACE_MS);
    taskkill.once('error', () => finish(false));
    taskkill.once('close', (code) => finish(code === 0));
  });
}

function isPosixProcessTreeRunning(child: ChildProcess): boolean {
  if (child.pid === undefined) return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
      return false;
    }
    logWarnOnce(
      'auth-command-process-group-inspection',
      '[LLM] Failed to inspect auth command process group',
      { cause: error }
    );
    return true;
  }
}

function waitForPosixProcessTreeExit(child: ChildProcess): Promise<boolean> {
  const deadline = Date.now() + PROCESS_TERMINATION_GRACE_MS;
  return new Promise((resolve) => {
    const check = (): void => {
      if (!isPosixProcessTreeRunning(child)) {
        resolve(true);
        return;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        resolve(false);
        return;
      }
      setTimeout(check, Math.min(PROCESS_EXIT_POLL_MS, remainingMs));
    };
    check();
  });
}

function waitForChildExit(child: ChildProcess): Promise<boolean> {
  if (
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined)
  ) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let timeoutHandle: ReturnType<typeof setTimeout>;
    const onClose = (): void => {
      clearTimeout(timeoutHandle);
      resolve(true);
    };
    timeoutHandle = setTimeout(() => {
      child.removeListener('close', onClose);
      resolve(false);
    }, PROCESS_TERMINATION_GRACE_MS);
    child.once('close', onClose);
  });
}

async function terminateProcessTreeWithEscalation(
  child: ChildProcess,
  environment: Record<string, string | undefined>
): Promise<void> {
  if (child.pid === undefined) {
    const childExit = waitForChildExit(child);
    child.kill('SIGTERM');
    if (await childExit) return;
    child.kill('SIGKILL');
    return;
  }
  if (process.platform === 'win32') {
    await terminateWindowsProcessTree(child, 'SIGTERM', environment);
    return;
  }

  signalPosixProcessTree(child, 'SIGTERM');
  if (await waitForPosixProcessTreeExit(child)) return;
  signalPosixProcessTree(child, 'SIGKILL');
}

/**
 * Terminates every auth-command process tree before the host exits.
 *
 * Commands remain registered through POSIX escalation so a concurrent timeout
 * or abort cannot let a stubborn descendant outlive coordinated shutdown.
 */
export async function shutdownActiveAuthCommands(): Promise<void> {
  shutdownStarted = true;
  while (activeAuthCommands.size > 0) {
    await Promise.all(
      [...activeAuthCommands].map(async (command) => {
        await command.shutdown();
      })
    );
  }
}

/**
 * Rejects malformed multiline/control payloads. This is a shape guard for a
 * trusted local/admin settings hook, not a session tool policy: the caller is
 * responsible for ensuring the command originates from a trusted settings
 * source before invoking the runner.
 */
function assertTrustedLocalAuthCommand(command: string, field: string): void {
  if (command.trim().length === 0 || /[\0\r\n]/.test(command)) {
    throw new MetaError('Invalid auth command', {
      failureReason: AuthCommandFailureReason.InvalidCommand,
      value: { field },
    });
  }
}

export async function execShellCommand(
  command: string | readonly [string, ...string[]],
  {
    signal,
    awsProfile,
    environment,
    cwd,
    timeoutMs = 180_000,
    cleanupProcessTreeOnExit = false,
  }: ShellExecOptions
): Promise<ShellExecResult> {
  if (shutdownStarted) {
    throw createAbortError();
  }
  throwIfAborted(signal);
  if (typeof command === 'string') {
    assertTrustedLocalAuthCommand(command, 'auth');
  }

  const childEnv = {
    ...environment,
    ...(awsProfile ? { AWS_PROFILE: awsProfile } : {}),
  } as NodeJS.ProcessEnv;
  return new Promise((resolve, reject) => {
    const spawnOptions: SpawnOptions = {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: childEnv,
      ...(cwd ? { cwd } : {}),
      detached: process.platform !== 'win32',
      windowsHide: true,
    };
    const child =
      typeof command === 'string'
        ? spawn(command, { ...spawnOptions, shell: true })
        : spawn(command[0], command.slice(1), {
            ...spawnOptions,
            shell: false,
          });

    let settled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let terminationPromise: Promise<void> | undefined;
    let stdout = '';
    let stdoutBytes = 0;
    const settle = (
      result: ShellExecResult | undefined,
      error: unknown | undefined
    ): void => {
      if (settled) return;
      settled = true;
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (error) reject(error);
      else resolve(result!);
    };
    let activeCommand: ActiveAuthCommand;
    const beginTermination = (): Promise<void> => {
      terminationPromise ??= terminateProcessTreeWithEscalation(
        child,
        environment
      ).finally(() => {
        activeAuthCommands.delete(activeCommand);
      });
      return terminationPromise;
    };
    activeCommand = {
      shutdown: async () => {
        const termination = beginTermination();
        settle(undefined, createAbortError());
        await termination;
      },
    };
    activeAuthCommands.add(activeCommand);

    if (child.stdout) {
      child.stdout.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const text = chunk.toString();
        stdoutBytes += Buffer.byteLength(text);
        if (stdoutBytes > MAX_CAPTURED_OUTPUT_BYTES) {
          void beginTermination();
          settle(
            undefined,
            new MetaError('Auth command produced too much output', {
              failureReason: AuthCommandFailureReason.TooMuchOutput,
            })
          );
          return;
        }
        stdout += text;
      });
    }

    onAbort = (): void => {
      void beginTermination();
      settle(undefined, createAbortError());
    };

    signal.addEventListener('abort', onAbort, { once: true });

    timeoutHandle = setTimeout(() => {
      void beginTermination();
      settle(
        undefined,
        new MetaError('Auth command timed out', {
          failureReason: AuthCommandFailureReason.TimedOut,
          value: { timeoutMs },
        })
      );
    }, timeoutMs);

    child.on('error', (err) => {
      if (!terminationPromise) {
        activeAuthCommands.delete(activeCommand);
      }
      settle(undefined, err);
    });
    if (cleanupProcessTreeOnExit) {
      child.once('exit', () => {
        void beginTermination();
      });
    }
    child.on('close', async (code) => {
      if (!terminationPromise) {
        activeAuthCommands.delete(activeCommand);
      }
      await terminationPromise;
      settle({ exitCode: code ?? 0, stdout }, undefined);
    });
  });
}
