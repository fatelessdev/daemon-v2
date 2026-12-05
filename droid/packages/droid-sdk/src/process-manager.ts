import { spawn, type SpawnOptions, type StdioOptions } from 'child_process';

import { resolveEnv } from '@factory/environment';
import { logInfo, logWarn } from '@factory/logging';
import { resolveDroidCommand } from '@factory/runtime/cli';
import { getProcessEnvironment } from '@factory/runtime/environment';
import { resolveExecutable } from '@factory/runtime/shell';
import { expandTilde } from '@factory/runtime/shell/path-expansion';

import { DroidProcessMode } from './enums';
import { DroidConnectionEndedError } from './errors';
import { sanitizeFactorySpawnEnv } from './factory-deps';
import { ManagedProcessImpl } from './managed-process';
import { spawnWithWindowsJobObjectRetry } from './windows-job-object-retry';

import type {
  DroidProcessConfig,
  ManagedProcess,
  SpawnWithRetryOptions,
} from './types';

const NATIVE_PROCESS_LIFECYCLE_MESSAGE = '[droid process] native lifecycle';
const MAX_SPAWN_ERROR_CODE_LENGTH = 64;

type NativeProcessLifecycleRecord =
  | {
      state: 'spawned';
      pid: number;
      createdAt: number;
      eventDate: string;
    }
  | {
      state: 'exited';
      pid: number;
      createdAt: number;
      eventDate: string;
      durationMs: number;
      exitCode: number | null;
      signal: NodeJS.Signals | null;
    }
  | {
      state: 'spawn_error';
      pid: null;
      createdAt: number;
      eventDate: string;
      durationMs: number;
      errnoCode?: string;
    };

function getSpawnErrorCode(error: unknown): string | undefined {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('code' in error) ||
    (typeof error.code !== 'string' && typeof error.code !== 'number')
  ) {
    return undefined;
  }

  return String(error.code).slice(0, MAX_SPAWN_ERROR_CODE_LENGTH);
}

function buildArgs(config: DroidProcessConfig): string[] {
  const args: string[] = [];

  if (config.mode === DroidProcessMode.Acp) {
    // ACP child mode: droid exec --output-format acp
    args.push('exec', '--output-format', 'acp');
  } else {
    // stream-jsonrpc mode (SDK compatibility)
    args.push(
      'exec',
      '--input-format',
      'stream-jsonrpc',
      '--output-format',
      'stream-jsonrpc'
    );
  }

  if (config.extraArgs) {
    args.push(...config.extraArgs);
  }

  return args;
}

function ensureIpcStdio(stdio: StdioOptions | undefined): StdioOptions {
  if (Array.isArray(stdio)) {
    return stdio.includes('ipc') ? stdio : [...stdio, 'ipc'];
  }
  const standardChannel = stdio ?? 'pipe';
  return [standardChannel, standardChannel, standardChannel, 'ipc'];
}

/**
 * DroidProcessManager handles spawning and managing droid child processes.
 * This is a generalized process manager that can spawn processes in different modes:
 * - 'acp': For ACP child mode (`droid exec --output-format acp`)
 * - 'stream-jsonrpc': For SDK mode (`droid exec --input-format stream-jsonrpc`)
 */
export class DroidProcessManager {
  /**
   * Spawn a new droid process with the given configuration.
   *
   * Returns a synchronous ManagedProcess as soon as the OS reports the child
   * as spawned. This does not retry Windows Job Object spawn failures — use
   * {@link DroidProcessManager#spawnWithWindowsRetry} for that.
   */
  spawn(config: DroidProcessConfig): ManagedProcessImpl {
    const { logPrefix, execPath, droidPath, expandedCwd, childProcess } =
      this.spawnChildProcess(config);
    return new ManagedProcessImpl(childProcess, logPrefix, {
      cwd: expandedCwd,
      execPath,
      droidPath,
    });
  }

  /**
   * Spawn a droid process with automatic retry for the Windows Job Object
   * spawn error class (FAC-19070). On non-Windows platforms this behaves
   * identically to {@link DroidProcessManager#spawn} but returns a promise.
   *
   * When a Windows child process exits within the startup grace period and
   * the exit looks like the `AssignProcessToJobObject` failure pattern, the
   * dead child is disposed and a fresh spawn is attempted, up to the
   * configured retry cap.
   */
  async spawnWithWindowsRetry(
    config: DroidProcessConfig,
    retryOptions: SpawnWithRetryOptions = {}
  ): Promise<ManagedProcess> {
    // Fast path: the Job Object spawn race only exists on Windows. Skip the
    // retry wrapper (and its grace-period observer) entirely on other
    // platforms so mac/linux callers pay zero latency cost.
    if (process.platform !== 'win32') {
      return this.spawn(config);
    }

    const planned = this.prepareSpawn(config);
    const childProcess = await spawnWithWindowsJobObjectRetry(
      () => this.invokeNodeSpawn(planned),
      {
        ...retryOptions,
        cwd: planned.expandedCwd,
        execPath: planned.execPath,
        logPrefix: '[DroidProcessManager]',
        disposeEarlyExited: (child) => {
          // Ensure streams are flushed/closed so we don't leak file handles
          // onto the next attempt. kill() is a best-effort no-op if the
          // child already exited.
          try {
            child.stdin?.end();
          } catch (stdinErr) {
            logWarn('DroidProcessManager: stdin.end() threw during dispose', {
              cause:
                stdinErr instanceof Error
                  ? stdinErr
                  : new Error(String(stdinErr)),
            });
          }
          try {
            child.kill();
          } catch (killErr) {
            logWarn('DroidProcessManager: kill() threw during dispose', {
              cause:
                killErr instanceof Error ? killErr : new Error(String(killErr)),
            });
          }
        },
      }
    );

    if (!childProcess.stdout || !childProcess.stdin) {
      childProcess.kill();
      throw new DroidConnectionEndedError('Failed to get process stdio');
    }

    return new ManagedProcessImpl(childProcess, planned.logPrefix, {
      cwd: planned.expandedCwd,
      execPath: planned.execPath,
      droidPath: planned.droidPath,
    });
  }

  private prepareSpawn(config: DroidProcessConfig): {
    logPrefix: string;
    execPath: string;
    droidPath: string;
    expandedCwd: string | undefined;
    args: string[];
    env: NodeJS.ProcessEnv;
    enableIpc: boolean;
    stdio: SpawnOptions['stdio'];
  } {
    const command = resolveDroidCommand(config.isDevelopment ?? false);
    const execPath = config.execPath || command.execPath;
    const prefixArgs = config.execPath ? [] : command.prefixArgs;

    const args = [...prefixArgs, ...buildArgs(config)];
    const expandedCwd = config.cwd ? expandTilde(config.cwd) : undefined;

    const logPrefix =
      config.mode === DroidProcessMode.Acp ? '[droid acp]' : '[droid exec]';

    logInfo('[droid process] Spawning', {
      state: logPrefix,
      path: execPath,
      args,
      cwd: expandedCwd,
      version: resolveEnv({ name: 'CLI_VERSION' }) || 'unknown',
    });

    const env = {
      ...sanitizeFactorySpawnEnv({
        ...getProcessEnvironment(),
        ...config.env,
      }),
      ...config.trustedEnv,
    };
    return {
      logPrefix,
      execPath,
      // The file that decides the worker's protocol: the entry point of a
      // launch from source, else the executable, searched for with the cwd
      // and env this spawn uses. Windows resolves a command its own way, so
      // there the command is reported as given.
      droidPath:
        prefixArgs[0] ??
        (process.platform === 'win32'
          ? execPath
          : (resolveExecutable(execPath, { cwd: expandedCwd, env }) ??
            execPath)),
      expandedCwd,
      args,
      env,
      enableIpc: config.enableIpc ?? false,
      stdio: config.stdio,
    };
  }

  private invokeNodeSpawn(planned: {
    execPath: string;
    args: string[];
    expandedCwd: string | undefined;
    env: NodeJS.ProcessEnv;
    enableIpc: boolean;
    stdio: SpawnOptions['stdio'];
  }): ReturnType<typeof spawn> {
    const stdio = planned.enableIpc
      ? ensureIpcStdio(planned.stdio)
      : (planned.stdio ?? ['pipe', 'pipe', 'pipe']);
    const options: SpawnOptions = {
      cwd: planned.expandedCwd,
      env: planned.env,
      stdio,
    };

    if (planned.enableIpc) {
      options.serialization = 'json';
    }

    const spawnedAt = Date.now();
    let childProcess: ReturnType<typeof spawn>;
    try {
      childProcess = spawn(planned.execPath, planned.args, options);
    } catch (error) {
      const failedAt = Date.now();
      this.logNativeProcessLifecycle({
        state: 'spawn_error',
        pid: null,
        createdAt: spawnedAt,
        eventDate: new Date(failedAt).toISOString(),
        durationMs: failedAt - spawnedAt,
        errnoCode: getSpawnErrorCode(error),
      });
      throw error;
    }

    const pid = childProcess.pid;
    if (pid === undefined) {
      childProcess.once('error', (error) => {
        const failedAt = Date.now();
        this.logNativeProcessLifecycle({
          state: 'spawn_error',
          pid: null,
          createdAt: spawnedAt,
          eventDate: new Date(failedAt).toISOString(),
          durationMs: failedAt - spawnedAt,
          errnoCode: getSpawnErrorCode(error),
        });
      });
    } else {
      childProcess.once('exit', (exitCode, signal) => {
        const exitedAt = Date.now();
        this.logNativeProcessLifecycle({
          state: 'exited',
          pid,
          createdAt: spawnedAt,
          eventDate: new Date(exitedAt).toISOString(),
          durationMs: exitedAt - spawnedAt,
          exitCode,
          signal,
        });
      });

      this.logNativeProcessLifecycle({
        state: 'spawned',
        pid,
        createdAt: spawnedAt,
        eventDate: new Date(spawnedAt).toISOString(),
      });
    }

    return childProcess;
  }

  /**
   * Emits the content-free native process record consumed by lifecycle
   * measurement harnesses. `createdAt` is the wall-clock lower bound captured
   * immediately before spawn; `eventDate` is the wall-clock observation time.
   */
  private logNativeProcessLifecycle(
    record: NativeProcessLifecycleRecord
  ): void {
    logInfo(NATIVE_PROCESS_LIFECYCLE_MESSAGE, record);
  }

  private spawnChildProcess(config: DroidProcessConfig): {
    logPrefix: string;
    execPath: string;
    droidPath: string;
    expandedCwd: string | undefined;
    childProcess: ReturnType<typeof spawn>;
  } {
    const planned = this.prepareSpawn(config);
    const childProcess = this.invokeNodeSpawn(planned);
    if (!childProcess.stdout || !childProcess.stdin) {
      childProcess.kill();
      throw new DroidConnectionEndedError('Failed to get process stdio');
    }
    return {
      logPrefix: planned.logPrefix,
      execPath: planned.execPath,
      droidPath: planned.droidPath,
      expandedCwd: planned.expandedCwd,
      childProcess,
    };
  }
}
