import { constants as osConstants } from 'node:os';

import { ROOT_CONTEXT, SpanStatusCode } from '@opentelemetry/api';

import { OperationCanceledError } from '@factory/daemon-sdk';
import {
  getSentryAdapter,
  logError,
  logException,
  logWarn,
} from '@factory/logging';
import {
  getStartupTraceRecorder,
  SpanAttribute,
  SpanName,
} from '@factory/logging/tracing/startup';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import { isTimeoutError, withTimeout } from '@factory/utils/function';

import { flushCustomModelUsage } from '@/llm-proxy/customModelUsage';
import { MCP_SERVER_TEARDOWN_BOUND_MS } from '@/mcp/constants';
import {
  getAgentRuntimeScope,
  runOutsideAgentRuntimeScope,
} from '@/runtime/agent/AgentRuntimeScope';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import {
  ExitDestination,
  ExitEnvelopeKind,
} from '@/services/exitCourier/enums';
import type { McpService } from '@/services/mcp/McpService';
import {
  CUSTOM_MODEL_USAGE_FLUSH_TIMEOUT_MS,
  SHUTDOWN_HOOK_PRIORITY,
} from '@/utils/constants';
import {
  ExitStage,
  ShutdownReason,
  ShutdownSignal,
  ShutdownPhase,
  ShutdownOutcome,
  ShutdownTrigger,
} from '@/utils/enums';
import { drainStdio } from '@/utils/stdioDrain';
import { type ShutdownContext } from '@/utils/types';

import type { Attributes, Context } from '@opentelemetry/api';

const MCP_CLEANUP_TIMEOUT_BUFFER_MS = 2000;
const SHUTDOWN_HOOK_TIMEOUT_MS = 10000;
/**
 * Total core shutdown budget, including the final Factory export. Earlier
 * work shares a shorter deadline so a stalled drain cannot starve that export.
 */
const CORE_SHUTDOWN_STEPS_BUDGET_MS = 1_000;
const FINAL_FACTORY_EXPORT_RESERVE_MS = 250;
/**
 * How long the shutdown step may wait for a startup cohort still resolving
 * at exit, and how much of the steps' deadline that wait leaves the flushes,
 * both measured once, when the step starts. The wait is best effort.
 */
const STARTUP_COHORT_WAIT_MS = 100;
/**
 * How long a demanded exit keeps waiting for a reader to take the remaining
 * output. Matches the TUI's own forced-exit timer.
 */
const TERMINATION_DRAIN_GRACE_MS = 2_000;
/**
 * A handed-off exit's schedule, in ms from its trigger. Owner steps and
 * teardown only wait on other parties, so they get whatever the local
 * handoff (telemetry into the spool, sealing it, spawning the courier) does
 * not need. One fixed schedule, so the slowest exit is the schedule itself,
 * whatever was running.
 */
const EXIT_STAGE_ENDS_MS: Readonly<Record<ExitStage, number>> = {
  [ExitStage.Trigger]: 0,
  [ExitStage.OwnerSteps]: 20,
  [ExitStage.Teardown]: 28,
  [ExitStage.Handoff]: 48,
  // Past the deadline: a turn cut off here leaves its in-flight tool to
  // re-run on resume, so it gets what the 100ms target leaves after process
  // teardown, which is slowest on Windows (about 30ms).
  [ExitStage.TurnCancellation]: 70,
};
/** The final Factory export's share of the handoff stage. */
const HANDOFF_FINAL_EXPORT_RESERVE_MS = 5;
/**
 * When a handed-off exit stops waiting on anything but deferred work. Every
 * stage ends earlier; this catches a step that never yields to its stage.
 * The shell gets its prompt back only after `process.exit` runs its exit
 * listeners and the kernel frees the process's memory (about 4ms per 100MB
 * of RSS, 15-20ms for a typical TUI), so the deadline leaves room for both
 * inside the 100ms target.
 */
const EXIT_DEADLINE_MS = 52;

/** The exit code a process stopped by `signal` reports (128 + signal number). */
export function getSignalExitCode(signal: NodeJS.Signals): number {
  return 128 + (osConstants.signals[signal] ?? 0);
}

type ShutdownHookEntry = {
  hook: (context: ShutdownContext) => Promise<void>;
  priority: number;
  /**
   * Per-hook wait budget. When set, grows the global hook-chain race to
   * accommodate hooks that legitimately need more than the default (e.g. the
   * auto-update drain). Hooks still bound their own waits internally; this
   * only prevents the coordinator's safety net from cutting them short.
   */
  timeoutMs?: number;
  order: number;
};

type ShutdownHookOptions = {
  priority?: number;
  timeoutMs?: number;
};

/** Monotonic (`performance.now()`) milliseconds. */
type ExitPhaseTiming = { phase: ShutdownPhase; startMs: number; endMs: number };

type ExitTimeline = {
  trigger: ShutdownTrigger;
  /** The signal whose exit request started the exit, when nothing marked a trigger first. */
  signal?: ShutdownSignal;
  startMs: number;
  phases: ExitPhaseTiming[];
};

function monotonicToRecorderUnixMs(monotonicMs: number): number {
  return getStartupTraceRecorder().monotonicToUnixMs(monotonicMs);
}

/**
 * The coordinator sits on every exit path through `exitWithCode`, so the
 * router evaluates it before any command dispatches. What it flushes is the
 * heaviest module weight in the CLI (MCP, the LLM clients, the telemetry
 * pipelines) and is needed only once the process is already leaving, so those
 * modules load here rather than with the coordinator: a process with anything
 * to flush evaluated them long ago and resolves them from the module cache.
 */
async function importShutdownCollaborators() {
  const [
    { getMcpServiceIfCreated },
    { endOpenTurnSpans },
    { CustomerMetrics },
    { GenAiMetrics },
    { flushProductMetrics, shutdownProductMetrics },
    { endCliExecTrace, getCliExecTraceContext },
    { cleanupAgentBrowserDaemons },
    { cleanupOldFiles },
    { CliTelemetryClient },
    { ensureStartupRootClosedForShutdown },
    { OtelTracing },
    { openExitSpool },
    { closeFileWatchers },
  ] = await Promise.all([
    import('@/services/mcp/McpService'),
    import('@/telemetry/agent/AgentTelemetry'),
    import('@/telemetry/customer/CustomerMetrics'),
    import('@/telemetry/genai/GenAiMetrics'),
    import('@/telemetry/product/productMetrics'),
    import('@/telemetry/system/CliExecTrace'),
    import('@/utils/agentBrowserCleanup'),
    import('@/utils/cleanupOldFiles'),
    import('@/utils/cliTelemetryClient'),
    import('@/utils/startupLatency'),
    import('@factory/logging/tracing'),
    import('@/services/exitCourier/ExitSpool'),
    import('@factory/runtime/settings'),
  ]);
  return {
    getMcpServiceIfCreated,
    endOpenTurnSpans,
    CustomerMetrics,
    GenAiMetrics,
    flushProductMetrics,
    shutdownProductMetrics,
    endCliExecTrace,
    getCliExecTraceContext,
    cleanupAgentBrowserDaemons,
    cleanupOldFiles,
    CliTelemetryClient,
    ensureStartupRootClosedForShutdown,
    OtelTracing,
    openExitSpool,
    closeFileWatchers,
  };
}

type ShutdownCollaborators = Awaited<
  ReturnType<typeof importShutdownCollaborators>
>;

let collaboratorsPromise: Promise<ShutdownCollaborators> | undefined;

/** One import per process; every shutdown span and step awaits the same load. */
function loadShutdownCollaborators(): Promise<ShutdownCollaborators> {
  collaboratorsPromise ??= importShutdownCollaborators();
  return collaboratorsPromise;
}

/** Telemetry failures cannot skip or replay shutdown work. */
async function traceShutdown({
  name = SpanName.CLI_SHUTDOWN_PHASE,
  attributes,
  parentContext,
  startTime,
  run,
}: {
  name?: SpanName;
  attributes?: Attributes;
  parentContext?: Context;
  /** Epoch ms of a start that precedes this call. */
  startTime?: number;
  run: () => Promise<ShutdownOutcome>;
}): Promise<void> {
  let work: Promise<ShutdownOutcome> | undefined;
  const runOnce = (): Promise<ShutdownOutcome> => {
    work ??= Promise.resolve().then(run);
    return work;
  };
  try {
    const { OtelTracing } = await loadShutdownCollaborators();
    await OtelTracing.trace(
      name,
      async (span) => {
        let outcome = ShutdownOutcome.Error;
        try {
          outcome = await runOnce();
        } finally {
          try {
            span.setAttributes({
              [SpanAttribute.FACTORY_CLI_SHUTDOWN_OUTCOME]: outcome,
            });
            if (outcome !== ShutdownOutcome.Success) {
              span.setStatus({ code: SpanStatusCode.ERROR });
            }
          } catch (error) {
            logException(
              error,
              '[ShutdownCoordinator] Shutdown trace annotation failed'
            );
          }
        }
      },
      {
        attributes,
        parentContext,
        startTime,
        sanitizeErrors: true,
        clock: () => monotonicToRecorderUnixMs(performance.now()),
      }
    );
  } catch (error) {
    // Propagate work failures to their existing owner, rather than reporting
    // them a second time as telemetry failures.
    if (work) await work;
    logException(error, '[ShutdownCoordinator] Shutdown tracing failed');
    await runOnce();
  }
}

/**
 * Owner phases mark when an owner's step returned, not whether it succeeded
 * (Ctrl+C closes them in `finally`), so they carry no outcome. Telemetry
 * failures cannot skip shutdown work.
 */
function recordExitPhases(
  tracing: ShutdownCollaborators['OtelTracing'],
  phases: readonly ExitPhaseTiming[]
): void {
  try {
    for (const { phase, startMs, endMs } of phases) {
      tracing.recordCompletedSpan(SpanName.CLI_SHUTDOWN_PHASE, {
        startTime: monotonicToRecorderUnixMs(startMs),
        endTime: monotonicToRecorderUnixMs(endMs),
        attributes: { [SpanAttribute.FACTORY_CLI_SHUTDOWN_PHASE]: phase },
      });
    }
  } catch (error) {
    logException(error, '[ShutdownCoordinator] Exit phase tracing failed');
  }
}

/**
 * Servers close in parallel, so one teardown bound covers them all. Each
 * close releases its server before the first await, so abandoning the wait
 * cannot leak one: exiting releases whatever is left. `stageTimeoutMs`
 * replaces the budget in a handed-off exit.
 */
async function cleanupMcpWithTimeout(
  mcpService: McpService | null,
  stageTimeoutMs: number | undefined
): Promise<ShutdownOutcome> {
  if (!mcpService) {
    return ShutdownOutcome.Success;
  }

  const cleanupTimeoutMs =
    stageTimeoutMs ??
    MCP_SERVER_TEARDOWN_BOUND_MS + MCP_CLEANUP_TIMEOUT_BUFFER_MS;

  const cleanupPromise = Promise.resolve()
    .then(() => mcpService.cleanup())
    .then(
      () => ShutdownOutcome.Success,
      (error) => {
        logError('[ShutdownCoordinator] MCP cleanup failed', { error });
        return ShutdownOutcome.Error;
      }
    );

  const timeoutPromise = new Promise<ShutdownOutcome.Timeout>((resolve) => {
    const timeoutId = setTimeout(
      () => resolve(ShutdownOutcome.Timeout),
      cleanupTimeoutMs
    );
    timeoutId.unref?.();
  });

  const result = await Promise.race([cleanupPromise, timeoutPromise]);

  if (
    result === ShutdownOutcome.Timeout &&
    stageTimeoutMs === undefined &&
    process.env.FACTORY_ENV !== 'production'
  ) {
    logError('MCP cleanup timed out', { timeout: cleanupTimeoutMs });
  }
  return result;
}

async function runCoreShutdownStep(
  name: ShutdownPhase | undefined,
  deadline: number,
  step: () => Promise<void>
): Promise<void> {
  const run = async (): Promise<ShutdownOutcome> => {
    const timeoutMs = Math.max(0, deadline - Date.now());
    // Attach the failure handler before racing so a step that rejects after
    // its deadline cannot surface as an unhandled rejection.
    const stepPromise = Promise.resolve()
      .then(step)
      .then(
        () => ShutdownOutcome.Success,
        (error) => {
          logError('[ShutdownCoordinator] Core shutdown step failed', {
            name,
            error,
          });
          return ShutdownOutcome.Error;
        }
      );

    try {
      return await withTimeout(stepPromise, timeoutMs);
    } catch (error) {
      if (isTimeoutError(error)) {
        if (process.env.FACTORY_ENV !== 'production') {
          logError('[ShutdownCoordinator] Core shutdown step timed out', {
            name,
            timeout: timeoutMs,
          });
        }
        return ShutdownOutcome.Timeout;
      }
      throw error;
    }
  };
  if (name === undefined) {
    await run();
  } else {
    await traceShutdown({
      attributes: { [SpanAttribute.FACTORY_CLI_SHUTDOWN_PHASE]: name },
      run,
    });
  }
}

/** How a process whose exit code is known only at its end concludes it. */
interface ExitConclusion {
  /** Read once deferred work has settled; a read, so it cannot fail. */
  code(): number;
  /** Explains the code. Failing here changes neither the code nor the exit. */
  say(): void;
}

class ShutdownCoordinator {
  private hooks = new Map<string, ShutdownHookEntry>();

  private nextHookOrder = 0;

  private shutdownPromise: Promise<void> | null = null;

  private shutdownExitCode = 0;

  private handlersRegistered = false;

  private signalsReportExitCode = false;

  private handsOffExitWork = false;

  /** Resolved once a demand to stop has been recorded; never reset. */
  private readonly terminationDemanded = Promise.withResolvers<void>();

  private readonly exiting = new AbortController();

  private exitTimeline: ExitTimeline | undefined;

  private exitPhaseBoundaryMs = 0;

  /** Restores the shell's terminal modes before a handed-off exit. */
  private restoreTerminal: (() => void) | undefined;

  /** Takes the UI off the screen before `restoreTerminal`. */
  private leaveUi: (() => void) | undefined;

  /** Monotonic start of a handed-off exit's schedule, once one started. */
  private exitScheduleStartMs: number | undefined;

  private readonly deferredExitWork = new Set<Promise<void>>();

  private ownerSteps: Promise<void> = Promise.resolve();

  private turnCancellation: Promise<void> = Promise.resolve();

  private exitPromise: Promise<void> | undefined;

  private conclusion: ExitConclusion | undefined;

  /** `name` is a stable code-defined identifier, never user content or a command. */
  registerHook(
    name: string,
    hook: (context: ShutdownContext) => Promise<void>,
    options: ShutdownHookOptions = {}
  ): void {
    const existing = this.hooks.get(name);
    if (existing) {
      logError('[ShutdownCoordinator] Duplicate hook registration', {
        name,
      });
    }

    const order = existing?.order ?? this.nextHookOrder;
    if (!existing) {
      this.nextHookOrder += 1;
    }

    this.hooks.set(name, {
      hook,
      priority: options.priority ?? SHUTDOWN_HOOK_PRIORITY.Default,
      timeoutMs: options.timeoutMs,
      order,
    });
  }

  /**
   * From now on a signal exits with 128 + its number instead of 0, so a
   * caller that reads the exit code can tell an interrupted run from a
   * finished one. The first exit request carries the code, so no later
   * request or failing hook can replace it. Returns the undo, for a caller
   * that reports signals only while it waits on something.
   */
  useSignalExitCodes(): () => void {
    this.signalsReportExitCode = true;
    return () => {
      this.signalsReportExitCode = false;
    };
  }

  /**
   * From now on an exit hands what it still owes (telemetry exports,
   * unacknowledged cloud sync, child processes still running) to a detached
   * courier instead of waiting on it, and runs on the fixed schedule in
   * `EXIT_STAGE_ENDS_MS`, so the process exits within `EXIT_DEADLINE_MS` of
   * its trigger. `restoreTerminal` runs right before every such exit, since
   * one that reaches the deadline may never have unmounted the UI.
   */
  useExitHandoff({ restoreTerminal }: { restoreTerminal: () => void }): void {
    this.handsOffExitWork = true;
    this.restoreTerminal = restoreTerminal;
  }

  /**
   * From now on `leaveUi` runs right before `restoreTerminal` on every
   * handed-off exit, so an exit that skipped the UI's own quit (a signal, the
   * deadline) still stops it drawing and leaves its exit notice on the main
   * screen. It must do nothing once the UI has left.
   */
  useUiExit(leaveUi: () => void): void {
    this.leaveUi = leaveUi;
  }

  /**
   * Waits on `work` until `stage` ends, then stops waiting; the work runs on
   * until the process exits. Outside a handed-off exit, waits on `work`.
   * Past its stage, takes `work`'s result only if it has already settled: a
   * zero-delay timer would wait for the next timers phase, which the exit's
   * own work can hold up for tens of milliseconds.
   */
  async withinExitStage<T>(
    stage: ExitStage,
    work: Promise<T>
  ): Promise<T | undefined> {
    if (this.exitScheduleStartMs === undefined) return await work;
    const remainingMs = this.msUntilExitStageEnds(stage);
    if (remainingMs === 0) {
      return await Promise.race([work, Promise.resolve(undefined)]);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), remainingMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Runs an exit owner's steps (interrupts, kills, mission pause) ahead of
   * teardown, so the owner can unmount the UI at once instead of rendering
   * behind them. Settles, never rejecting, when they do or their stage ends.
   */
  runOwnerSteps(steps: Promise<unknown>): Promise<void> {
    this.ownerSteps = this.withinExitStage(ExitStage.OwnerSteps, steps).then(
      () => undefined,
      (error: unknown) => {
        logException(error, '[ShutdownCoordinator] Exit owner steps failed');
      }
    );
    return this.ownerSteps;
  }

  /**
   * Aborts once this process commits to exiting: at its exit trigger, or at
   * `requestExit` when nothing marked one. Work that waits only so a later
   * turn finds things settled stops waiting then.
   */
  get exitSignal(): AbortSignal {
    return this.exiting.signal;
  }

  /**
   * What started this process's exit, once one started: the signal that did,
   * else `cli.shutdown`'s trigger. Set before `exitSignal` aborts.
   */
  get exitCause(): ShutdownTrigger | ShutdownSignal | undefined {
    return this.exitTimeline?.signal ?? this.exitTimeline?.trigger;
  }

  /** Settles once the owner's steps have, at once when no owner ran any. */
  waitForOwnerSteps(): Promise<void> {
    return this.ownerSteps;
  }

  /**
   * Holds the exit, until the turn-cancellation stage ends, for the turn
   * the exit interrupted to record that cancellation.
   */
  holdForTurnCancellation(interrupted: Promise<unknown>): void {
    this.turnCancellation = this.withinExitStage(
      ExitStage.TurnCancellation,
      interrupted
    ).then(
      () => undefined,
      () => undefined
    );
    this.deferExit(this.turnCancellation);
  }

  /**
   * Settles once the exit's turn cancellation has, or its stage ended; at
   * once when the exit stopped no turn. Ending the host of an in-process
   * turn before then would leave the turn to freeze as still running.
   */
  waitForTurnCancellation(): Promise<void> {
    return this.turnCancellation;
  }

  /**
   * Holds the exit until `work` settles, past every stage and the exit
   * deadline. Only for work whose interruption corrupts state or breaks a
   * promise made to the user; its owner bounds it, with `withinExitStage`
   * when it should not outlast a stage.
   */
  deferExit(work: Promise<unknown>): void {
    const settled = work.then(
      () => undefined,
      () => undefined
    );
    this.deferredExitWork.add(settled);
    void settled.finally(() => this.deferredExitWork.delete(settled));
  }

  private msUntilExitStageEnds(stage: ExitStage): number {
    const startMs = this.exitScheduleStartMs ?? performance.now();
    return Math.max(0, startMs + EXIT_STAGE_ENDS_MS[stage] - performance.now());
  }

  private startExitSchedule(startMs: number): void {
    if (!this.handsOffExitWork || this.exitScheduleStartMs !== undefined) {
      return;
    }
    this.exitScheduleStartMs = startMs;
    void loadShutdownCollaborators()
      .then(({ closeFileWatchers }) => closeFileWatchers())
      .catch((error: unknown) => {
        logException(
          error,
          '[ShutdownCoordinator] Closing file watchers failed'
        );
      });
    setTimeout(
      () => {
        if (this.exitPromise) return;
        logWarn('[ShutdownCoordinator] Exit deadline reached', {
          timeout: EXIT_DEADLINE_MS,
        });
        void this.finishExit();
      },
      Math.max(0, startMs + EXIT_DEADLINE_MS - performance.now())
    );
  }

  /**
   * Points every network flush at the exit spool, so the flushes below
   * complete as local appends.
   */
  private openExitHandoff({
    openExitSpool,
    CliTelemetryClient,
  }: ShutdownCollaborators): void {
    if (!this.handsOffExitWork) return;
    const spool = openExitSpool();
    try {
      CliTelemetryClient.getInstance().divertWebEvents((body) => {
        spool.append({
          kind: ExitEnvelopeKind.Http,
          destination: ExitDestination.FactoryEvents,
          bodyBase64: Buffer.from(body).toString('base64'),
        });
      });
    } catch (error) {
      logException(error, '[ShutdownCoordinator] Web event handoff failed');
    }
  }

  registerSignalHandlers(): void {
    if (this.handlersRegistered) return;
    this.handlersRegistered = true;

    process.on('SIGINT', () => {
      void this.requestExit({
        reason: ShutdownReason.PromptInputExit,
        exitCode: this.exitCodeForSignal(ShutdownSignal.SIGINT),
        signal: ShutdownSignal.SIGINT,
      });
    });

    // Unhandled, Windows Ctrl+Break (SIGBREAK) terminates the process
    // outright, skipping hooks such as the update drain. Elsewhere it is
    // never delivered.
    for (const signal of [
      ShutdownSignal.SIGTERM,
      ShutdownSignal.SIGHUP,
      ShutdownSignal.SIGBREAK,
    ]) {
      process.on(signal, () => {
        void this.requestExit({
          reason: ShutdownReason.Other,
          exitCode: this.exitCodeForSignal(signal),
          signal,
        });
      });
    }
  }

  private exitCodeForSignal(signal: ShutdownSignal): number {
    return this.signalsReportExitCode ? getSignalExitCode(signal) : 0;
  }

  /**
   * Publishes `code` as the process outcome without starting shutdown, so a
   * crash handler that fires before `requestExit` can tell a selected
   * success from an unfinished run.
   */
  publishExitCode(code: number): void {
    process.exitCode = code;
  }

  /**
   * Records a demand to stop: an OS signal, or an owner that has given up on
   * graceful teardown. Ordinary exits drain stdio without bound; a demand
   * bounds that drain to a grace period, so a reader that never drains the
   * pipe cannot pin the process. Repeated demands do not shorten it.
   */
  requestTermination(): void {
    this.terminationDemanded.resolve();
  }

  /**
   * Ends every exit of this process with `conclusion`'s code, and reaches that
   * end even when teardown or the output after it fails. An exit that has
   * already begun keeps the code it began with.
   */
  concludeExitWith(conclusion: ExitConclusion): void {
    if (!this.exiting.signal.aborted) this.conclusion = conclusion;
  }

  /**
   * Ends the process after a second fatal error: at once with 1, unless its
   * exit is concluded, which it then joins, bounding only its wait for a
   * reader.
   */
  abandonExit(): Promise<void> {
    if (!this.conclusion) return process.exit(1);
    this.requestTermination();
    return this.requestExit({ reason: ShutdownReason.Other, exitCode: 1 });
  }

  /**
   * Starts the exit clock that `cli.shutdown` is rooted at. The first trigger
   * wins, so a signal or exit request arriving later cannot restart it.
   * `atMs` (monotonic) backdates a trigger whose owner committed to exit only
   * after preliminary checks.
   */
  markExitTriggered(
    trigger: ShutdownTrigger,
    atMs: number = performance.now()
  ): void {
    const first = !this.exitTimeline && !this.shutdownPromise;
    if (first) {
      this.exitTimeline = { trigger, startMs: atMs, phases: [] };
      this.exitPhaseBoundaryMs = atMs;
    }
    this.exiting.abort();
    if (!first) return;
    this.startExitSchedule(atMs);
    // The owner's own teardown runs before `requestExit`; loading what
    // shutdown needs meanwhile takes the import off the exit path.
    void loadShutdownCollaborators().catch(() => undefined);
  }

  /**
   * Attributes the time since the trigger or the previous phase to `phase`,
   * so the steps an owner runs before `requestExit` tile the exit with no
   * gaps. A no-op without a trigger or once shutdown has started.
   */
  endExitPhase(phase: ShutdownPhase): void {
    if (!this.exitTimeline || this.shutdownPromise) return;
    const endMs = performance.now();
    this.exitTimeline.phases.push({
      phase,
      startMs: this.exitPhaseBoundaryMs,
      endMs,
    });
    this.exitPhaseBoundaryMs = endMs;
  }

  private async drainStdioUntilTerminated(): Promise<void> {
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const abandoned = this.terminationDemanded.promise.then(
      () =>
        new Promise<void>((resolve) => {
          graceTimer = setTimeout(resolve, TERMINATION_DRAIN_GRACE_MS);
          graceTimer.unref?.();
        })
    );
    try {
      await Promise.race([drainStdio(), abandoned]);
    } finally {
      clearTimeout(graceTimer);
    }
  }

  requestExit(context: ShutdownContext): Promise<void> {
    if (context.signal) this.requestTermination();
    if (this.shutdownPromise) {
      if (this.shutdownExitCode === 0 && context.exitCode !== 0) {
        this.shutdownExitCode = context.exitCode;
        process.exitCode = this.shutdownExitCode;
      }
      return this.shutdownPromise;
    }

    this.shutdownExitCode = context.exitCode;
    process.exitCode = this.shutdownExitCode;

    const requestedAtMs = performance.now();
    this.endExitPhase(ShutdownPhase.ExitRequest);
    this.exitTimeline ??= {
      trigger: context.signal ? ShutdownTrigger.Signal : ShutdownTrigger.Other,
      signal: context.signal,
      startMs: requestedAtMs,
      phases: [],
    };
    const timeline = this.exitTimeline;
    this.exiting.abort();
    this.startExitSchedule(timeline.startMs);

    const teardown = async (): Promise<void> => {
      const onSchedule = this.exitScheduleStartMs !== undefined;
      let shutdownDeadline: number | undefined;
      const getShutdownDeadline = (): number => {
        shutdownDeadline ??=
          Date.now() +
          (onSchedule
            ? this.msUntilExitStageEnds(ExitStage.Handoff)
            : CORE_SHUTDOWN_STEPS_BUDGET_MS);
        return shutdownDeadline;
      };
      const finalExportReserveMs = onSchedule
        ? HANDOFF_FINAL_EXPORT_RESERVE_MS
        : FINAL_FACTORY_EXPORT_RESERVE_MS;
      // Cleanup must never prevent exit: collaborators that fail to load have
      // nothing to flush, and the traced steps below run their work untraced.
      const collaborators = await loadShutdownCollaborators().catch(
        (error: unknown) => {
          logError(
            '[ShutdownCoordinator] Shutdown collaborators failed to load',
            { error }
          );
          return undefined;
        }
      );
      timeline.phases.push({
        phase: ShutdownPhase.CollaboratorsLoad,
        startMs: requestedAtMs,
        endMs: performance.now(),
      });
      if (collaborators) this.openExitHandoff(collaborators);
      try {
        await traceShutdown({
          name: SpanName.CLI_SHUTDOWN,
          parentContext:
            collaborators?.getCliExecTraceContext() ?? ROOT_CONTEXT,
          startTime: monotonicToRecorderUnixMs(timeline.startMs),
          attributes: {
            [SpanAttribute.FACTORY_CLI_SHUTDOWN_REASON]: context.reason,
            [SpanAttribute.FACTORY_CLI_SHUTDOWN_SIGNAL]: context.signal,
            [SpanAttribute.FACTORY_CLI_SHUTDOWN_TRIGGER]: timeline.trigger,
          },
          run: async () => {
            if (collaborators) {
              recordExitPhases(collaborators.OtelTracing, timeline.phases);
            }
            await traceShutdown({
              attributes: {
                [SpanAttribute.FACTORY_CLI_SHUTDOWN_PHASE]: ShutdownPhase.Hooks,
              },
              run: () =>
                this.runHooks({ ...context, exitCode: this.shutdownExitCode }),
            });
            if (collaborators) {
              await ShutdownCoordinator.runCoreShutdown(
                collaborators,
                () => getShutdownDeadline() - finalExportReserveMs,
                onSchedule
                  ? this.msUntilExitStageEnds(ExitStage.Teardown)
                  : undefined
              );
            }
            return this.shutdownExitCode === 0
              ? ShutdownOutcome.Success
              : ShutdownOutcome.Error;
          },
        });
      } finally {
        // All joined shutdown spans must be ended before the final export.
        // Earlier work reserves part of the total deadline for this untraced flush.
        if (collaborators) {
          collaborators.endCliExecTrace(this.shutdownExitCode);
          await runCoreShutdownStep(undefined, getShutdownDeadline(), () =>
            collaborators.OtelTracing.forceFlush()
          );
        }
      }
    };
    const shutdown = async (): Promise<void> => {
      // Teardown escapes only when a logger fails inside a catch, so the escape
      // is not logged again. A concluded exit finishes regardless.
      await teardown().catch((error: unknown) => {
        if (!this.conclusion) throw error;
      });
      await this.finishExit();
    };

    // Crash handlers inherit the async context of the throwing code. A live
    // agent scope must stay current so its scoped resources (e.g. MCP child
    // processes) are cleaned up, but a disposed one would make every scoped
    // service lookup below throw and skip cleanup.
    this.shutdownPromise =
      getAgentRuntimeScope()?.isActive === false
        ? runOutsideAgentRuntimeScope(shutdown)
        : shutdown();

    return this.shutdownPromise;
  }

  /**
   * Every exit ends here: waits for deferred work, hands what is still owed
   * to the courier, waits for the command's output, then exits. Runs once,
   * whether shutdown finished or a handed-off exit reached its deadline.
   */
  private finishExit(): Promise<void> {
    this.exitPromise ??= (async () => {
      // It runs first: the terminal input quarantine is deferred work that
      // must still own the terminal's modes. It cannot reject: deferExit
      // keeps only promises that cannot reject.
      await this.settleDeferredExitWork();
      try {
        if (this.conclusion) {
          this.shutdownExitCode = this.conclusion.code();
          try {
            this.conclusion.say();
          } catch {
            // The code stands. Not logged: a logger can be what failed.
          }
        }
        if (this.handsOffExitWork) {
          try {
            this.leaveUi?.();
          } catch (error) {
            logException(error, '[ShutdownCoordinator] Leaving the UI failed');
          }
          try {
            this.restoreTerminal?.();
          } catch (error) {
            logException(
              error,
              '[ShutdownCoordinator] Terminal restore failed'
            );
          }
          try {
            const collaborators = await loadShutdownCollaborators();
            const { CliTelemetryClient, openExitSpool } = collaborators;
            // A deadline exit can get here before shutdown diverted anything.
            this.openExitHandoff(collaborators);
            try {
              // Diverted, the flush completes in place, so what was logged
              // since the teardown flush (the deadline warning, say) still
              // reaches the spool and the local log.
              await CliTelemetryClient.getInstance().forceFlush();
            } catch (error) {
              logException(
                error,
                '[ShutdownCoordinator] Final log flush failed'
              );
            }
            await openExitSpool().dispatch();
          } catch (error) {
            logException(error, '[ShutdownCoordinator] Exit handoff failed');
          }
        }
        // Shutdown work is budgeted because lost telemetry is acceptable; the
        // command's own output is not, so an ordinary exit waits for the reader
        // without bound. Only a termination demand shortens that wait.
        await this.drainStdioUntilTerminated();
        // Work deferred while the handoff and the drain ran is held for too.
        await this.settleDeferredExitWork();
      } catch (error) {
        // A concluded exit has its code; failing output cannot take it back.
        if (!this.conclusion) throw error;
        await this.settleDeferredExitWork();
      }
      process.exitCode = this.shutdownExitCode;
      process.exit(this.shutdownExitCode);
    })();
    return this.exitPromise;
  }

  /** Deferred work may defer more, e.g. a hook that starts while this waits. */
  private async settleDeferredExitWork(): Promise<void> {
    while (this.deferredExitWork.size > 0) {
      await Promise.all(this.deferredExitWork);
    }
  }

  private async runHooks(context: ShutdownContext): Promise<ShutdownOutcome> {
    const orderedHooks = Array.from(this.hooks.entries()).sort(
      ([, left], [, right]) =>
        left.priority - right.priority || left.order - right.order
    );
    const chainTimeoutMs = this.computeHookChainTimeoutMs();
    let timedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<ShutdownOutcome.Timeout>((resolve) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        resolve(ShutdownOutcome.Timeout);
      }, chainTimeoutMs);
      timeoutId.unref?.();
    });
    let outcome = ShutdownOutcome.Success;
    let activeHookTrace: Promise<void> | undefined;
    const runHook = async (
      name: string,
      entry: ShutdownHookEntry
    ): Promise<ShutdownOutcome> => {
      try {
        await entry.hook(context);
        return ShutdownOutcome.Success;
      } catch (error) {
        logException(error, '[ShutdownCoordinator] Shutdown hook failed', {
          name,
        });
        if (this.shutdownExitCode === 0) {
          this.shutdownExitCode = 1;
          process.exitCode = this.shutdownExitCode;
        }
        return ShutdownOutcome.Error;
      }
    };
    // On an exit schedule, a hook still running when teardown ends must not
    // keep the hooks after it from starting before the process exits.
    const onSchedule = this.exitScheduleStartMs !== undefined;
    const hooksPromise = (async () => {
      for (const [index, [name, entry]] of orderedHooks.entries()) {
        if (timedOut) {
          // The timed-out chain can still finish, but cannot open spans after export.
          if (onSchedule) void runHook(name, entry);
          else await runHook(name, entry);
          continue;
        }
        let hookPromise: Promise<ShutdownOutcome> | undefined;
        activeHookTrace = traceShutdown({
          name: SpanName.CLI_SHUTDOWN_HOOK,
          attributes: {
            [SpanAttribute.FACTORY_CLI_SHUTDOWN_HOOK_NAME]: name,
            [SpanAttribute.FACTORY_CLI_SHUTDOWN_HOOK_INDEX]: index,
            [SpanAttribute.FACTORY_CLI_SHUTDOWN_HOOK_PRIORITY]: entry.priority,
          },
          run: async () => {
            hookPromise = runHook(name, entry);
            return await Promise.race([hookPromise, timeoutPromise]);
          },
        });
        await activeHookTrace;
        if (timedOut && onSchedule) continue;
        // Preserve the serial hook chain even after its wait budget expires.
        const hookOutcome = await hookPromise;
        if (hookOutcome === ShutdownOutcome.Error) outcome = hookOutcome;
      }
      return outcome;
    })();

    const result = await Promise.race([hooksPromise, timeoutPromise]);
    clearTimeout(timeoutId);
    // On an exit schedule, hooks still running at the end of teardown are
    // expected, not a failure; their spans record the timeout.
    if (result === ShutdownOutcome.Timeout && !onSchedule) {
      // The timeout settles the active hook's traced wait before its parent.
      await activeHookTrace;
      logError('Shutdown hooks timed out', { timeout: chainTimeoutMs });
      if (this.shutdownExitCode === 0) {
        this.shutdownExitCode = 1;
        process.exitCode = this.shutdownExitCode;
      }
    }
    return result;
  }

  /**
   * Hooks run sequentially. On an exit schedule they share what is left of
   * teardown. Otherwise the chain budget is the sum of each declared per-hook
   * timeout plus the default safety-net budget, so:
   *   - Non-declaring hooks still share the original default as their group budget.
   *   - Declaring hooks get their exact requested budget, with headroom for
   *     their own cleanup (log/metric emission) before the chain race fires.
   */
  private computeHookChainTimeoutMs(): number {
    if (this.exitScheduleStartMs !== undefined) {
      return this.msUntilExitStageEnds(ExitStage.Teardown);
    }
    const declaredSum = Array.from(this.hooks.values()).reduce(
      (acc, entry) => acc + (entry.timeoutMs ?? 0),
      0
    );
    return declaredSum + SHUTDOWN_HOOK_TIMEOUT_MS;
  }

  private static async runCoreShutdown(
    {
      getMcpServiceIfCreated,
      endOpenTurnSpans,
      CustomerMetrics,
      GenAiMetrics,
      flushProductMetrics,
      shutdownProductMetrics,
      cleanupAgentBrowserDaemons,
      cleanupOldFiles,
      CliTelemetryClient,
      ensureStartupRootClosedForShutdown,
      OtelTracing,
    }: ShutdownCollaborators,
    getStepsDeadline: () => number,
    mcpStageTimeoutMs: number | undefined
  ): Promise<void> {
    try {
      await traceShutdown({
        attributes: {
          [SpanAttribute.FACTORY_CLI_SHUTDOWN_PHASE]: ShutdownPhase.McpCleanup,
        },
        run: () =>
          cleanupMcpWithTimeout(getMcpServiceIfCreated(), mcpStageTimeoutMs),
      });

      // Side-effect cleanup runs before any network flush: stray daemons and
      // temp files outlive the process, while telemetry loss does not. These
      // steps are local syscalls (~ms), so slow flushes can never starve them.
      await runCoreShutdownStep(
        ShutdownPhase.AgentBrowserCleanup,
        getStepsDeadline(),
        () => cleanupAgentBrowserDaemons()
      );

      await runCoreShutdownStep(
        ShutdownPhase.OldFilesCleanup,
        getStepsDeadline(),
        () => cleanupOldFiles(getFactoryHomeOperationalPath('temp'))
      );

      // Close every child before either trace provider flushes. Keep these
      // inside the shared failure boundary so a poisoned span processor cannot
      // skip local cleanup or the remaining telemetry drains.
      await runCoreShutdownStep(
        ShutdownPhase.AgentTurnClose,
        getStepsDeadline(),
        async () => {
          endOpenTurnSpans();
        }
      );
      await runCoreShutdownStep(
        ShutdownPhase.StartupClose,
        getStepsDeadline(),
        async () => {
          const cohortSettled = ensureStartupRootClosedForShutdown();
          // The flushes share this deadline, so the wait is sized to leave
          // them at least as long as it may take. A handed-off exit's whole
          // schedule is shorter than that, so it never waits.
          const waitMs = Math.min(
            STARTUP_COHORT_WAIT_MS,
            getStepsDeadline() - Date.now() - STARTUP_COHORT_WAIT_MS
          );
          if (waitMs <= 0) return;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              cohortSettled,
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, waitMs);
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        }
      );

      // The product pipeline and the customer pipeline own separate SDKs and
      // share no state, so they drain concurrently: run sequentially, a stall
      // in the product flush spends the whole shared budget and hands the
      // customer flush a zero-millisecond deadline, dropping the turn spans
      // the step above just closed. Order still holds inside each pipeline.
      await Promise.all([
        (async () => {
          // Flush aggregated product metrics (in-process OTel SDK)
          await runCoreShutdownStep(
            ShutdownPhase.ProductMetricsFlush,
            getStepsDeadline(),
            () => flushProductMetrics()
          );
          await runCoreShutdownStep(
            ShutdownPhase.ProductMetricsShutdown,
            getStepsDeadline(),
            () => shutdownProductMetrics()
          );
        })(),
        (async () => {
          // Flush the OTEL customer pipeline. CustomerMetrics owns the client
          // that carries both the metric and the trace provider, so this
          // covers the agent-trace spans closed just above as well, plus the
          // GenAI instruments, which are created on that same meter provider.
          await runCoreShutdownStep(
            ShutdownPhase.CustomerTelemetryFlush,
            getStepsDeadline(),
            () => CustomerMetrics.forceFlush()
          );
          await runCoreShutdownStep(
            ShutdownPhase.CustomerTelemetryShutdown,
            getStepsDeadline(),
            () => CustomerMetrics.shutdown()
          );
          // Releases the instruments the shutdown just orphaned, so a later
          // initialization builds them on a live provider.
          await runCoreShutdownStep(
            ShutdownPhase.GenAiMetricsReset,
            getStepsDeadline(),
            async () => {
              GenAiMetrics.reset();
            }
          );
        })(),
        (async () => {
          // Drain existing Factory spans concurrently. A final export after
          // shutdown closes carries the completed drain and shutdown spans.
          await runCoreShutdownStep(
            ShutdownPhase.FactoryTracesDrain,
            getStepsDeadline(),
            () => OtelTracing.forceFlush()
          );
        })(),
      ]);
    } catch (error) {
      logError('[ShutdownCoordinator] Shutdown cleanup failed', { error });
    } finally {
      // Flush all logs to Sentry and Axiom.
      await runCoreShutdownStep(
        ShutdownPhase.CliTelemetryFlush,
        getStepsDeadline(),
        () => CliTelemetryClient.getInstance().forceFlush()
      );
      await runCoreShutdownStep(
        ShutdownPhase.SentryFlush,
        getStepsDeadline(),
        async () => {
          await getSentryAdapter()?.flush();
        }
      );
    }
  }
}

const coordinator = new ShutdownCoordinator();
let exitHooksRegistered = false;

export function initShutdownCoordinator(): void {
  if (!exitHooksRegistered) {
    exitHooksRegistered = true;
    coordinator.registerHook(
      'active-auth-commands',
      async () => {
        const { ModelInit } =
          await import('@factory/droid-core/llms/client/llmClients');
        await ModelInit.shutdownActiveAuthCommands();
      },
      { priority: SHUTDOWN_HOOK_PRIORITY.ToolProcesses }
    );
    // Registered here, not with a process's first report: that report can be
    // the one a turn makes as the exit stops it, after the hooks were read.
    coordinator.registerHook(
      'custom-model-usage-flush',
      () => flushCustomModelUsage(),
      {
        priority: SHUTDOWN_HOOK_PRIORITY.CustomModelUsageFlush,
        timeoutMs: CUSTOM_MODEL_USAGE_FLUSH_TIMEOUT_MS,
      }
    );
  }
  coordinator.registerSignalHandlers();
}

export function getShutdownCoordinator(): ShutdownCoordinator {
  return coordinator;
}

/**
 * The rule: a process that is going away starts no session, no turn and no
 * process that takes its place. It binds a process whose own runtime mode is
 * the default (the TUI, and the headless `droid daemon`, which never sets
 * one), which the replacement launch relies on, and never an agent's scope.
 */
export function startsRefused(): boolean {
  return (
    coordinator.exitSignal.aborted &&
    !getAgentRuntimeScope() &&
    !getDroidRuntimeService().isAgentProcess()
  );
}

/**
 * Throws the caller's own cancellation when {@link startsRefused}. A start
 * asks after its last await, before its transcript is written or its session
 * becomes the current one: an await between the two is a window in which the
 * exit can still commit.
 */
export function assertMayStart(operation: string): void {
  if (startsRefused()) throw new OperationCanceledError(operation);
}

export const __testing = Object.freeze({ loadShutdownCollaborators });
