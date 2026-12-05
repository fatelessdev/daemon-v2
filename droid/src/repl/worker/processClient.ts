import { AsyncResource } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';

import { ScriptFailureCategory } from '@factory/common/session';
import { scriptPathKey } from '@factory/droid-core/tools/utils';
import { TOOL_LLM_ID_TASK } from '@factory/droid-sdk-core/protocol/tools';
import { logWarn, Metrics } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { wrapWorkloadCommand } from '@factory/runtime/shell';

import { MAX_CONCURRENT_INNER_TOOL_CALLS } from '@/repl/constants';
import {
  REPL_EVALUATE_LIMITS,
  REPL_PROTOCOL_VERSION,
  REPL_WORKER_FRAME_MAX_BYTES,
} from '@/repl/protocol/constants';
import {
  createFrameReader,
  encodeFrame,
  encodePayload,
  encodeToolResultFrame,
} from '@/repl/protocol/frame';
import { replWorkerOutboundFrameSchema } from '@/repl/protocol/schema';
import type {
  ReplQueuedToolCall,
  ReplSerializedError,
  ReplToolBinding,
  ReplWorkerEvaluation,
  ReplToolReply,
  ReplWorkerEvaluationRequest,
  ReplWorkerExitDiagnostic,
  ReplWorkerInboundFrame,
  ReplWorkerOutboundFrame,
  TranspiledScript,
} from '@/repl/protocol/types';
import {
  ScriptProtocolError,
  ScriptProtocolMismatchError,
  ScriptRunError,
} from '@/repl/worker/errors';
import { ensureScriptRuntimeBinary } from '@/repl/worker/nativeBinary';
import { classifyRuntimeError } from '@/repl/worker/runtimeErrorClass';
import { ScriptTranspiler } from '@/repl/worker/transpiler';
import {
  airgapWorkerDescriptor,
  isHackbotAirgapSession,
} from '@/sandbox/hackbotAirgap';
import type { SandboxLaunch } from '@/sandbox/types';
import type { LaunchedWorker, LaunchIdentity } from '@/repl/worker/types';
import {
  getAgentProcessHost,
  getAgentRuntimeScope,
} from '@/runtime/agent/AgentRuntimeScope';
import { ProcessSource } from '@/services/enums';
import {
  getProcessTracker,
  type ProcessTracker,
} from '@/services/ProcessTracker';
import { getSandboxService } from '@/services/SandboxService';
import type { TrackedProcessRegistration } from '@/services/types';
import { ExitStage } from '@/utils/enums';
import { isExitShown, readChildStartToken } from '@/utils/processTable';
import { PoolRequestLimiter } from '@/utils/requestLimiter';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

import type { ErrorMetadata } from '@factory/common/errors';
import type { ChildProcess } from 'node:child_process';

const WORKER_START_TIMEOUT_MS = 10_000;
const WORKER_EVALUATION_START_TIMEOUT_MS = 10_000;
const WORKER_EXIT_GRACE_MS = 500;
const PROCESS_STDERR_TAIL_MAX_BYTES = 16 * 1024;

/** The stale-runtime mismatch behind a failed start, wherever its cause chain holds it. */
export function staleRuntimeMismatch(
  error: unknown
): ScriptProtocolMismatchError | undefined {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof ScriptProtocolMismatchError) return cause;
  }
  return undefined;
}

/**
 * The host form of a worker tool call. The worker names the binding a
 * program called by its path key; the host names the call by `binding`'s
 * tool name and finds its tool by `binding`'s path. The
 * guest's Task wrapper reports whether the program awaited the call as
 * `input.await`, an observation of the program rather than a Task input.
 */
export function queuedToolCall(
  {
    type: _type,
    ...frame
  }: Extract<ReplWorkerOutboundFrame, { type: 'tool_call' }>,
  binding: ReplToolBinding
): ReplQueuedToolCall {
  const call = { ...frame, toolName: binding.toolName, path: binding.path };
  if (call.toolName !== TOOL_LLM_ID_TASK) return call;
  const { await: awaited, ...input } = call.input;
  return awaited === false
    ? { ...call, input, detached: true }
    : { ...call, input };
}

/**
 * Bytes stdin may hold past what the pipe has taken before the writer waits
 * for it to drain. A worker in a long synchronous turn reads nothing, so
 * results written meanwhile are this process's memory until it does;
 * waiting on every refused write instead serialised results on the pipe,
 * one round trip each, a fifth of the worker's read throughput.
 */
const STDIN_UNSENT_MAX_BYTES = 64 * 1024 * 1024;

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

/** A request as the transport sends it, after the client wrapper transpiled its program. */
type PreparedEvaluationRequest = ReplWorkerEvaluationRequest & {
  /** The sites tagged in `code`; a frame's site is kept only when it is one of these. */
  sites?: TranspiledScript['sites'];
};

type ActiveEvaluation = {
  request: PreparedEvaluationRequest;
  /** The request's bindings by the key the worker names each one with. */
  bindings: ReadonlyMap<string, ReplToolBinding>;
  result: ReturnType<typeof Promise.withResolvers<void>>;
  started: ReturnType<typeof Promise.withResolvers<void>>;
  startedFrameReceived: boolean;
  /** Every call the worker has made in this evaluation. */
  toolUseIds: Set<string>;
  /**
   * Runs work in the evaluating caller's async context. Frames arrive on the
   * listener the spawning caller attached, and a parked worker serves later
   * callers, so the callbacks a frame reaches would otherwise run in the
   * context of whoever spawned the worker.
   */
  inCallerContext: <T>(work: () => T) => T;
};

type ReplWorkerProcessClientOptions = {
  child: ChildProcess;
  /**
   * Resolved while the spawning scope was current: the worker can outlive
   * that scope's services, and the module proxy throws once it is disposed.
   */
  tracker: ProcessTracker;
  sessionId: string;
  cwd: string;
};

type PendingControlFailure = {
  error: Error;
  timeout: ReturnType<typeof setTimeout>;
};

const WORKER_EXIT_BEFORE_TERMINAL_CODE = 'SCRIPT_WORKER_EXIT_BEFORE_TERMINAL';
const WORKER_EXIT_BEFORE_READY_CODE = 'SCRIPT_WORKER_EXIT_BEFORE_READY';
const workerExitDiagnostics = new WeakMap<Error, ReplWorkerExitDiagnostic>();

export function workerRuntimeError(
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

/**
 * Resolves on `stream`'s next 'drain'; rejects if it closes or fails first.
 * Called only after a refused write. Bun's child stdin refuses writes and
 * emits 'drain' without ever setting writableNeedDrain, so the flag is not
 * consulted.
 */
async function stdinDrained(stream: Writable): Promise<void> {
  const settled = new AbortController();
  const drain = once(stream, 'drain', { signal: settled.signal });
  const close = once(stream, 'close', { signal: settled.signal });
  try {
    const event = await Promise.race([
      drain.then(() => 'drain'),
      close.then(() => 'close'),
    ]);
    if (event === 'close') {
      throw workerRuntimeError(
        'Script worker stdin closed before taking a frame'
      );
    }
  } catch (error) {
    if (error instanceof ScriptRunError) throw error;
    throw workerRuntimeError('Script worker stdin failed', { cause: error });
  } finally {
    settled.abort();
  }
}

function deserializeWorkerError(
  workerError: ReplSerializedError
): ScriptRunError {
  if (workerError.origin === 'runtime') {
    return workerRuntimeError(workerError.message);
  }
  if (workerError.origin === 'output_limit') {
    const { message, position } = workerError;
    return new ScriptRunError(message, ScriptFailureCategory.OutputLimit, {
      position,
    });
  }
  const { message, position, toolUseId } = workerError;
  return toolUseId === undefined
    ? new ScriptRunError(message, ScriptFailureCategory.ProgramRuntime, {
        position,
        runtimeErrorClass: classifyRuntimeError(message),
      })
    : new ScriptRunError(message, ScriptFailureCategory.NestedTool, {
        position,
        toolUseId,
      });
}

/**
 * The guest knows where it failed; only the host holds the evaluated text.
 * The statement at that position is inserted after the error's first line
 * so the model reads its own statement, as Bun printed it, instead of a
 * line number into text it never saw.
 */
export function withFailingStatement(
  error: unknown,
  { statementAt }: Pick<TranspiledScript, 'statementAt'>
): unknown {
  if (!(error instanceof ScriptRunError) || !error.position) return error;
  const statement = statementAt(error.position.line);
  if (!statement) return error;
  const [first, ...rest] = error.message.split('\n');
  error.message = [first, `  at: ${statement}`, ...rest].join('\n');
  return error;
}

/**
 * A frame's `site` is the worker relaying what the program claimed, and the
 * program can name `__script_tools` itself. Only an offset this run's own
 * transpile tagged is kept, with the step the transpile read for it; any
 * other claim is recorded as no site, so a row never groups under another
 * site.
 */
function attributedCall(
  frame: Extract<ReplWorkerOutboundFrame, { type: 'tool_call' }>,
  binding: ReplToolBinding,
  sites: TranspiledScript['sites'] | undefined
): ReplQueuedToolCall {
  const { site, ...call } = queuedToolCall(frame, binding);
  const attribution = site === undefined ? undefined : sites?.get(site);
  return { ...call, ...attribution };
}

/**
 * Parent-side transport for a native Script worker process. Evaluations run
 * one at a time, each in a fresh isolate; the next may start once the
 * previous one's result has settled.
 */
export class ReplWorkerProcessClient {
  /**
   * Workers whose process is alive. `limits.heldBytes` bounds what every
   * Script in this process holds together: each worker admits a result
   * against its own exact held bytes plus the host's figure for the others,
   * and that figure is summed over this set whenever a result is sent. A
   * worker joins once it is constructed and leaves on the one flip of
   * `exited`; its charge is spent earlier only by `release`, once its
   * evaluation has dropped everything it held.
   */
  private static readonly live = new Set<ReplWorkerProcessClient>();

  readonly pid: number;

  private readonly child: ChildProcess;

  /**
   * Bound to this process's identity in its scope's tracker: a kill or
   * release after the tracker has already dropped the process signals
   * nothing, and never touches a later owner that reuses the PID.
   */
  private readonly registration: TrackedProcessRegistration;

  private activeEvaluation: ActiveEvaluation | null = null;

  private readonly activeDispatches = new Set<Promise<void>>();

  private readonly activeContentDispatches = new Set<Promise<void>>();

  private writes: Promise<void> = Promise.resolve();

  /** Bytes stdin has refused since it last drained: what its queue holds. */
  private stdinUnsentBytes = 0;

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

  /**
   * Aborted once the worker serves no evaluation after its current one: its
   * program called exit() and may still be running, its evaluation ended in
   * an error, its transport failed, or its process is exiting or stopped.
   */
  private readonly retirement = new AbortController();

  private pendingControlFailure: PendingControlFailure | null = null;

  private disposalReason: 'kill' | 'close' | null = null;

  /** Settles once the first {@link close} or {@link kill} has. */
  private readonly stopped = Promise.withResolvers<void>();

  private stderrTail = Buffer.alloc(0);

  private readonly startedAt = Date.now();

  /** Cumulative held bytes of results handed to this worker's pipe. */
  private heldSent = 0;

  /** From the worker's last `held` report: cumulative bytes taken, and bytes held then. */
  private heldTaken = 0;

  private heldBytes = 0;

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
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
    this.readyPromise = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // Startup can be cancelled before waitUntilReady attaches a handler.
    // Observe readiness failures from transport errors or forced termination.
    void this.readyPromise.catch(() => {});
    this.attachListeners();
    this.registration = options.tracker.registerProcess(
      `repl:${options.sessionId}:${this.pid}`,
      this.pid,
      {
        command: 'Script worker',
        cwd: options.cwd,
        startTime: Date.now(),
        startToken: readChildStartToken(options.child),
        exitShown: () => isExitShown(options.child),
        keepsIntervalSample: true,
        source: ProcessSource.ScriptWorker,
      }
    );
    // Last, so a client that failed to attach never becomes a member.
    ReplWorkerProcessClient.live.add(this);
  }

  /**
   * What this worker may hold: what it last reported, plus every result sent
   * since that it has not reported taking. Never below the truth, since held
   * bytes grow only through results the worker takes.
   */
  private heldFigure(): number {
    return this.heldBytes + this.heldSent - this.heldTaken;
  }

  /** Aborts when the worker retires; see {@link retirement}. */
  get retired(): AbortSignal {
    return this.retirement.signal;
  }

  private retire(): void {
    this.retirement.abort();
  }

  /**
   * Whether a caller waits on the worker: for its ready frame, or for the
   * terminal frame of the evaluation it runs. Only then is the end of its
   * process or transport unexpected.
   */
  private get awaited(): boolean {
    return (
      !this.readyFrameReceived ||
      (this.activeEvaluation !== null && !this.terminalFrameReceived)
    );
  }

  /**
   * Return the worker to the state it reached at `ready`, once its last
   * evaluation settled with nothing of it still in flight; true when it is
   * ready for another evaluation, and again each time it is asked while
   * nothing has changed. Every reply that evaluation was sent is queued ahead
   * of the next evaluate frame, and the worker drops the isolate, with every
   * string it held, before it reads that frame, so the held charge is spent.
   * The worker writes its terminal frame just before that drop: a release
   * inside the teardown undercounts this worker's held bytes for at most
   * that long.
   */
  release(): boolean {
    if (
      !this.readyFrameReceived ||
      this.retired.aborted ||
      this.activeEvaluation !== null ||
      this.activeDispatches.size > 0
    ) {
      return false;
    }
    this.terminalFrameReceived = false;
    this.heldBytes = 0;
    this.heldTaken = this.heldSent;
    this.setInUse(false);
    return true;
  }

  /** Whether the worker is in use, as it is from spawn until it is first released. */
  private inUse = true;

  /**
   * A worker keeps the CLI's event loop alive, and its tracker sampling the
   * process table, only while it is in use: a parked one never holds open a
   * process that is otherwise done, and costs no table read each second it
   * waits. Only a change is applied: Bun counts `ref()` on a child and its
   * pipes, so one more `ref()` than `unref()` keeps the process alive.
   * Bun's child stdin has neither method; its subprocess handle holds the
   * loop for it.
   */
  private setInUse(held: boolean): void {
    if (this.inUse === held) return;
    this.inUse = held;
    this.registration.keepIntervalSample(held);
    const { stdin, stdout, stderr } = this.child;
    for (const handle of [this.child, stdin, stdout, stderr] as Array<{
      ref?: () => void;
      unref?: () => void;
    } | null>) {
      if (held) handle?.ref?.();
      else handle?.unref?.();
    }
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

  /** Evaluate one script and dispatch its inner-tool events. */
  evaluate(request: PreparedEvaluationRequest): ReplWorkerEvaluation {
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
    // `activeEvaluation` clears while an aborted worker may still be running
    // the program, which a second evaluate frame would collide with.
    if (this.disposalReason) {
      throw workerRuntimeError('Script worker has been disposed');
    }
    if (this.activeEvaluation) {
      throw workerRuntimeError(
        'Script worker already has an active evaluation'
      );
    }
    if (this.terminalFrameReceived) {
      throw workerRuntimeError(
        'Script worker has not been released since its last evaluation'
      );
    }

    const active: ActiveEvaluation = {
      request,
      bindings: new Map(
        request.bindings.map((binding) => [
          scriptPathKey(binding.path),
          binding,
        ])
      ),
      result: Promise.withResolvers<void>(),
      started: Promise.withResolvers<void>(),
      startedFrameReceived: false,
      toolUseIds: new Set(),
      inCallerContext: AsyncResource.bind(<T>(work: () => T): T => work()),
    };
    this.setInUse(true);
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
    void this.sendFrame({
      type: 'evaluate',
      code: request.code,
      // The worker echoes a binding's `toolName` in its call frame, and two
      // bindings can share a tool name, so each is sent under its path key.
      bindings: Array.from(active.bindings, ([toolName, binding]) => ({
        path: binding.path,
        toolName,
      })),
      inputs: request.inputs,
      ...(request.dryRun ? { dryRun: true } : {}),
      limits: REPL_EVALUATE_LIMITS,
    }).catch((cause: unknown) => {
      this.handleTransportFailure(
        workerRuntimeError('Failed to send Script worker evaluation', { cause })
      );
    });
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
    if (this.disposalReason === 'kill' && this.acceptingContent) return;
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

  /**
   * Stop the worker once nothing needs it: end its stdin, which ends the
   * process, and signal its tree only if it outlasts the grace. The first
   * of this and {@link kill} decides; a later call waits for that one.
   */
  close(): Promise<void> {
    return this.stop('close');
  }

  /** Stop the worker now, killing its process tree whatever it runs. */
  kill(): Promise<void> {
    return this.stop('kill');
  }

  private stop(reason: 'kill' | 'close'): Promise<void> {
    if (this.disposalReason === null) {
      this.disposalReason = reason;
      // Before retiring, whose listeners may stop this worker again.
      this.retire();
      this.stopped.resolve(
        reason === 'kill' ? this.killNow() : this.closeNow()
      );
    }
    return this.stopped.promise;
  }

  private async killNow(): Promise<void> {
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
  }

  private async closeNow(): Promise<void> {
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
    await this.registration.kill(signal);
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
    const invalidFrame = (cause: unknown) => {
      this.ingress(() =>
        this.handleTransportFailure(
          workerRuntimeError(
            cause instanceof ScriptProtocolError
              ? cause.message
              : 'Script worker sent an invalid protocol frame',
            { cause }
          )
        )
      );
    };
    const controlFrames = createFrameReader({
      maxBytes: REPL_WORKER_FRAME_MAX_BYTES,
      onFrame: (frame) =>
        this.ingress(() => {
          try {
            // A call's input crosses as one slot of JSON text, never as
            // header JSON, so the worker counts its bytes without a second
            // encoding.
            if (frame.type === 'tool_call' && typeof frame.input === 'string') {
              frame.input = JSON.parse(frame.input);
            }
            this.handleFrame(replWorkerOutboundFrameSchema.parse(frame));
          } catch (error) {
            invalidFrame(error);
          }
        }),
      onFailure: invalidFrame,
    });
    control.on('data', (chunk: Buffer | string) => {
      controlFrames.push(
        typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      );
    });
    const controlEnded = (
      eventType: 'control_end' | 'control_close' | 'control_error',
      error: () => Error
    ) =>
      this.ingress(() => {
        this.controlClosed.resolve();
        this.observeTransportEnd(error(), eventType);
      });
    control.once('end', () =>
      controlEnded('control_end', () =>
        workerRuntimeError('Script worker control channel closed unexpectedly')
      )
    );
    control.once('close', () =>
      controlEnded('control_close', () =>
        workerRuntimeError('Script worker control channel closed unexpectedly')
      )
    );
    control.once('error', (cause) =>
      controlEnded('control_error', () =>
        workerRuntimeError('Script worker control channel failed', { cause })
      )
    );

    // Script code cannot access console, process, or stdout. Stderr remains a
    // diagnostic-only channel and is drained so a failing worker cannot block.
    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      this.stderrTail = appendStderrTail(this.stderrTail, chunk);
    });
    this.child.stderr?.resume();
    this.child.stdin?.on('drain', () => {
      this.stdinUnsentBytes = 0;
    });
    this.child.stdin?.once('close', () =>
      this.ingress(() =>
        this.observeTransportEnd(
          workerRuntimeError('Script worker stdin closed unexpectedly'),
          'stdin_close'
        )
      )
    );
    this.child.stdin?.on('error', (cause) =>
      this.ingress(() => {
        if (this.pendingControlFailure) {
          this.logUnexpectedTransportEvent('stdin_error_after_control_close', {
            errorMessage:
              cause instanceof Error ? cause.message : String(cause),
          });
          return;
        }
        this.handleTransportFailure(
          workerRuntimeError('Script worker stdin failed', { cause })
        );
      })
    );
    this.child.once('error', (error) =>
      this.ingress(() => {
        this.logUnexpectedTransportEvent('child_error', {
          errorMessage: error.message,
        });
        this.handleTransportFailure(
          workerRuntimeError('Script worker failed', {
            cause: error,
          })
        );
      })
    );
    this.child.once('exit', (exitCode, signal) =>
      this.ingress(() => this.handleExit(exitCode, signal))
    );
  }

  /**
   * Run `work` in the async context of the caller whose evaluation is
   * active: every effect the worker's process has on an evaluation, a frame
   * or the end of its transport, reaches that caller from here, never in the
   * context of the caller the process was started for.
   */
  private ingress(work: () => void): void {
    const active = this.activeEvaluation;
    if (active) active.inCallerContext(work);
    else work();
  }

  private handleExit(
    exitCode: number | null,
    signal: NodeJS.Signals | null
  ): void {
    const stderrClassification = classifyWorkerStderr(this.stderrTail);
    const diagnostic = {
      pid: this.pid,
      exitCode,
      signal,
      stderrClassification,
      stderrTail: this.stderrTail.toString('utf8'),
    };
    if (this.awaited && !this.disposalReason) {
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
  }

  private handleFrame(frame: ReplWorkerOutboundFrame): void {
    if (this.transportFenced || this.transportFailure) return;
    // The worker drops the evaluation's isolate once it writes the terminal
    // frame, so nothing of that evaluation follows it.
    if (this.terminalFrameReceived) {
      this.handleTransportFailure(
        workerRuntimeError(
          'Script worker sent a frame after its terminal frame'
        )
      );
      return;
    }
    if (frame.type === 'ready') {
      if (this.readyFrameReceived) {
        this.handleTransportFailure(
          workerRuntimeError('Script worker sent more than one ready frame')
        );
        return;
      }
      if (frame.protocolVersion !== REPL_PROTOCOL_VERSION) {
        throw new ScriptProtocolMismatchError(frame.protocolVersion);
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

    // A report is the one frame a worker sends between turns on its own, so
    // one may still be buffered after disposal has cleared the evaluation.
    if (frame.type === 'held' && this.disposalReason !== null) return;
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
      this.disposalReason === 'kill' &&
      frame.type !== 'content' &&
      frame.type !== 'notify' &&
      frame.type !== 'oracle'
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
        // The host keeps each call's records under its id, so a second call
        // under one would take over the first's.
        if (active.toolUseIds.has(frame.toolUseId)) {
          this.handleTransportFailure(
            workerRuntimeError('Script worker reused the id of an earlier call')
          );
          return;
        }
        active.toolUseIds.add(frame.toolUseId);
        const binding = active.bindings.get(frame.toolName);
        if (!binding) {
          this.handleTransportFailure(
            workerRuntimeError(
              'Script worker called a tool its evaluation did not bind'
            )
          );
          return;
        }
        // The worker's kernel owns the outstanding-call and in-flight input
        // budgets; the host dispatches what it admitted.
        this.trackDispatch(this.dispatchToolCall(frame, binding, active));
        return;
      }
      case 'held':
        if (!active.startedFrameReceived) {
          this.handleTransportFailure(
            workerRuntimeError(
              'Script worker reported held results before starting its evaluation'
            )
          );
          return;
        }
        // Taken bytes only grow, never past what was sent, and a worker
        // cannot hold more than it has taken.
        if (
          frame.taken < this.heldTaken ||
          frame.taken > this.heldSent ||
          frame.bytes > frame.taken
        ) {
          this.handleTransportFailure(
            workerRuntimeError(
              'Script worker reported held results out of range'
            )
          );
          return;
        }
        this.heldTaken = frame.taken;
        this.heldBytes = frame.bytes;
        return;
      case 'content':
        this.dispatchOutputEvent(
          active,
          'Script worker emitted content before starting its evaluation',
          'Script worker emitted content after evaluation was fenced',
          () => active.request.onContent?.(frame.content, frame.textCallId)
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
      case 'oracle':
        if (!active.request.dryRun) {
          this.handleTransportFailure(
            workerRuntimeError(
              'Script worker sent an oracle record outside a dry run'
            )
          );
          return;
        }
        this.dispatchOutputEvent(
          active,
          'Script worker sent an oracle record before starting its evaluation',
          'Script worker sent an oracle record after evaluation was fenced',
          () => active.request.onOracle?.(frame.record)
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
          true
        );
        this.terminalFrameReceived = true;
        this.acceptingToolCalls = false;
        this.acceptingContent = false;
        // exit() settles the evaluation while its program may still be
        // running in the worker, so that worker takes no other.
        this.retire();
        this.evaluationAbortController?.abort();
        void this.settleAfterDispatches(
          active,
          () => active.result.resolve(),
          this.activeContentDispatches
        );
        return;
      // Handed over as it arrives, so every claim is in before the terminal
      // frame settles the evaluation. The guest claims a background launch
      // once, after the frame that made the call and before its terminal one.
      case 'task_claimed':
        if (!active.startedFrameReceived) {
          this.handleTransportFailure(
            workerRuntimeError(
              'Script worker claimed a Task before starting its evaluation'
            )
          );
          return;
        }
        if (active.request.onTaskClaimed?.(frame.toolUseId) !== true) {
          this.handleTransportFailure(
            workerRuntimeError(
              'Script worker claimed a call that is not an unclaimed background Task'
            )
          );
        }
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
        void this.settleAfterDispatches(active, () => active.result.resolve());
        return;
      case 'error': {
        const error = deserializeWorkerError(frame.error);
        this.terminalFrameReceived = true;
        // A failed evaluation may leave its worker unlike the one that
        // started it (a heap it filled, a budget it hit), so it serves no other.
        this.retire();
        this.acceptingToolCalls = false;
        this.acceptingContent = false;
        // The runtime reports its own failures this way, and may exit right
        // after, so a worker that sent one is never released.
        if (frame.error.origin === 'runtime') this.fenceTransport(error);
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
    this.trackDispatch(dispatch() ?? Promise.resolve(), true);
  }

  private async dispatchToolCall(
    frame: Extract<ReplWorkerOutboundFrame, { type: 'tool_call' }>,
    binding: ReplToolBinding,
    active: ActiveEvaluation
  ): Promise<void> {
    const { request } = active;
    const queued = attributedCall(frame, binding, request.sites);
    const { seen: _seen, ...call } = queued;
    const refused = (error: unknown): ReplToolReply => ({
      isError: true,
      payload: encodePayload(
        error instanceof Error ? error.message : String(error)
      ),
      sent: () => request.onToolCallRefused?.(call),
    });
    let reply: ReplToolReply | undefined;
    try {
      request.onToolCallQueued?.(queued);
    } catch (error) {
      reply = refused(error);
    }
    const signal = this.getDispatchAbortSignal(request);
    const settle = async () => {
      if (reply === undefined) {
        try {
          if (signal.aborted) {
            throw new ToolAbortError();
          }
          reply = await request.onToolCall({ abortSignal: signal, ...call });
        } catch (error) {
          reply = refused(error);
        }
      }
      await this.sendToolResult(frame.toolUseId, reply);
    };
    // The limiter slot is held until the result is queued on stdin within
    // STDIN_UNSENT_MAX_BYTES. The worker stops reading stdin at its
    // queued-results bound, so results past both bounds wait in the tools
    // behind the limiter, one per slot, instead of in this process's
    // writable queue.
    await (call.toolName === TOOL_LLM_ID_TASK
      ? settle()
      : this.toolCallLimiter.run(settle));
  }

  private async sendToolResult(
    toolUseId: string,
    reply: ReplToolReply
  ): Promise<void> {
    if (this.transportFenced || this.transportFailure) {
      return;
    }
    // Charged and enqueued in one step, so the charge order is the wire
    // order and the figure sent is the one every other worker's later charge
    // will count this result in.
    let heldElsewhere = 0;
    for (const worker of ReplWorkerProcessClient.live) {
      if (worker !== this) heldElsewhere += worker.heldFigure();
    }
    this.heldSent += reply.payload.heldBytes;
    try {
      // `sent` runs once the frame is queued on stdin, where the worker can
      // already read it: a wait for the drain past the stdin bound holds
      // the limiter slot, not the fingerprint a text() echoing this result
      // is checked against.
      await this.write(
        encodeToolResultFrame(
          { toolUseId, isError: reply.isError, heldElsewhere },
          reply.payload
        ),
        () => reply.sent?.()
      );
    } catch (error) {
      // A pipe that closed under an abort, or after a failure, is reported
      // by the event that closed it.
      if (
        this.transportFenced ||
        this.transportFailure ||
        this.disposalReason
      ) {
        return;
      }
      throw error;
    }
  }

  private sendFrame(
    frame: Exclude<ReplWorkerInboundFrame, { type: 'tool_result' }>
  ): Promise<void> {
    return this.write(encodeFrame(frame));
  }

  /**
   * Frames leave one at a time; `queued` runs when the frame is stdin's.
   * Once stdin holds more than STDIN_UNSENT_MAX_BYTES the pipe has not
   * taken, the next frame waits for the drain, so a worker that has stopped
   * reading stdin holds the writer rather than growing its queue past that
   * bound.
   */
  private write(buffers: Buffer[], queued?: () => void): Promise<void> {
    const written = this.writes.then(() => this.writeFrame(buffers, queued));
    this.writes = written.catch(() => {});
    return written;
  }

  private async writeFrame(
    buffers: Buffer[],
    queued?: () => void
  ): Promise<void> {
    const stdin = this.child.stdin as Writable | null;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw workerRuntimeError('Script worker stdin is unavailable');
    }
    stdin.cork();
    let taken = true;
    let bytes = 0;
    for (const buffer of buffers) {
      taken = stdin.write(buffer) && taken;
      bytes += buffer.length;
    }
    stdin.uncork();
    queued?.();
    if (taken) return;
    this.stdinUnsentBytes += bytes;
    if (this.stdinUnsentBytes > STDIN_UNSENT_MAX_BYTES) {
      await stdinDrained(stdin);
    }
  }

  private handleTransportFailure(error: Error): void {
    this.retire();
    // A result already received stands: only an evaluation still waiting
    // for its terminal frame fails with the transport.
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
   * The end of a pipe to the worker. A worker exit normally closes its pipes
   * before Bun emits the child `exit` event, so while a caller waits on the
   * worker the end stays provisional for one bounded exit grace, and the
   * process code, signal, and stderr diagnostic can remain the primary error.
   * A worker that is exiting or stopped already retired.
   */
  private observeTransportEnd(
    error: Error,
    eventType: 'control_end' | 'control_close' | 'control_error' | 'stdin_close'
  ): void {
    if (
      this.pendingControlFailure ||
      this.transportFailure ||
      this.exited ||
      this.disposalReason
    ) {
      return;
    }
    if (!this.awaited) {
      this.handleTransportFailure(error);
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
    this.retire();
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

  private trackDispatch(dispatch: Promise<void>, isContent = false): void {
    this.activeDispatches.add(dispatch);
    if (isContent) this.activeContentDispatches.add(dispatch);
    const finish = () => {
      this.activeDispatches.delete(dispatch);
      this.activeContentDispatches.delete(dispatch);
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
    // Whatever an unreleased evaluation held lives until the process does,
    // so its charge leaves here, on every exit path.
    ReplWorkerProcessClient.live.delete(this);
    this.registration.unregister();
    this.retire();
    this.resolveExit();
    return true;
  }
}

/**
 * Startup awaits the binary and sandbox policy before it spawns. A scope
 * that disposed or changed cwd meanwhile must cancel: continuing would select
 * the replacement cwd's sandbox for a stale cwd, or fail on the disposed
 * scope and hide Script until a later start succeeds. Outside a scope startup
 * is always current.
 */
export function captureStartupGeneration(): () => boolean {
  const captured = getAgentRuntimeScope()?.captureWorkingDirectoryGeneration();
  return () => captured?.() ?? true;
}

/** Excludes extraction, sandbox setup, transpilation, and failure cleanup. */
function recordStartupLatency(
  spawnedAt: number,
  source: 'prewarm' | 'script' | 'oracle',
  outcome: 'success' | 'error' | 'cancelled'
): void {
  Metrics.recordHistogram(
    Metric.CLI_SCRIPT_WORKER_STARTUP_LATENCY,
    performance.now() - spawnedAt,
    { os: process.platform, arch: process.arch, source, outcome }
  );
}

/** The identity a launch for this session and cwd has under the policy published now. */
export function launchIdentity(sessionId: string, cwd: string): LaunchIdentity {
  const resolved = path.resolve(cwd);
  const env = createWorkerEnvironment(getAgentProcessHost().env());
  const key = JSON.stringify([
    sessionId,
    resolved,
    getSandboxService().launchGeneration,
    Object.entries(env).toSorted(),
  ]);
  return { key, sessionId, cwd: resolved, env };
}

/**
 * The identity a launch for this session and cwd has once the sandbox has
 * initialized: an initialization in flight publishes the policy a worker
 * started now launches under. A failed initialization leaves the sandbox
 * failing closed, which the launch reports as it wraps the worker. Rejects
 * with a {@link ToolAbortError} once `isCurrent` says the scope moved on,
 * whose services the identity must not be read from.
 */
export async function settledLaunchIdentity(
  sessionId: string,
  cwd: string,
  isCurrent = captureStartupGeneration()
): Promise<LaunchIdentity> {
  if (!isCurrent()) throw new ToolAbortError();
  await getSandboxService()
    .waitForInitialization()
    .catch(() => {});
  if (!isCurrent()) throw new ToolAbortError();
  return launchIdentity(sessionId, cwd);
}

/**
 * Spawn the isolated native worker for `identity` under the sandbox policy
 * published as it is prepared. A reinitialization since the identity was
 * read moves the policy past the generation in its key, so a worker launched
 * then serves no later caller.
 */
export async function spawnReplWorkerClient(
  { key, sessionId, cwd, env }: LaunchIdentity,
  source: 'prewarm' | 'script' | 'oracle'
): Promise<LaunchedWorker> {
  const isCurrent = captureStartupGeneration();
  const assertCurrent = () => {
    if (!isCurrent()) throw new ToolAbortError();
  };
  // Daemon (Hackbot ADR-0003): an airgapped session's worker runs under
  // bubblewrap, not the sandbox service. Decided by the session for every
  // source: the pool keys workers by session, so a prewarmed worker serves
  // that session's Script calls.
  const airgapped = isHackbotAirgapSession();
  let client: ReplWorkerProcessClient | undefined;
  let spawnedAt: number | undefined;
  try {
    const binary = await ensureScriptRuntimeBinary();
    assertCurrent();
    const airgap = airgapped ? airgapWorkerDescriptor(binary, cwd) : undefined;
    const descriptor: SandboxLaunch = airgap
      ? {
          file: airgap.argv[0],
          args: airgap.argv.slice(1),
          cwd,
          env: { ...env, ...airgap.env },
          windowsVerbatimArguments: false,
        }
      : await getSandboxService().prepareLaunch({
          file: binary,
          args: [],
          cwd,
          env,
        });
    try {
      assertCurrent();
    } catch (error) {
      descriptor.release?.();
      throw error;
    }
    const tracker = getProcessTracker();
    const workload = wrapWorkloadCommand(descriptor.file, descriptor.args);
    spawnedAt = performance.now();
    const child = spawn(workload.command, workload.args, {
      cwd,
      detached: process.platform !== 'win32',
      env: createWorkerEnvironment(descriptor.env),
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (descriptor.release) {
      child.once('exit', descriptor.release);
      child.once('error', descriptor.release);
    }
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
    client = new ReplWorkerProcessClient({ child, tracker, sessionId, cwd });
    assertCurrent();
    await client.waitUntilReady();
    assertCurrent();
    recordStartupLatency(spawnedAt, source, 'success');
    return { key, client };
  } catch (error) {
    // A scope that moved on cancelled this startup, whatever its worker
    // reported while the scope's services tore it down.
    const cancelled = !isCurrent();
    if (spawnedAt !== undefined) {
      recordStartupLatency(
        spawnedAt,
        source,
        cancelled ? 'cancelled' : 'error'
      );
    }
    await client?.kill();
    if (cancelled) throw new ToolAbortError();
    // A stale binary is named up front: the fix is the user's, not a retry.
    const mismatch = staleRuntimeMismatch(error);
    const stale = mismatch ? ` ${mismatch.message}` : '';
    const failure = new ScriptRunError(
      airgapped
        ? `Script worker could not start under hackbot-airgap: ${error instanceof Error ? error.message : String(error)}. Use direct tools instead.`
        : `Script worker could not start.${stale} Use direct tools instead.`,
      ScriptFailureCategory.WorkerStartup,
      { cause: error }
    );
    const diagnostic = getReplWorkerExitDiagnostic(error);
    if (diagnostic) workerExitDiagnostics.set(failure, diagnostic);
    throw failure;
  }
}

/** Evaluate on `client`, transpiling a real run's program; a dry run's code arrives instrumented. */
export function evaluateTranspiled(
  client: ReplWorkerProcessClient,
  request: ReplWorkerEvaluationRequest
): ReplWorkerEvaluation {
  if (request.dryRun) return client.evaluate(request);
  const script = new ScriptTranspiler().transpile(
    request.code,
    request.bindings
  );
  const evaluation = client.evaluate({
    ...request,
    code: script.code,
    sites: script.sites,
  });
  const result = evaluation.result.catch((error: unknown) => {
    throw withFailingStatement(error, script);
  });
  return { started: evaluation.started, result };
}
