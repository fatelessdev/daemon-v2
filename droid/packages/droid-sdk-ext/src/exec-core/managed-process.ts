import { ChildProcess, spawnSync } from 'child_process';
import fs from 'fs';

import {
  escapeJsonLineSeparators,
  LfLineDecoder,
} from '@factory/droid-sdk-core/protocol/shared';

import { logWarn } from './deps.js';
import { TransportDirection } from './enums.js';
import { ConnectionError, ProcessExitError } from './errors.js';
import { isErrnoException } from './runtime-utils.js';
import { logTransportMessage } from './transport-logger.js';

import type { ExecCoreDeps, Logger, ManagedProcess } from './types.js';

// Maximum length for non-JSON output in log messages (truncated if longer)
const MAX_NON_JSON_LOG_LENGTH = 200;

/**
 * Upper bound on how long exit classification waits for the child's stdio to
 * drain after `exit`. The child's final protocol messages (e.g. a delegated
 * worker's turn-completed notification written just before self-exit) arrive
 * via `close`; the timer guards against a grandchild inheriting the stdout
 * pipe and holding `close` open indefinitely.
 */
const EXIT_STDIO_DRAIN_TIMEOUT_MS = 2000;
// Preserve the existing five-second close budget while giving the child time
// to process stdin EOF and run its own descendant cleanup before escalation.
const GRACEFUL_EXIT_TIMEOUT_MS = 2000;
const FORCED_EXIT_TIMEOUT_MS = 3000;

function describeSpawnError(
  error: Error,
  context?: { cwd?: string; execPath?: string }
): string {
  if (!isErrnoException(error)) {
    return `Failed to start Droid: ${error.message}`;
  }
  if (error.code === 'ENOENT') {
    if (context?.cwd && !fs.existsSync(context.cwd)) {
      return `Failed to start Droid: working directory does not exist (${context.cwd})`;
    }
    return `Failed to start Droid: executable not found${context?.execPath ? ` (${context.execPath})` : ''}`;
  }
  if (error.code === 'EACCES') {
    return `Failed to start Droid: permission denied${context?.execPath ? ` (${context.execPath})` : ''}`;
  }
  return `Failed to start Droid: ${error.code}`;
}

function describeExitError(
  code: number | null,
  signal: NodeJS.Signals | null
): string {
  if (signal) {
    return `Droid process was killed (${signal})`;
  }
  if (code !== null) {
    return `Droid process exited unexpectedly (exit code ${code})`;
  }
  return 'Droid process exited unexpectedly';
}

/**
 * Internal implementation of ManagedProcess
 */
export class ManagedProcessImpl implements ManagedProcess {
  private _childProcess: ChildProcess | null;

  private messageHandler: ((message: string) => void) | null = null;

  private errorHandler: ((error: Error) => void) | null = null;

  private readonly stdoutDecoder = new LfLineDecoder();

  private readonly stdoutDataHandler = (chunk: string | Buffer): void => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    for (const line of this.stdoutDecoder.push(text)) {
      this.handleStdoutLine(line);
    }
  };

  private isClosing = false;

  /** Latch so exit teardown/classification runs exactly once per process. */
  private exitFinalized = false;

  private exitDrainTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Sticky error from a process error or unexpected exit event. Once set,
   * all subsequent `send()` calls throw this error immediately instead of
   * hanging on a dead transport.
   */
  private processError: Error | null = null;

  private queuedSendPromise: Promise<void> = Promise.resolve();

  private readonly logger: Logger;

  constructor(
    childProcess: ChildProcess,
    private readonly logPrefix: string,
    private readonly spawnContext:
      | { cwd?: string; execPath?: string }
      | undefined,
    deps: ExecCoreDeps,
    private readonly transportLoggerDeps: ExecCoreDeps = deps
  ) {
    this._childProcess = childProcess;
    this.logger = deps.logger;
    this.setupHandlers();
  }

  get childProcess(): ChildProcess {
    if (!this._childProcess) {
      throw new ConnectionError('Process not connected');
    }
    return this._childProcess;
  }

  private setupHandlers(): void {
    if (!this.childProcess.stdout) {
      throw new ConnectionError('Failed to get process stdout');
    }

    this.childProcess.stdout.setEncoding('utf8');
    this.childProcess.stdout.on('data', this.stdoutDataHandler);

    this.childProcess.on('error', (error) => {
      if (this.processError || this.isClosing || this.exitFinalized) {
        return;
      }
      this.processError = new ConnectionError(
        describeSpawnError(error, this.spawnContext),
        {
          error,
          cwd: this.spawnContext?.cwd,
          execPath: this.spawnContext?.execPath,
        }
      );
      this.errorHandler?.(this.processError);
    });

    // Writable streams emit 'error' even when write's callback handles the
    // failure. Keep this listener through close so late child-pipe errors
    // cannot escape as uncaught exceptions in the host.
    this.childProcess.stdin?.on('error', (error: Error) => {
      if (this.processError || this.isClosing || this.exitFinalized) {
        return;
      }
      this.processError = new ConnectionError('Process stdin failed', {
        error,
      });
      this.errorHandler?.(this.processError);
    });

    this.childProcess.on('exit', (code, signal) => {
      // Do not tear down or classify here: stdout may still hold the child's
      // final protocol messages (a delegated worker writes its turn-completed
      // notification right before self-exiting, AC-597). `close` fires once
      // the stdio streams have drained; the timer bounds the wait in case a
      // grandchild inherited the pipe and keeps it open.
      this.exitDrainTimer = setTimeout(() => {
        this.finalizeExit(code, signal);
      }, EXIT_STDIO_DRAIN_TIMEOUT_MS);
      this.exitDrainTimer.unref?.();
    });

    this.childProcess.on('close', (code, signal) => {
      for (const line of this.stdoutDecoder.finish()) {
        this.handleStdoutLine(line);
      }
      this.finalizeExit(code, signal);
    });

    if (this.childProcess.stderr) {
      this.childProcess.stderr.on('data', (data) => {
        this.logger.warn('[droid process] stderr', {
          state: this.logPrefix,
          output: data.toString(),
        });
      });
    }
  }

  private handleStdoutLine(line: string): void {
    const trimmedLine = line.trim();
    if (!this.messageHandler || !trimmedLine) {
      return;
    }
    if (trimmedLine.startsWith('{') || trimmedLine.startsWith('[')) {
      logTransportMessage(
        TransportDirection.In,
        trimmedLine,
        this._childProcess?.pid,
        this.transportLoggerDeps
      );
      this.messageHandler(trimmedLine);
      return;
    }
    const truncated =
      trimmedLine.length > MAX_NON_JSON_LOG_LENGTH
        ? trimmedLine.substring(0, MAX_NON_JSON_LOG_LENGTH)
        : trimmedLine;
    this.logger.warn('[droid process] non-JSON output', {
      state: this.logPrefix,
      output: truncated,
    });
  }

  private finalizeExit(
    code: number | null,
    signal: NodeJS.Signals | null
  ): void {
    if (this.exitFinalized) {
      return;
    }
    this.exitFinalized = true;

    if (this.exitDrainTimer) {
      clearTimeout(this.exitDrainTimer);
      this.exitDrainTimer = null;
    }

    // Clean up dead process reference so transport can be reconnected
    this._childProcess?.stdout?.off('data', this.stdoutDataHandler);
    this._childProcess = null;

    this.stdoutDecoder.reset();

    // A stream/process error may already have reported the failure. Still
    // finish teardown above, but keep the first error and notify only once.
    if (!this.isClosing && !this.processError) {
      this.processError = new ProcessExitError(
        describeExitError(code, signal),
        {
          exitCode: code ?? undefined,
          signal: signal ?? undefined,
        }
      );
      if (this.errorHandler) {
        this.errorHandler(this.processError);
      }
    }
  }

  async send(message: string): Promise<void> {
    if (this.processError) {
      throw this.processError;
    }
    if (!this._childProcess || !this._childProcess.stdin) {
      throw new ConnectionError('Process not connected');
    }

    const previousSends = this.queuedSendPromise;

    this.queuedSendPromise = (async () => {
      await previousSends.catch(() => {});

      if (
        !this._childProcess ||
        !this._childProcess.stdin ||
        this._childProcess.killed ||
        this.isClosing
      ) {
        throw new ConnectionError('Process disconnected before write');
      }

      await new Promise<void>((resolve, reject) => {
        try {
          if (!this._childProcess || !this._childProcess.stdin) {
            reject(new ConnectionError('Process stdin unavailable'));
            return;
          }

          const stdin = this._childProcess.stdin;
          if ('writable' in stdin && !stdin.writable) {
            reject(new ConnectionError('Process stdin is not writable'));
            return;
          }

          const childPid = this._childProcess?.pid;
          stdin.write(`${escapeJsonLineSeparators(message)}\n`, (error) => {
            if (error) {
              // Record the failed attempt so transport-log readers can see
              // messages that were enqueued but never made it to the child.
              logTransportMessage(
                TransportDirection.OutFailed,
                message,
                childPid,
                this.transportLoggerDeps
              );
              const errorMessage = error.message || String(error);
              if (
                errorMessage.includes('EPIPE') ||
                errorMessage.includes('ECONNRESET')
              ) {
                reject(
                  new ConnectionError('Process stdin closed during write', {
                    error,
                  })
                );
              } else {
                reject(
                  new ConnectionError('Failed to write to process stdin', {
                    error,
                  })
                );
              }
            } else {
              logTransportMessage(
                TransportDirection.Out,
                message,
                childPid,
                this.transportLoggerDeps
              );
              resolve();
            }
          });
        } catch (error) {
          logWarn(
            this.logger,
            '[ManagedProcess] Error writing to process stdin',
            {
              cause: error,
            }
          );
          reject(
            new ConnectionError('Error writing to process stdin', {
              error: error instanceof Error ? error : new Error(String(error)),
            })
          );
        }
      });
    })();

    return this.queuedSendPromise;
  }

  onMessage(handler: (message: string) => void): void {
    this.messageHandler = handler;
  }

  onError(handler: (error: Error) => void): void {
    this.errorHandler = handler;
  }

  async close(): Promise<void> {
    this.isClosing = true;

    if (this._childProcess) {
      const processToClose = this._childProcess;

      // If the process never spawned (pid is undefined on spawn failure) or
      // already exited, skip waiting for exit event — it will never fire.
      if (
        processToClose.pid === undefined ||
        processToClose.exitCode !== null ||
        (processToClose.signalCode !== null &&
          processToClose.signalCode !== undefined)
      ) {
        this._childProcess = null;
      } else {
        await new Promise<void>((resolve) => {
          let forcedExitTimeout: NodeJS.Timeout | undefined;
          const gracefulExitTimeout = setTimeout(() => {
            if (processToClose.exitCode === null) {
              if (process.platform === 'win32') {
                this.killProcessTree(processToClose, 'SIGKILL');
              } else {
                this.killProcessTree(processToClose, 'SIGTERM');
                forcedExitTimeout = setTimeout(() => {
                  if (processToClose.exitCode === null) {
                    this.killProcessTree(processToClose, 'SIGKILL');
                  }
                }, FORCED_EXIT_TIMEOUT_MS);
              }
            }
          }, GRACEFUL_EXIT_TIMEOUT_MS);

          processToClose.once('exit', () => {
            clearTimeout(gracefulExitTimeout);
            if (forcedExitTimeout) clearTimeout(forcedExitTimeout);
            resolve();
          });

          if (processToClose.stdin) {
            processToClose.stdin.end();
          }
        });
      }
      processToClose.stdout?.off('data', this.stdoutDataHandler);
    }

    this.stdoutDecoder.reset();

    // Latch exit handling before resetting isClosing so a still-pending drain
    // timer or late `close` event cannot classify this intentional shutdown
    // as an unexpected exit.
    this.exitFinalized = true;
    if (this.exitDrainTimer) {
      clearTimeout(this.exitDrainTimer);
      this.exitDrainTimer = null;
    }

    // Explicitly nullify and reset isClosing flag to allow potential reconnection
    this._childProcess = null;
    this.isClosing = false;
  }

  private killProcessTree(
    childProcess: ChildProcess,
    signal: NodeJS.Signals
  ): void {
    if (process.platform !== 'win32' || childProcess.pid === undefined) {
      childProcess.kill(signal);
      return;
    }

    const result = spawnSync(
      'taskkill',
      ['/PID', String(childProcess.pid), '/T', '/F'],
      {
        stdio: 'ignore',
        windowsHide: true,
      }
    );
    if (!result.error && result.status === 0) {
      return;
    }

    logWarn(
      this.logger,
      '[ManagedProcess] Failed to kill Windows process tree',
      {
        pid: childProcess.pid,
        signal,
        status: result.status,
        cause: result.error,
      }
    );
    childProcess.kill(signal);
  }

  get isConnected(): boolean {
    return (
      this._childProcess !== null &&
      !this._childProcess.killed &&
      this._childProcess.stdin !== null &&
      !this._childProcess.stdin.destroyed &&
      ('writable' in this._childProcess.stdin
        ? this._childProcess.stdin.writable
        : true)
    );
  }
}
