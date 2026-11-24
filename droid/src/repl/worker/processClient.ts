import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';

import shellQuote from 'shell-quote';

import { ScriptFailureCategory } from '@factory/common/session';
import {
  REPL_MAX_OUTSTANDING_TOOL_CALLS,
  REPL_MAX_OUTSTANDING_TOOL_INPUT_BYTES,
} from '@factory/droid-core/tools/definitions/cli/script';
import { TOOL_LLM_ID_TASK } from '@factory/droid-sdk-core/protocol/tools';
import { logWarn, Metrics } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  getStartupTraceRecorder,
  SpanName,
  StartupOperationJoin,
  StartupPhase,
} from '@factory/logging/tracing/startup';
import { wrapWorkloadCommand } from '@factory/runtime/shell';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import { REPL_WORKER_MAX_PROTOCOL_LINE_BYTES } from '@/repl/protocol/constants';
import { replWorkerOutboundFrameSchema } from '@/repl/protocol/schema';
import type {
  ReplInnerToolCall,
  ReplInnerToolResult,
  ReplOutputContent,
  ReplSerializedError,
  ReplWorkerClient,
  ReplWorkerEvaluation,
  ReplWorkerEvaluationRequest,
  ReplWorkerExitDiagnostic,
  ReplWorkerInboundFrame,
  ReplWorkerOutboundFrame,
} from '@/repl/protocol/types';
import { ScriptRunError } from '@/repl/worker/errors';
import { ensureScriptRuntimeBinary } from '@/repl/worker/nativeBinary';
import { ScriptTranspiler, scriptStatementAt } from '@/repl/worker/transpiler';
import { getAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';
import {
  airgapWorkerDescriptor,
  isHackbotAirgapSession,
} from '@/sandbox/hackbotAirgap';
import { ProcessCleanupTrigger, ProcessSource } from '@/services/enums';
import { processTracker } from '@/services/ProcessTracker';
import { getSandboxService } from '@/services/SandboxService';
import { quoteCommand } from '@/utils/command-utils';
import { ExitStage } from '@/utils/enums';
import { PoolRequestLimiter } from '@/utils/requestLimiter';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

import type { ErrorMetadata } from '@factory/common/errors';
import type { ChildProcess } from 'node:child_process';

const WORKER_START_TIMEOUT_MS = 10_000;
const WORKER_EVALUATION_START_TIMEOUT_MS = 10_000;
const WORKER_EXIT_GRACE_MS = 500;
const PROCESS_STDERR_TAIL_MAX_BYTES = 16 * 1024;
const WORKER_WARMUP_EVALUATION_TIMEOUT_MS = 5_000;
let workerWarmup: Promise<void> | undefined;
let workerAvailable = true;

/**
 * The host form of a worker tool call. The guest's Task wrapper reports
 * whether the program awaited the call as `input.await`, an observation of
 * the program rather than a Task input.
 */
function innerToolCall({
  type: _type,
  ...call
}: Extract<ReplWorkerOutboundFrame, { type: 'tool_call' }>): ReplInnerToolCall {
  if (call.toolName !== TOOL_LLM_ID_TASK) return call;
  const { await: awaited, ...input } = call.input;
  return awaited === false
    ? { ...call, input, detached: true }
    : { ...call, input };
}

/** A startup failure disables new Script runs for this process, not saved settings. */
export function isReplWorkerAvailable(): boolean {
  return workerAvailable;
}

/**
 * Parent-side cap on concurrently dispatched inner tool calls per evaluation.
 * Additional calls wait in FIFO order.
 */
const MAX_CONCURRENT_INNER_TOOL_CALLS = 8;

const SAFE_ENV_KEYS = new Set([
  'LANG',
  'LANGUAGE',
  'SystemRoot',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'TZ',
  'WINDIR',
]);

type ReplWorkerResult = Awaited<ReplWorkerEvaluation['result']>;

type ActiveEvaluation = {
  request: ReplWorkerEvaluationRequest;
  result: ReturnType<typeof Promise.withResolvers<ReplWorkerResult>>;
  started: ReturnType<typeof Promise.withResolvers<void>>;
  startedFrameReceived: boolean;
};

type ProtocolLineFramer = {
  push(chunk: Buffer): void;
};

type ReplWorkerProcessClientOptions = {
  child: ChildProcess;
  lifecycleTrackerId: string;
};

type PendingControlFailure = {
  error: Error;
  timeout: ReturnType<typeof setTimeout>;
};

const WORKER_EXIT_BEFORE_TERMINAL_CODE = 'SCRIPT_WORKER_EXIT_BEFORE_TERMINAL';
const WORKER_EXIT_BEFORE_READY_CODE = 'SCRIPT_WORKER_EXIT_BEFORE_READY';
const workerExitDiagnostics = new WeakMap<Error, ReplWorkerExitDiagnostic>();

function workerRuntimeError(
  message: string,
  metadata?: ErrorMetadata
): ScriptRunError {
  return new ScriptRunError(
    message,
    ScriptFailureCategory.WorkerRuntime,
    metadata
  );
}

/** Create a process-exit error while keeping stderr out of logged metadata. */
function createReplWorkerProcessExitError(
  message: string,
  code:
    | typeof WORKER_EXIT_BEFORE_TERMINAL_CODE
    | typeof WORKER_EXIT_BEFORE_READY_CODE,
  diagnostic: ReplWorkerExitDiagnostic
): ScriptRunError {
  const error = workerRuntimeError(message, {
    code,
    pid: diagnostic.pid,
    exitCode: diagnostic.exitCode,
    signal: diagnostic.signal,
    reason: diagnostic.stderrClassification,
  });
  workerExitDiagnostics.set(error, diagnostic);
  return error;
}

/** Return diagnostics only for a Script worker-system process exit. */
export function getReplWorkerExitDiagnostic(
  error: unknown
): ReplWorkerExitDiagnostic | null {
  return error instanceof Error
    ? (workerExitDiagnostics.get(error) ?? null)
    : null;
}

function appendStderrTail(
  current: Buffer<ArrayBuffer>,
  chunk: Buffer | string
): Buffer<ArrayBuffer> {
  const encoded =
    typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
  if (encoded.length >= PROCESS_STDERR_TAIL_MAX_BYTES) {
    return Buffer.from(
      encoded.subarray(encoded.length - PROCESS_STDERR_TAIL_MAX_BYTES)
    );
  }
  const combined = Buffer.concat([current, encoded]);
  return combined.length <= PROCESS_STDERR_TAIL_MAX_BYTES
    ? combined
    : Buffer.from(
        combined.subarray(combined.length - PROCESS_STDERR_TAIL_MAX_BYTES)
      );
}

function classifyWorkerStderr(stderr: Buffer): string {
  if (stderr.length === 0) return 'empty_stderr';
  const text = stderr.toString('utf8').toLowerCase();
  if (text.includes('failed to connect')) return 'stdio_connect_failure';
  if (text.includes('epipe') || text.includes('broken pipe')) {
    return 'broken_pipe';
  }
  if (text.includes('out of memory') || text.includes('allocation failed')) {
    return 'out_of_memory';
  }
  if (text.includes('bun has crashed') || text.includes('panic')) {
    return 'runtime_crash';
  }
  return 'unclassified_stderr';
}

function createWorkerEnvironment(
  baseEnv: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (
      value !== undefined &&
      (SAFE_ENV_KEYS.has(key) || key.startsWith('LC_'))
    ) {
      env[key] = value;
    }
  }
  return env;
}

async function waitForPromiseWithin(
  promise: Promise<unknown>,
  timeoutMs: number
): Promise<boolean> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    promise.then(() => true),
    new Promise<false>((resolve) => {
      timeoutId = setTimeout(() => resolve(false), timeoutMs);
      timeoutId.unref?.();
    }),
  ]);
  if (timeoutId) {
    clearTimeout(timeoutId);
  }
  return settled;
}

function deserializeWorkerError(
  workerError: ReplSerializedError
): ScriptRunError {
  if (workerError.origin === 'runtime') {
    // The native completion-size guard reports its refusal as a runtime error.
    if (workerError.message === 'Script result exceeds 5 MiB') {
      return new ScriptRunError(
        workerError.message,
        ScriptFailureCategory.OutputLimit
      );
    }
    return workerRuntimeError(workerError.message);
  }
  if (workerError.origin === 'output_limit') {
    const { message, position } = workerError;
    return new ScriptRunError(message, ScriptFailureCategory.OutputLimit, {
      position,
    });
  }
  const { message, position, toolUseId } = workerError;
  return new ScriptRunError(
    message,
    toolUseId === undefined
      ? ScriptFailureCategory.ProgramRuntime
      : ScriptFailureCategory.NestedTool,
    { position, toolUseId }
  );
}

/**
 * The guest knows where it failed; only the host holds the evaluated text.
 * The statement at that position is inserted after the error's first line
 * so the model reads its own statement, reformatted by the transpiler,
 * instead of a line number into text it never saw.
 */
export function withFailingStatement(error: unknown, code: string): unknown {
  if (!(error instanceof ScriptRunError) || !error.position) return error;
  const statement = scriptStatementAt(code, error.position.line);
  if (!statement) return error;
  const [first, ...rest] = error.message.split('\n');
  error.message = [first, `  at: ${statement}`, ...rest].join('\n');
  return error;
}

function createProtocolLineFramer(options: {
  onLine(line: string): void;
  onOversizedFrame(): void;
}): ProtocolLineFramer {
  let segments: Buffer[] = [];
  let bufferedBytes = 0;
  let failed = false;

  return {
    push(chunk) {
      if (failed) {
        return;
      }
      let offset = 0;
      while (offset < chunk.length) {
        const newlineIndex = chunk.indexOf(0x0a, offset);
        const end = newlineIndex === -1 ? chunk.length : newlineIndex;
        const segment = chunk.subarray(offset, end);
        if (
          bufferedBytes + segment.length >
          REPL_WORKER_MAX_PROTOCOL_LINE_BYTES
        ) {
          failed = true;
          segments = [];
          bufferedBytes = 0;
          options.onOversizedFrame();
          return;
        }
        if (segment.length > 0) {
          segments.push(Buffer.from(segment));
          bufferedBytes += segment.length;
        }
        if (newlineIndex === -1) {
          return;
        }

        const encodedLine =
          segments.length === 1
            ? segments[0]!
            : Buffer.concat(segments, bufferedBytes);
        const line =
          encodedLine.at(-1) === 0x0d
            ? encodedLine.subarray(0, -1).toString('utf8')
            : encodedLine.toString('utf8');
        bufferedBytes = 0;
        segments = [];
        options.onLine(line);
        if (failed) {
          return;
        }
        offset = newlineIndex + 1;
      }
    },
  };
}

/**
 * Parent-side transport for a one-shot native Script worker process.
 */
export class ReplWorkerProcessClient implements ReplWorkerClient {
  readonly pid: number;

  private readonly child: ChildProcess;

  private readonly lifecycleTrackerId: string;

  private activeEvaluation: ActiveEvaluation | null = null;

  private readonly activeDispatches = new Set<Promise<void>>();

  private readonly activeContentDispatches = new Set<Promise<void>>();

  private readonly activeToolCallDispatches = new Set<Promise<void>>();

  private outstandingToolInputBytes = 0;

  private readonly toolCallLimiter = new PoolRequestLimiter(
    MAX_CONCURRENT_INNER_TOOL_CALLS
  );

  private acceptingToolCalls = false;

  private acceptingContent = false;

  private evaluationAbortController: AbortController | null = null;

  private terminalFrameReceived = false;

  private readyFrameReceived = false;

  private transportFailure: Error | null = null;

  private dispatchFailure: Error | null = null;

  private transportFenced = false;

  private pendingControlFailure: PendingControlFailure | null = null;

  private disposalReason: 'abort' | 'complete' | null = null;

  private stderrTail = Buffer.alloc(0);

  private readonly startedAt = Date.now();

  private exited = false;

  private exitPromise: Promise<void>;

  private resolveExit!: () => void;

  private readonly controlClosed = Promise.withResolvers<void>();

  private readyPromise: Promise<void>;

  private resolveReady!: () => void;

  private rejectReady!: (error: Error) => void;

  constructor(options: ReplWorkerProcessClientOptions) {
    if (!options.child.pid) {
      throw workerRuntimeError('Script worker spawned without a process id');
    }
    this.child = options.child;
    this.pid = options.child.pid;
    this.lifecycleTrackerId = options.lifecycleTrackerId;
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
    this.readyPromise = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.attachListeners();
  }

  /** Wait until the worker has entered its validated protocol loop. */
  async waitUntilReady(): Promise<void> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(workerRuntimeError('Script worker did not become ready'));
      }, WORKER_START_TIMEOUT_MS);
      timeoutId.unref?.();
    });
    try {
      await Promise.race([this.readyPromise, timeout]);
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }

  /** Evaluate the worker's single script and dispatch inner-tool events. */
  evaluate(request: ReplWorkerEvaluationRequest): ReplWorkerEvaluation {
    if (this.transportFailure) {
      throw this.transportFailure;
    }
    if (this.transportFenced) {
      throw (
        this.pendingControlFailure?.error ??
        workerRuntimeError('Script worker transport is unavailable')
      );
    }
    if (this.exited) {
      throw workerRuntimeError('Script worker has exited');
    }
    if (this.terminalFrameReceived) {
      throw workerRuntimeError(
        'Script worker has already completed an evaluation'
      );
    }
    if (this.activeEvaluation) {
      throw workerRuntimeError(
        'Script worker already has an active evaluation'
      );
    }

    const active: ActiveEvaluation = {
      request,
      result: Promise.withResolvers<ReplWorkerResult>(),
      started: Promise.withResolvers<void>(),
      startedFrameReceived: false,
    };
    this.activeEvaluation = active;
    this.acceptingToolCalls = true;
    this.acceptingContent = true;
    this.evaluationAbortController = new AbortController();
    const started = this.waitForEvaluationStart(active.started.promise);
    void started.catch(() => {});
    void active.result.promise.then(
      () => this.clearEvaluation(active),
      () => this.clearEvaluation(active)
    );
    try {
      this.sendFrame({
        type: 'evaluate',
        code: request.code,
        bindings: request.bindings,
        inputs: request.inputs,
      });
    } catch (cause) {
      this.handleTransportFailure(
        workerRuntimeError('Failed to send Script worker evaluation', { cause })
      );
    }
    return { started, result: active.result.promise };
  }

  private abortEvaluation(): void {
    this.acceptingToolCalls = false;
    this.evaluationAbortController?.abort();
    const active = this.activeEvaluation;
    const error = new ToolAbortError();
    active?.started.reject(error);
    active?.result.reject(error);
  }

  private clearEvaluation(active: ActiveEvaluation): void {
    if (this.activeEvaluation !== active) return;
    if (this.disposalReason === 'abort' && this.acceptingContent) return;
    this.acceptingToolCalls = false;
    this.acceptingContent = false;
    this.activeEvaluation = null;
    this.evaluationAbortController = null;
  }

  private async waitForEvaluationStart(started: Promise<void>): Promise<void> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(
          workerRuntimeError('Script worker did not start its evaluation', {
            reason: 'evaluation_start_timeout',
            pid: this.pid,
          })
        );
      }, WORKER_EVALUATION_START_TIMEOUT_MS);
      timeoutId.unref?.();
    });
    try {
      await Promise.race([started, timeout]);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  /** Stop the worker, immediately killing the process tree on abort. */
  async dispose(reason: 'abort' | 'complete'): Promise<void> {
    this.disposalReason ??= reason;
    if (reason === 'abort') {
      this.abortEvaluation();
      // The worker stays registered with the process tracker until it exits,
      // so an exit that stops waiting here leaves it to the exit courier. On
      // Windows the kill alone spawns process-table reads that outlast the
      // exit schedule.
      await getShutdownCoordinator().withinExitStage(
        ExitStage.Trigger,
        this.killAfterAbort()
      );
      this.acceptingContent = false;
      await this.drainActiveContentDispatches();
      this.clearAbortedEvaluation();
      return;
    }
    if (this.exited) {
      await this.killWorkerProcesses('SIGKILL');
      await this.drainActiveDispatches();
      return;
    }
    await this.drainActiveDispatches();
    try {
      (this.child.stdin as Writable | null)?.end();
    } catch (cause) {
      // The process may have already closed its stdin; the tracked kill below
      // remains authoritative if it does not exit during the grace period.
      logWarn('[Script] Worker transport closed during graceful shutdown', {
        cause,
        pid: this.pid,
      });
    }

    if (!(await this.waitForExit(WORKER_EXIT_GRACE_MS))) {
      await this.killWorkerProcesses('SIGTERM');
    }
    if (!(await this.waitForExit(WORKER_EXIT_GRACE_MS))) {
      await this.killWorkerProcesses('SIGKILL');
    }
    if (!(await this.waitForExit(WORKER_EXIT_GRACE_MS))) {
      this.forceCompleteExit();
    }
    // Complete process-group cleanup even after a clean leader exit.
    await this.killWorkerProcesses('SIGKILL');
  }

  private async killAfterAbort(): Promise<void> {
    await this.killWorkerProcesses('SIGKILL');
    const [exited] = await Promise.all([
      this.waitForExit(WORKER_EXIT_GRACE_MS),
      waitForPromiseWithin(this.controlClosed.promise, WORKER_EXIT_GRACE_MS),
    ]);
    if (!exited) {
      this.forceCompleteExit();
    }
  }

  private forceCompleteExit(): void {
    const error = workerRuntimeError(
      'Script worker did not report exit after forced termination'
    );
    try {
      if (process.platform === 'win32' || !this.signalProcessGroup('SIGKILL')) {
        this.child.kill('SIGKILL');
      }
    } catch (cause) {
      logWarn('[Script] Failed to force-kill unresponsive worker', {
        cause,
        pid: this.pid,
      });
    } finally {
      this.completeExit(error);
    }
  }

  private clearAbortedEvaluation(): void {
    const active = this.activeEvaluation;
    if (active) this.clearEvaluation(active);
  }

  private async killWorkerProcesses(signal: NodeJS.Signals): Promise<void> {
    if (process.platform !== 'win32' && !this.signalProcessGroup(signal)) {
      try {
        this.child.kill(signal);
      } catch (cause) {
        logWarn('[Script] Failed to signal worker process directly', {
          cause,
          pid: this.pid,
          signal,
        });
      }
    }
    await processTracker.killToolProcesses(
      this.lifecycleTrackerId,
      signal,
      ProcessCleanupTrigger.OwnerKill
    );
  }

  private signalProcessGroup(signal: NodeJS.Signals): boolean {
    try {
      process.kill(-this.pid, signal);
      return true;
    } catch (error) {
      const cause = error as NodeJS.ErrnoException;
      if (cause.code === 'ESRCH' || cause.code === 'ENOENT') {
        return true;
      }
      logWarn('[Script] Failed to signal worker process group', {
        cause,
        pid: this.pid,
        signal,
      });
      return false;
    }
  }

  private attachListeners(): void {
    const control = this.child.stdout;
    if (!(control instanceof Readable)) {
      throw workerRuntimeError(
        'Script worker stdout protocol channel is unavailable'
      );
    }
    const controlFrames = createProtocolLineFramer({
      onLine: (line) => {
        try {
          this.handleFrame(
            replWorkerOutboundFrameSchema.parse(JSON.parse(line))
          );
        } catch (error) {
          this.handleTransportFailure(
            workerRuntimeError('Script worker sent an invalid protocol frame', {
              cause: error,
            })
          );
        }
      },
      onOversizedFrame: () => {
        this.handleTransportFailure(
          workerRuntimeError('Script worker sent an invalid protocol frame', {
            cause: new MetaError(
              'Script worker protocol frame exceeds size budget'
            ),
          })
        );
      },
    });
    control.on('data', (chunk: Buffer | string) => {
      controlFrames.push(
        typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      );
    });
    const handleControlChannelClosed = (
      eventType: 'control_end' | 'control_close'
    ) => {
      if (this.terminalFrameReceived || this.exited || this.disposalReason) {
        return;
      }
      this.observeControlFailure(
        workerRuntimeError('Script worker control channel closed unexpectedly'),
        eventType
      );
    };
    control.once('end', () => {
      this.controlClosed.resolve();
      handleControlChannelClosed('control_end');
    });
    control.once('close', () => {
      this.controlClosed.resolve();
      handleControlChannelClosed('control_close');
    });
    control.once('error', (cause) => {
      this.controlClosed.resolve();
      if (this.terminalFrameReceived || this.exited || this.disposalReason) {
        return;
      }
      this.observeControlFailure(
        workerRuntimeError('Script worker control channel failed', { cause }),
        'control_error'
      );
    });

    // Script code cannot access console, process, or stdout. Stderr remains a
    // diagnostic-only channel and is drained so a failing worker cannot block.
    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      this.stderrTail = appendStderrTail(this.stderrTail, chunk);
    });
    this.child.stderr?.resume();
    this.child.stdin?.on('error', (cause) => {
      if (this.pendingControlFailure) {
        this.logUnexpectedTransportEvent('stdin_error_after_control_close', {
          errorMessage: cause instanceof Error ? cause.message : String(cause),
        });
        return;
      }
      this.handleTransportFailure(
        workerRuntimeError('Script worker stdin failed', { cause })
      );
    });
    this.child.once('error', (error) => {
      this.logUnexpectedTransportEvent('child_error', {
        errorMessage: error.message,
      });
      this.handleTransportFailure(
        workerRuntimeError('Script worker failed', {
          cause: error,
        })
      );
    });
    this.child.once('exit', (exitCode, signal) => {
      const stderrClassification = classifyWorkerStderr(this.stderrTail);
      const diagnostic = {
        pid: this.pid,
        exitCode,
        signal,
        stderrClassification,
        stderrTail: this.stderrTail.toString('utf8'),
      };
      if (!this.terminalFrameReceived && !this.disposalReason) {
        this.logUnexpectedTransportEvent('child_exit', {
          exitCode,
          signal,
          reason: stderrClassification,
          length: this.stderrTail.length,
        });
      }
      if (this.disposalReason) {
        this.completeExpectedExit();
      } else {
        this.completeExit(
          this.readyFrameReceived
            ? createReplWorkerProcessExitError(
                'Script worker exited before completing the request',
                WORKER_EXIT_BEFORE_TERMINAL_CODE,
                diagnostic
              )
            : createReplWorkerProcessExitError(
                'Script worker exited before readiness',
                WORKER_EXIT_BEFORE_READY_CODE,
                diagnostic
              )
        );
      }
    });
  }

  private handleFrame(frame: ReplWorkerOutboundFrame): void {
    if (
      this.transportFenced ||
      this.transportFailure ||
      this.terminalFrameReceived
    ) {
      return;
    }
    if (frame.type === 'ready') {
      if (this.readyFrameReceived) {
        this.handleTransportFailure(
          workerRuntimeError('Script worker sent more than one ready frame')
        );
        return;
      }
      // Only the directly spawned worker owns this protocol pipe.
      this.readyFrameReceived = true;
      this.resolveReady();
      return;
    }
    if (!this.readyFrameReceived) {
      this.handleTransportFailure(
        workerRuntimeError('Script worker sent an event before becoming ready')
      );
      return;
    }

    const active = this.activeEvaluation;
    if (!active) {
      this.handleTransportFailure(
        workerRuntimeError(
          'Script worker sent an event without an active evaluation'
        )
      );
      return;
    }
    if (
      this.disposalReason === 'abort' &&
      frame.type !== 'content' &&
      frame.type !== 'notify'
    ) {
      return;
    }

    switch (frame.type) {
      case 'evaluation_started':
        if (active.startedFrameReceived) {
          this.handleTransportFailure(
            workerRuntimeError(
              'Script worker acknowledged its evaluation more than once'
            )
          );
          return;
        }
        active.startedFrameReceived = true;
        active.started.resolve();
        return;
      case 'tool_call': {
        if (!active.startedFrameReceived) {
          this.handleTransportFailure(
            workerRuntimeError(
              'Script worker sent a tool call before starting its evaluation'
            )
          );
          return;
        }
        if (!this.acceptingToolCalls) {
          this.handleTransportFailure(
            workerRuntimeError(
              'Script worker sent a tool call after evaluation was fenced'
            )
          );
          return;
        }
        if (
          this.activeToolCallDispatches.size >= REPL_MAX_OUTSTANDING_TOOL_CALLS
        ) {
          this.handleTransportFailure(
            workerRuntimeError(
              'Script worker exceeded outstanding tool-call budget',
              {
                limit: REPL_MAX_OUTSTANDING_TOOL_CALLS,
              }
            )
          );
          return;
        }
        const inputBytes = Buffer.byteLength(JSON.stringify(frame.input));
        if (
          this.outstandingToolInputBytes + inputBytes >
          REPL_MAX_OUTSTANDING_TOOL_INPUT_BYTES
        ) {
          this.handleTransportFailure(
            workerRuntimeError(
              'Script worker exceeded outstanding tool-input byte budget',
              { limit: REPL_MAX_OUTSTANDING_TOOL_INPUT_BYTES }
            )
          );
          return;
        }
        this.outstandingToolInputBytes += inputBytes;
        this.trackDispatch(
          this.dispatchToolCall(frame, active.request),
          inputBytes
        );
        return;
      }
      case 'content':
        this.dispatchOutputEvent(
          active,
          'Script worker emitted content before starting its evaluation',
          'Script worker emitted content after evaluation was fenced',
          () =>
            'textCallId' in frame
              ? active.request.onContent?.(
                  frame.content,
                  frame.textCallId,
                  frame.more
                )
              : active.request.onContent?.(frame.content)
        );
        return;
      case 'notify':
        this.dispatchOutputEvent(
          active,
          'Script worker sent a notification before starting its evaluation',
          'Script worker sent a notification after evaluation was fenced',
          () => active.request.onNotify?.(frame.eventId, frame.message)
        );
        return;
      case 'exit':
        if (!active.startedFrameReceived) {
          this.handleTransportFailure(
            workerRuntimeError(
              'Script worker exited before starting its evaluation'
            )
          );
          return;
        }
        this.trackDispatch(
          Promise.resolve().then(async () => await active.request.onExit?.()),
          0,
          true
        );
        this.terminalFrameReceived = true;
        this.acceptingToolCalls = false;
        this.acceptingContent = false;
        this.evaluationAbortController?.abort();
        void this.settleAfterDispatches(
          active,
          () => active.result.resolve(null),
          this.activeContentDispatches
        );
        return;
      case 'result':
        if (!active.startedFrameReceived) {
          this.handleTransportFailure(
            workerRuntimeError(
              'Script worker returned a result before starting its evaluation'
            )
          );
          return;
        }
        this.terminalFrameReceived = true;
        this.acceptingToolCalls = false;
        this.acceptingContent = false;
        void this.settleAfterDispatches(active, () =>
          active.result.resolve(frame.output)
        );
        return;
      case 'error': {
        const error = deserializeWorkerError(frame.error);
        this.terminalFrameReceived = true;
        this.acceptingToolCalls = false;
        this.acceptingContent = false;
        if (!active.startedFrameReceived) active.started.reject(error);
        void this.settleAfterDispatches(active, () =>
          active.result.reject(error)
        );
        return;
      }
      default:
        throw workerRuntimeError(
          'Script worker sent an unsupported frame type'
        );
    }
  }

  private dispatchOutputEvent(
    active: ActiveEvaluation,
    beforeStartMessage: string,
    afterFenceMessage: string,
    dispatch: () => Promise<void> | undefined
  ): void {
    if (!active.startedFrameReceived) {
      this.handleTransportFailure(workerRuntimeError(beforeStartMessage));
      return;
    }
    if (!this.acceptingContent) {
      this.handleTransportFailure(workerRuntimeError(afterFenceMessage));
      return;
    }
    this.trackDispatch(dispatch() ?? Promise.resolve(), 0, true);
  }

  private async dispatchToolCall(
    frame: Extract<ReplWorkerOutboundFrame, { type: 'tool_call' }>,
    request: ReplWorkerEvaluationRequest
  ): Promise<void> {
    let result: ReplInnerToolResult;
    try {
      const call = innerToolCall(frame);
      request.onToolCallQueued?.(call);
      const signal = this.getDispatchAbortSignal(request);
      result = await this.toolCallLimiter.run(async () => {
        if (signal.aborted) {
          throw new ToolAbortError();
        }
        return await request.onToolCall({ ...call, abortSignal: signal });
      });
    } catch (error) {
      result = {
        isError: true,
        content: error instanceof Error ? error.message : String(error),
      };
    }
    if (this.transportFenced || this.transportFailure) {
      return;
    }
    this.sendFrame({
      type: 'tool_result',
      toolUseId: frame.toolUseId,
      isError: result.isError,
      content: result.content,
    });
  }

  private sendFrame(frame: ReplWorkerInboundFrame): void {
    const stdin = this.child.stdin as Writable | null;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw workerRuntimeError('Script worker stdin is unavailable');
    }
    stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private handleTransportFailure(error: Error): void {
    if (this.transportFailure || this.terminalFrameReceived) {
      return;
    }
    this.clearPendingControlFailure();
    this.fenceTransport(error);
    this.transportFailure = error;
    const active = this.activeEvaluation;
    const failure = waitForPromiseWithin(
      this.drainActiveDispatches(),
      WORKER_EXIT_GRACE_MS
    ).then((drained) => {
      if (!drained) {
        this.logUnexpectedTransportEvent('dispatch_drain_timeout', {
          reason: 'transport_failure',
        });
      }
      this.rejectReady(error);
      if (this.activeEvaluation === active) {
        active?.started.reject(error);
        active?.result.reject(error);
      }
    });
    void failure.catch(() => {});
  }

  /**
   * A worker exit normally closes its outbound pipe before Bun emits the child
   * `exit` event. Keep EOF provisional for one bounded exit grace so the
   * process code, signal, and stderr diagnostic can remain the primary error.
   */
  private observeControlFailure(
    error: Error,
    eventType: 'control_end' | 'control_close' | 'control_error'
  ): void {
    if (
      this.pendingControlFailure ||
      this.transportFailure ||
      this.terminalFrameReceived ||
      this.exited
    ) {
      return;
    }
    this.fenceTransport(error);
    this.logUnexpectedTransportEvent(eventType);
    const timeout = setTimeout(() => {
      if (this.pendingControlFailure?.error !== error) return;
      this.pendingControlFailure = null;
      this.logUnexpectedTransportEvent('control_failure_without_exit');
      this.handleTransportFailure(error);
    }, WORKER_EXIT_GRACE_MS);
    timeout.unref?.();
    this.pendingControlFailure = { error, timeout };
  }

  private fenceTransport(error: Error): void {
    if (this.transportFenced) return;
    this.transportFenced = true;
    this.acceptingToolCalls = false;
    this.evaluationAbortController?.abort(error);
  }

  private clearPendingControlFailure(): void {
    if (!this.pendingControlFailure) return;
    clearTimeout(this.pendingControlFailure.timeout);
    this.pendingControlFailure = null;
  }

  private logUnexpectedTransportEvent(
    eventType: string,
    metadata: {
      errorMessage?: string;
      exitCode?: number | null;
      reason?: string;
      signal?: NodeJS.Signals | null;
      length?: number;
      stderrTail?: string;
    } = {}
  ): void {
    logWarn('[Script] Worker transport lifecycle event', {
      pid: this.pid,
      type: eventType,
      durationMs: Date.now() - this.startedAt,
      count: this.activeDispatches.size,
      state: this.readyFrameReceived
        ? this.activeEvaluation?.startedFrameReceived
          ? 'evaluation_started'
          : 'protocol_ready'
        : 'starting',
      exitCode: this.child.exitCode ?? null,
      signal: this.child.signalCode ?? null,
      ...metadata,
    });
  }

  private getDispatchAbortSignal(
    request: ReplWorkerEvaluationRequest
  ): AbortSignal {
    const evaluationSignal = this.evaluationAbortController?.signal;
    return evaluationSignal
      ? AbortSignal.any([request.abortSignal, evaluationSignal])
      : request.abortSignal;
  }

  private trackDispatch(
    dispatch: Promise<void>,
    inputBytes: number,
    isContent = false
  ): void {
    const typedDispatches = isContent
      ? this.activeContentDispatches
      : this.activeToolCallDispatches;
    this.activeDispatches.add(dispatch);
    typedDispatches.add(dispatch);
    const finish = () => {
      this.activeDispatches.delete(dispatch);
      typedDispatches.delete(dispatch);
      this.outstandingToolInputBytes -= inputBytes;
    };
    void dispatch.then(finish, (cause) => {
      finish();
      const error = new ScriptRunError(
        'Failed to persist a script worker event',
        cause instanceof ScriptRunError
          ? cause.category
          : ScriptFailureCategory.Unknown,
        { cause }
      );
      this.dispatchFailure ??= error;
      this.handleTransportFailure(error);
    });
  }

  private async drainActiveDispatches(): Promise<void> {
    await this.drainDispatches(this.activeDispatches);
  }

  private async drainActiveContentDispatches(): Promise<void> {
    await this.drainDispatches(this.activeContentDispatches);
  }

  private async drainDispatches(dispatches: Set<Promise<void>>): Promise<void> {
    while (dispatches.size > 0) {
      await Promise.allSettled([...dispatches]);
    }
  }

  private async settleAfterDispatches(
    active: ActiveEvaluation,
    settle: () => void,
    dispatches = this.activeDispatches
  ): Promise<void> {
    await this.drainDispatches(dispatches);
    if (this.dispatchFailure && this.activeEvaluation === active) {
      active.result.reject(this.dispatchFailure);
    } else if (!this.transportFailure && this.activeEvaluation === active) {
      settle();
    }
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    return (
      this.exited || (await waitForPromiseWithin(this.exitPromise, timeoutMs))
    );
  }

  private completeExit(error: Error): void {
    if (!this.completeExpectedExit()) return;
    this.handleTransportFailure(error);
  }

  private completeExpectedExit(): boolean {
    if (this.exited) {
      return false;
    }
    this.exited = true;
    processTracker.unregisterProcess(this.lifecycleTrackerId, this.pid);
    this.resolveExit();
    return true;
  }
}

/**
 * Startup awaits the binary, sandbox policy, and any warmup before it spawns.
 * A scope that disposed or changed cwd meanwhile must cancel: continuing would
 * select the replacement cwd's sandbox for a stale cwd, or fail on the disposed
 * scope and disable Script process-wide. Outside a scope startup is always
 * current.
 */
function captureStartupGeneration(): () => void {
  const isCurrent = getAgentRuntimeScope()?.captureWorkingDirectoryGeneration();
  return () => {
    if (isCurrent && !isCurrent()) throw new ToolAbortError();
  };
}

/**
 * Spawn the isolated native worker under the configured sandbox policy.
 */
async function spawnReplWorkerClient({
  sessionId,
  cwd,
  source,
}: {
  sessionId: string;
  cwd: string;
  source: 'prewarm' | 'script';
}): Promise<ReplWorkerClient & { assertSuccessfulExit(): void }> {
  const assertCurrent = captureStartupGeneration();
  // Daemon (Hackbot ADR-0003): an airgapped session's worker runs under
  // bubblewrap, not the process-wide sandbox, and its failing to start says
  // nothing about Script for the other sessions. The process-wide warmup
  // runs no program and keeps the shared path.
  const airgapped = source === 'script' && isHackbotAirgapSession();
  let client: ReplWorkerProcessClient | undefined;
  try {
    const binary = await ensureScriptRuntimeBinary();
    assertCurrent();
    const sandbox = getSandboxService();
    await sandbox.waitForInitialization();
    assertCurrent();
    const command =
      process.platform === 'win32'
        ? quoteCommand(binary)
        : shellQuote.quote([binary]);
    const descriptor = airgapped
      ? airgapWorkerDescriptor(binary, cwd)
      : await sandbox.wrapCommandArgv(command, [binary]);
    assertCurrent();
    const startedAt = performance.now();
    let outcome: 'success' | 'error' | 'cancelled' = 'error';
    let child: ChildProcess;
    try {
      const workload = wrapWorkloadCommand(
        descriptor.argv[0]!,
        descriptor.argv.slice(1)
      );
      child = spawn(workload.command, workload.args, {
        detached: process.platform !== 'win32',
        env: createWorkerEnvironment(descriptor.env),
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      try {
        // Observe spawn errors before a failed child has a PID.
        await once(child, 'spawn');
      } catch (error) {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        throw error;
      }
      if (!child.pid) throw new MetaError('Failed to spawn Script worker');
      const lifecycleTrackerId = `repl:${sessionId}:${child.pid}`;
      processTracker.registerProcess(lifecycleTrackerId, child.pid, {
        command: 'Script worker',
        cwd,
        startTime: Date.now(),
        source: ProcessSource.ScriptWorker,
      });
      client = new ReplWorkerProcessClient({ child, lifecycleTrackerId });
      await client.waitUntilReady();
      outcome = 'success';
    } catch (error) {
      if (error instanceof ToolAbortError) outcome = 'cancelled';
      throw error;
    } finally {
      // Excludes extraction, sandbox setup, transpilation, and failure cleanup.
      Metrics.recordHistogram(
        Metric.CLI_SCRIPT_WORKER_STARTUP_LATENCY,
        performance.now() - startedAt,
        { os: process.platform, arch: process.arch, source, outcome }
      );
    }
    const readyClient = client;
    return {
      evaluate: (request) => {
        const code = new ScriptTranspiler().transpile(
          request.code,
          request.bindings
        );
        const evaluation = readyClient.evaluate({ ...request, code });
        const result = evaluation.result.catch((error: unknown) => {
          throw withFailingStatement(error, code);
        });
        return { started: evaluation.started, result };
      },
      dispose: async (reason) => await readyClient.dispose(reason),
      assertSuccessfulExit: () => {
        if (child.exitCode !== 0 || child.signalCode !== null) {
          throw new MetaError('Script worker warmup did not exit cleanly');
        }
      },
    };
  } catch (error) {
    if (!(error instanceof ToolAbortError) && !airgapped) {
      workerAvailable = false;
    }
    await client?.dispose('abort');
    if (error instanceof ToolAbortError) throw error;
    const failure = new ScriptRunError(
      airgapped
        ? `Script worker could not start under hackbot-airgap: ${error instanceof Error ? error.message : String(error)}. Use direct tools instead.`
        : 'Script worker could not start. Use direct tools instead; Script is disabled until Droid restarts.',
      ScriptFailureCategory.WorkerStartup,
      { cause: error }
    );
    const diagnostic = getReplWorkerExitDiagnostic(error);
    if (diagnostic) workerExitDiagnostics.set(failure, diagnostic);
    throw failure;
  }
}

/** Start an optional, process-wide warmup during session setup, never a user turn. */
export function prewarmReplWorker({ cwd }: { cwd: string }): Promise<void> {
  if (!workerAvailable) return Promise.resolve();
  workerWarmup ??= Promise.resolve()
    .then(() =>
      getStartupTraceRecorder().runOperation(
        {
          name: SpanName.CLI_STARTUP_PHASE,
          phase: StartupPhase.ScriptWorkerWarm,
          join: StartupOperationJoin.Detached,
        },
        async () => {
          const client = await spawnReplWorkerClient({
            sessionId: 'prewarm',
            cwd,
            source: 'prewarm',
          });
          const abort = new AbortController();
          let completed = false;
          let unexpectedTool = false;
          const output: ReplOutputContent[] = [];
          let timeout: ReturnType<typeof setTimeout> | undefined;
          const deadline = new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              abort.abort();
              reject(new MetaError('Script worker warmup timed out'));
            }, WORKER_WARMUP_EVALUATION_TIMEOUT_MS);
            timeout.unref?.();
          });
          try {
            const evaluation = client.evaluate({
              code: 'text(1 + 1)',
              bindings: [],
              abortSignal: abort.signal,
              onContent: async (content) => {
                output.push(content);
              },
              onToolCall: async () => {
                unexpectedTool = true;
                throw new MetaError(
                  'Unexpected tool call during Script worker warmup'
                );
              },
            });
            await Promise.race([
              Promise.all([evaluation.started, evaluation.result]),
              deadline,
            ]);
            // The worker discards a program's trailing value (its result is
            // always null), so the probe checks the text() output instead.
            const [content] = output;
            if (
              unexpectedTool ||
              output.length !== 1 ||
              content?.type !== 'text' ||
              content.text !== '2'
            )
              throw new MetaError('Invalid Script worker warmup result');
            completed = true;
          } finally {
            clearTimeout(timeout);
            await client.dispose(completed ? 'complete' : 'abort');
          }
          client.assertSuccessfulExit();
        }
      )
    )
    .catch((error: unknown) => {
      // Evaluation failures may retry; creation failures use direct tools instead.
      workerWarmup = undefined;
      logWarn('[Script] Worker warmup failed', {
        errorName: getErrorKind(error),
      });
    });
  return workerWarmup;
}

/** Each evaluation still owns a fresh worker after any startup warmup settles. */
export async function createReplWorkerClient(options: {
  sessionId: string;
  cwd: string;
}): Promise<ReplWorkerClient> {
  const assertCurrent = captureStartupGeneration();
  if (workerWarmup) await workerWarmup;
  assertCurrent();
  if (!workerAvailable) {
    throw new ScriptRunError(
      'Script worker is unavailable. Use direct tools instead; restart Droid to retry Script.',
      ScriptFailureCategory.WorkerStartup
    );
  }
  return await spawnReplWorkerClient({ ...options, source: 'script' });
}
