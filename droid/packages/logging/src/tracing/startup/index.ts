/**
 * Pre-init startup observation recorder.
 *
 * Captures startup operations and milestones from the first line of the
 * process entrypoint, before any OTEL provider exists, then replays them
 * as real spans with their original timestamps once tracing initializes
 * (`drainInto`). After the drain it emits spans directly, so exactly one
 * span exists per operation regardless of when tracing came up.
 *
 * The recorder is the single causal record of startup: metric and profiler
 * projections subscribe to it instead of instrumenting call sites twice.
 * It never logs on its begin/end hot path and its pre-drain buffer is
 * hard-capped; overflow increments a drop counter surfaced as a
 * `recorder_drop` root event at drain time.
 *
 * All span timestamps derive from one wall/monotonic anchor captured at
 * construction, so the emitted trace tree stays internally consistent even
 * when the wall clock steps mid-startup.
 */

import {
  ROOT_CONTEXT,
  SpanStatusCode,
  createContextKey,
  context as otelContext,
  trace,
} from '@opentelemetry/api';

import { canonicalJsonStringify } from '@factory/utils/json';

import { DROPPED_OPERATION_ID } from '../constants';
import {
  SpanAttribute,
  StartupExecutionDomain,
  StartupOperationJoin,
  StartupOperationOutcome,
  StartupPhase,
  StartupPhaseDomain,
} from '../enums';

import type { BaseOtelTracingClient } from '../BaseOtelTracingClient';
import type {
  BackfillStartupOperationOptions,
  BeginStartupOperationOptions,
  DrainStartupTraceOptions,
  EndStartupOperationOptions,
  StartupClockAnchor,
  StartupObservationListener,
  StartupOperationRecord,
  StartupOperationScope,
  StartupRootEvent,
} from '../types';
import type { Attributes, Span, SpanContext } from '@opentelemetry/api';

interface StartupOperationContext {
  recorderId: symbol;
  operationId: number;
}

const STARTUP_OPERATION_CONTEXT_KEY = createContextKey(
  'factory.startup.operation'
);

function isStartupOperationContext(
  value: unknown
): value is StartupOperationContext {
  return (
    typeof value === 'object' &&
    value !== null &&
    'recorderId' in value &&
    typeof value.recorderId === 'symbol' &&
    'operationId' in value &&
    typeof value.operationId === 'number'
  );
}

const STARTUP_PHASE_DOMAINS: Readonly<
  Record<StartupPhase, StartupPhaseDomain>
> = {
  [StartupPhase.RuntimeBoot]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.EntryInit]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.EntrypointImport]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.Dispatch]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.SandboxEnsure]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.ManagedProvisioning]: StartupPhaseDomain.Daemon,
  [StartupPhase.BootstrapImport]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.RunModuleImport]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.HandlerImport]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.TelemetryInit]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.TracingInit]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.I18nDefault]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.I18nFinal]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.Certificates]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.AuthToken]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.FeatureFlagsWarm]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.RuntimeSettingsPath]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.PendingUpdateApply]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.Update]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.UpdateCheck]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.UpdateInstall]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.UpdateDownload]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.UpdateVerify]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.UpdateStage]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.UpdatePreserve]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.UpdateSwap]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.UpdateWarm]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.SettingsOrg]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.SettingsDynamicConfig]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.CloudSessionDefaults]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.SettingsLocal]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.SettingsReady]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.HostIdentityLocal]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.HostIdentityRegistration]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.AppendSystemPrompt]: StartupPhaseDomain.Cli,
  [StartupPhase.SessionSearchWarm]: StartupPhaseDomain.Cli,
  [StartupPhase.ScriptWorkerWarm]: StartupPhaseDomain.Cli,
  [StartupPhase.TerminalCapabilityProbe]: StartupPhaseDomain.Cli,
  [StartupPhase.EnvBootstrap]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.HeaderSnapshot]: StartupPhaseDomain.Cli,
  [StartupPhase.CatalogPrime]: StartupPhaseDomain.Cli,
  [StartupPhase.CatalogReady]: StartupPhaseDomain.Cli,
  [StartupPhase.EarlyShellEligibility]: StartupPhaseDomain.Cli,
  [StartupPhase.EarlyShellImport]: StartupPhaseDomain.Cli,
  [StartupPhase.EarlyShellMount]: StartupPhaseDomain.Cli,
  [StartupPhase.TruecolorProbe]: StartupPhaseDomain.Cli,
  [StartupPhase.RenderCall]: StartupPhaseDomain.Cli,
  [StartupPhase.ReactMount]: StartupPhaseDomain.Cli,
  [StartupPhase.TerminalAppearance]: StartupPhaseDomain.Cli,
  [StartupPhase.TerminalSetupProbe]: StartupPhaseDomain.Cli,
  [StartupPhase.LogoAnimation]: StartupPhaseDomain.Cli,
  [StartupPhase.FeatureFlags]: StartupPhaseDomain.Cli,
  [StartupPhase.CommandsSkillsPrime]: StartupPhaseDomain.Cli,
  [StartupPhase.McpInit]: StartupPhaseDomain.Cli,
  [StartupPhase.McpCatalogSeed]: StartupPhaseDomain.Cli,
  [StartupPhase.SessionCreate]: StartupPhaseDomain.Cli,
  [StartupPhase.PluginSync]: StartupPhaseDomain.Cli,
  [StartupPhase.ToolsModuleImport]: StartupPhaseDomain.Cli,
  [StartupPhase.ToolsReady]: StartupPhaseDomain.Cli,
  [StartupPhase.CommandsSkillsFull]: StartupPhaseDomain.Cli,
  [StartupPhase.ScriptRunReap]: StartupPhaseDomain.Cli,
  [StartupPhase.FolderTrust]: StartupPhaseDomain.Cli,
  [StartupPhase.ThemeApply]: StartupPhaseDomain.Cli,
  [StartupPhase.SessionResolution]: StartupPhaseDomain.Cli,
  [StartupPhase.RemoteSessionOpen]: StartupPhaseDomain.Cli,
  [StartupPhase.DaemonConnect]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.UpdateDecision]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.ExecConnectedProviders]: StartupPhaseDomain.Cli,
  [StartupPhase.ApiKeyValidation]: StartupPhaseDomain.Daemon,
  [StartupPhase.DaemonSettingsFinalize]: StartupPhaseDomain.Daemon,
  [StartupPhase.DaemonUpdate]: StartupPhaseDomain.Daemon,
  [StartupPhase.SandboxInit]: StartupPhaseDomain.SharedBootstrap,
  [StartupPhase.ShellEnvironment]: StartupPhaseDomain.Daemon,
  [StartupPhase.HostIdentityRead]: StartupPhaseDomain.Daemon,
  [StartupPhase.HostRegistration]: StartupPhaseDomain.Daemon,
  [StartupPhase.RelayConfig]: StartupPhaseDomain.Daemon,
  [StartupPhase.DaemonCoreCreate]: StartupPhaseDomain.Daemon,
  [StartupPhase.DaemonHandlerImport]: StartupPhaseDomain.Daemon,
  [StartupPhase.DaemonConfigPull]: StartupPhaseDomain.Daemon,
  [StartupPhase.DaemonStart]: StartupPhaseDomain.Daemon,
  [StartupPhase.DaemonMcpCatalogPrewarm]: StartupPhaseDomain.Daemon,
  [StartupPhase.DaemonRequestCore]: StartupPhaseDomain.Daemon,
  [StartupPhase.DaemonTransport]: StartupPhaseDomain.Daemon,
  [StartupPhase.DaemonInterruptedRunRecovery]: StartupPhaseDomain.Daemon,
  [StartupPhase.DaemonRelay]: StartupPhaseDomain.Daemon,
  [StartupPhase.DaemonServices]: StartupPhaseDomain.Daemon,
};

/** Returns the product area that owns one startup phase. */
export function getStartupPhaseDomain(phase: StartupPhase): StartupPhaseDomain {
  return STARTUP_PHASE_DOMAINS[phase];
}

// The operation vocabulary consumers need to call the recorder.
export {
  SpanAttribute,
  SpanName,
  StartupPhase,
  StartupPhaseDomain,
  StartupOperationJoin,
  StartupOperationOutcome,
} from '../enums';
export type { StartupOperationScope } from '../types';

/** Whether an outcome ends its span in error; a cancellation does not. */
function isFailedOutcome(
  outcome: StartupOperationOutcome | undefined
): outcome is StartupOperationOutcome.Error | StartupOperationOutcome.Timeout {
  return (
    outcome === StartupOperationOutcome.Error ||
    outcome === StartupOperationOutcome.Timeout
  );
}

const MAX_BUFFERED_RECORDS = 256;
const MAX_BUFFERED_EVENTS = 64;
const RECORDER_DROP_EVENT = 'recorder_drop';
const COVERAGE_GAP_EVENT = 'coverage_gap';
// Gaps shorter than this are counted in uncovered_ms but not worth an event.
const COVERAGE_GAP_MIN_EVENT_MS = 50;
const MAX_COVERAGE_GAP_EVENTS = 3;

interface CoverageGap {
  startMonoMs: number;
  endMonoMs: number;
}

/**
 * Single-process startup trace recorder. Construct via
 * {@link getStartupTraceRecorder} so the entrypoint, instrumentation
 * wrappers, and tracing init all share one instance.
 */
export class StartupTraceRecorder {
  private readonly anchor: StartupClockAnchor;

  private readonly operationContextId = Symbol('startup-recorder');

  private readonly recordsById = new Map<number, StartupOperationRecord>();

  private readonly rootEvents: StartupRootEvent[] = [];

  private readonly listeners: StartupObservationListener[] = [];

  private readonly spansById = new Map<number, Span>();

  private nextId = 1;

  private droppedCount = 0;

  // Cumulative time spent inside the hot-path methods (including
  // synchronous projection listeners), stamped on the root span at close
  // so instrumentation overhead stays fleet-visible. The recorder proper
  // is budgeted at <1 ms per startup (scripts/startup-recorder-bench.ts);
  // listener time is included because it also runs on the measured path.
  private overheadMs = 0;

  private drained = false;

  private client: BaseOtelTracingClient | undefined;

  private rootSpan: Span | undefined;

  private rootClosed = false;

  // Operations that ended after the root closed but before drain; the drain
  // replay still exports them, so they are released once it has run.
  private readonly endedPastRootBeforeDrain: number[] = [];

  // A close requested before drain (e.g. tracing init losing a race with
  // startup readiness) is retained so the replayed root span still ends at
  // its true timestamp instead of staying open forever.
  private pendingRootClose:
    | {
        monoMs: number;
        attributes?: Attributes;
        outcome?: StartupOperationOutcome;
      }
    | undefined;

  constructor() {
    this.anchor = {
      unixTimeMs: Date.now(),
      monotonicMs: performance.now(),
    };
  }

  /** The wall/monotonic pair captured at construction. */
  getClockAnchor(): StartupClockAnchor {
    return { ...this.anchor };
  }

  /**
   * Converts a `performance.now()` reading to anchored wall-clock epoch ms.
   * All emitted span timestamps go through this, so the trace tree is
   * immune to wall-clock steps after the anchor.
   */
  monotonicToUnixMs(monoMs: number): number {
    return this.anchor.unixTimeMs - this.anchor.monotonicMs + monoMs;
  }

  /** Anchored wall-clock time of process start (monotonic zero). */
  getProcessStartUnixMs(): number {
    return this.monotonicToUnixMs(0);
  }

  /**
   * Wall-clock drift accumulated since the anchor: positive when the wall
   * clock ran ahead of monotonic time. Stamped on the root span at close.
   */
  getClockDriftMs(): number {
    return Date.now() - this.monotonicToUnixMs(performance.now());
  }

  isDrained(): boolean {
    return this.drained;
  }

  getDroppedCount(): number {
    return this.droppedCount;
  }

  /** Cumulative hot-path time consumed by the recorder and its listeners. */
  getRecorderOverheadMs(): number {
    return this.overheadMs;
  }

  /** Whether the startup root has been closed (or a close is pending drain). */
  isRootClosed(): boolean {
    return this.rootClosed;
  }

  /** Span context of the live startup root span, when tracing is active. */
  getRootSpanContext(): SpanContext | undefined {
    return this.rootSpan?.spanContext();
  }

  /** Span context of one operation's span, once tracing has drained. */
  getOperationSpanContext(id: number): SpanContext | undefined {
    return this.spansById.get(id)?.spanContext();
  }

  /**
   * Runs work with an operation as the logical parent. Async-local operation
   * identity works before tracing drains; after drain, the operation span is
   * also installed as the active OTel parent.
   */
  runInOperationContext<T>(id: number, operation: () => T): T {
    const span = this.spansById.get(id);
    if (id === DROPPED_OPERATION_ID) {
      return operation();
    }
    const operationContext = otelContext
      .active()
      .setValue(STARTUP_OPERATION_CONTEXT_KEY, {
        recorderId: this.operationContextId,
        operationId: id,
      } satisfies StartupOperationContext);
    return otelContext.with(
      span ? trace.setSpan(operationContext, span) : operationContext,
      operation
    );
  }

  /**
   * Opens one operation now and returns the narrow lifecycle surface needed
   * by the module that owns its execution and completion.
   */
  openOperation(options: BeginStartupOperationOptions): StartupOperationScope {
    const operationId = this.beginOperation(options);
    return {
      runInContext: (operation) =>
        this.runInOperationContext(operationId, operation),
      end: (endOptions) => {
        this.endOperation(operationId, endOptions);
      },
    };
  }

  /** Records one operation and preserves it as the parent of nested work. */
  async runOperation<T>(
    options: BeginStartupOperationOptions,
    operation: () => T | Promise<T>,
    classifyError: (error: unknown) => StartupOperationOutcome = () =>
      StartupOperationOutcome.Error
  ): Promise<T> {
    const operationId = this.beginOperation(options);
    try {
      const result = await this.runInOperationContext(operationId, operation);
      this.endOperation(operationId, {
        outcome: StartupOperationOutcome.Success,
      });
      return result;
    } catch (error) {
      this.endOperation(operationId, {
        outcome: classifyError(error),
      });
      throw error;
    }
  }

  /**
   * Marks the recorder drained without any span output. Used when tracing
   * is disabled or airgapped: metric and profiler projections keep working
   * while the buffer stops accumulating.
   */
  discard(): void {
    this.drained = true;
    this.pendingRootClose = undefined;
    this.releaseEndedPastRootBeforeDrain();
  }

  /**
   * Registers a projection sink, replaying already-completed operations
   * (in completion order) and already-recorded root events first. Operations
   * that complete after the root has closed are released once drained (see
   * {@link releaseIfPastStartup}), so only sinks subscribed before then
   * observe them.
   */
  subscribe(listener: StartupObservationListener): void {
    for (const record of this.recordsById.values()) {
      if (record.endMonoMs !== undefined) {
        listener.onOperationComplete?.(record);
      }
    }
    for (const event of this.rootEvents) {
      listener.onRootEvent?.(event);
    }
    this.listeners.push(listener);
  }

  /**
   * Opens an operation record. Returns its id, or
   * {@link DROPPED_OPERATION_ID} when the pre-drain buffer is full (the
   * matching `endOperation` then no-ops).
   */
  beginOperation(options: BeginStartupOperationOptions): number {
    if (!this.drained && this.recordsById.size >= MAX_BUFFERED_RECORDS) {
      this.droppedCount += 1;
      return DROPPED_OPERATION_ID;
    }
    const id = this.nextId;
    this.nextId += 1;
    const operationStore = otelContext
      .active()
      .getValue(STARTUP_OPERATION_CONTEXT_KEY);
    const inferredParentId =
      isStartupOperationContext(operationStore) &&
      operationStore.recorderId === this.operationContextId
        ? operationStore.operationId
        : undefined;
    const parentId = options.parentId ?? inferredParentId;
    const enteredMonoMs = performance.now();
    const record: StartupOperationRecord = {
      id,
      name: options.name,
      phase: options.phase,
      startMonoMs: enteredMonoMs,
      join: options.join ?? StartupOperationJoin.Joined,
      executionDomain:
        options.executionDomain ?? StartupExecutionDomain.MainThread,
      attributes: options.attributes ?? {},
      ...(parentId !== undefined && parentId !== DROPPED_OPERATION_ID
        ? { parentId }
        : {}),
      ...(options.dependsOn !== undefined
        ? { dependsOn: options.dependsOn }
        : {}),
    };
    this.recordsById.set(id, record);
    if (this.drained) {
      this.createSpan(record);
    }
    this.overheadMs += performance.now() - enteredMonoMs;
    return id;
  }

  /**
   * Records an already-completed operation with explicit monotonic bounds:
   * work that finished before the recorder could observe it live (native
   * runtime boot, the entry module graph). The record is complete on entry,
   * so projections see it exactly once and it never books recorder overhead
   * into the backfilled window itself.
   */
  recordBackfilledOperation(options: BackfillStartupOperationOptions): void {
    if (!this.drained && this.recordsById.size >= MAX_BUFFERED_RECORDS) {
      this.droppedCount += 1;
      return;
    }
    const enteredMonoMs = performance.now();
    const id = this.nextId;
    this.nextId += 1;
    const record: StartupOperationRecord = {
      id,
      name: options.name,
      phase: options.phase,
      startMonoMs: options.startMonotonicMs,
      endMonoMs: Math.max(options.endMonotonicMs, options.startMonotonicMs),
      outcome: options.outcome ?? StartupOperationOutcome.Success,
      join: StartupOperationJoin.Joined,
      executionDomain: StartupExecutionDomain.MainThread,
      attributes: options.attributes ?? {},
    };
    this.recordsById.set(id, record);
    for (const listener of this.listeners) {
      listener.onOperationComplete?.(record);
    }
    if (this.drained) {
      this.createSpan(record);
      this.finishSpan(record);
    }
    this.releaseIfPastStartup(record.id);
    this.overheadMs += performance.now() - enteredMonoMs;
  }

  /**
   * Re-labels an open operation as detached, for multi-exit flows that only
   * learn at hand-off time that the work will not block startup (e.g. the
   * non-blocking update installer). Pre-drain records replay with the
   * corrected join; a post-drain span already started with the joined
   * attribute, so the correction rides the end-time attribute merge, which
   * wins over start attributes. No-op once the operation has ended.
   */
  detachOperation(id: number): void {
    const record = this.recordsById.get(id);
    if (!record || record.endMonoMs !== undefined) return;
    record.join = StartupOperationJoin.Detached;
    record.attributes = {
      ...record.attributes,
      [SpanAttribute.FACTORY_EXECUTION_JOIN]: StartupOperationJoin.Detached,
    };
  }

  /**
   * Closes an operation record, notifying projections and ending its span.
   * Returns the completed record so callers can project duration metrics
   * from the same timing source; returns undefined for dropped or
   * already-ended operations.
   */
  endOperation(
    id: number,
    options: EndStartupOperationOptions
  ): Readonly<StartupOperationRecord> | undefined {
    const record = this.recordsById.get(id);
    if (!record || record.endMonoMs !== undefined) return undefined;
    const enteredMonoMs = performance.now();
    record.endMonoMs = enteredMonoMs;
    record.outcome = options.outcome;
    if (options.attributes) {
      record.attributes = { ...record.attributes, ...options.attributes };
    }
    for (const listener of this.listeners) {
      listener.onOperationComplete?.(record);
    }
    if (this.drained) {
      this.finishSpan(record);
    }
    this.releaseIfPastStartup(id);
    this.overheadMs += performance.now() - enteredMonoMs;
    return record;
  }

  /** Records a milestone as an event on the startup root span. */
  addRootEvent(name: string, attributes?: Attributes): void {
    if (!this.drained && this.rootEvents.length >= MAX_BUFFERED_EVENTS) {
      this.droppedCount += 1;
      return;
    }
    const event: StartupRootEvent = {
      name,
      monoMs: performance.now(),
      ...(attributes !== undefined ? { attributes } : {}),
    };
    this.rootEvents.push(event);
    for (const listener of this.listeners) {
      listener.onRootEvent?.(event);
    }
    if (this.drained && this.rootSpan && !this.rootClosed) {
      this.rootSpan.addEvent(
        event.name,
        event.attributes,
        this.monotonicToUnixMs(event.monoMs)
      );
    }
    this.overheadMs += performance.now() - event.monoMs;
  }

  /**
   * Replays everything recorded so far as real spans with their original
   * timestamps, then flips to direct emission. Idempotent; safe to call
   * with a disabled client (metric/profiler projections are unaffected —
   * only span output is skipped).
   */
  drainInto(
    client: BaseOtelTracingClient,
    options: DrainStartupTraceOptions
  ): void {
    if (this.drained) return;
    this.drained = true;
    try {
      this.replayInto(client, options);
    } finally {
      this.releaseEndedPastRootBeforeDrain();
    }
  }

  private replayInto(
    client: BaseOtelTracingClient,
    options: DrainStartupTraceOptions
  ): void {
    if (this.droppedCount > 0) {
      this.rootEvents.push({
        name: RECORDER_DROP_EVENT,
        monoMs: performance.now(),
        attributes: { count: this.droppedCount },
      });
    }
    if (!client.isEnabled()) return;
    const rootSpan = client.startSpan(
      options.rootName,
      options.parentContext ?? ROOT_CONTEXT,
      options.rootAttributes,
      { startTime: this.getProcessStartUnixMs() }
    );
    if (!rootSpan) return;
    this.client = client;
    this.rootSpan = rootSpan;
    for (const record of this.recordsById.values()) {
      this.createSpan(record);
      if (record.endMonoMs !== undefined) {
        this.finishSpan(record);
      }
    }
    for (const event of this.rootEvents) {
      rootSpan.addEvent(
        event.name,
        event.attributes,
        this.monotonicToUnixMs(event.monoMs)
      );
    }
    if (this.pendingRootClose) {
      const { monoMs, attributes, outcome } = this.pendingRootClose;
      this.pendingRootClose = undefined;
      this.endRootSpan(monoMs, attributes, outcome);
    }
  }

  /**
   * Ends the startup root span (at `agent_ready` for the TUI, `ready`
   * for exec/daemon), stamping the measured wall-clock drift. A non-success
   * outcome marks the root as errored (startup failed before readiness).
   * Operations still open (detached background work) keep emitting spans
   * afterwards. The first close owns the timestamp, the outcome, and every
   * attribute key it set; before drain, later callers may only fill in
   * attribute keys the first close left unset. Recorder-owned self-audit
   * attributes (clock drift, recorder overhead, uncovered time) are stamped
   * by the recorder itself and can never be supplied or overwritten here.
   */
  closeRoot(attributes?: Attributes, outcome?: StartupOperationOutcome): void {
    if (this.rootClosed) {
      // The truthful readiness boundary can precede telemetry initialization.
      // Preserve its timestamp/outcome while allowing the projection layer to
      // attach cohort/resume metadata before the root span is materialized.
      // Fill-only merge: existing keys win, so enrichment cannot rewrite
      // what the close that owned the boundary recorded.
      if (this.pendingRootClose && attributes) {
        this.pendingRootClose.attributes = {
          ...attributes,
          ...this.pendingRootClose.attributes,
        };
      }
      return;
    }
    this.rootClosed = true;
    if (!this.rootSpan) {
      if (!this.drained) {
        this.pendingRootClose = {
          monoMs: performance.now(),
          attributes,
          outcome,
        };
      }
      return;
    }
    this.endRootSpan(performance.now(), attributes, outcome);
  }

  private endRootSpan(
    monoMs: number,
    attributes?: Attributes,
    outcome?: StartupOperationOutcome
  ): void {
    if (!this.rootSpan) return;
    const { uncoveredMs, gaps } = this.computeCoverage(monoMs);
    const reportableGaps = gaps
      .filter(
        (gap) => gap.endMonoMs - gap.startMonoMs >= COVERAGE_GAP_MIN_EVENT_MS
      )
      .sort(
        (a, b) => b.endMonoMs - b.startMonoMs - (a.endMonoMs - a.startMonoMs)
      )
      .slice(0, MAX_COVERAGE_GAP_EVENTS);
    for (const gap of reportableGaps) {
      this.rootSpan.addEvent(
        COVERAGE_GAP_EVENT,
        {
          offset_ms: gap.startMonoMs,
          duration_ms: gap.endMonoMs - gap.startMonoMs,
        },
        this.monotonicToUnixMs(gap.startMonoMs)
      );
    }
    this.rootSpan.setAttributes({
      ...attributes,
      ...(outcome === undefined
        ? {}
        : { [SpanAttribute.FACTORY_STARTUP_OUTCOME]: outcome }),
      // Recorder-owned self-audit keys are stamped after the caller spread so
      // no close-time attributes can overwrite them.
      [SpanAttribute.FACTORY_CLOCK_DRIFT_MS]: this.getClockDriftMs(),
      [SpanAttribute.FACTORY_STARTUP_RECORDER_OVERHEAD_MS]: this.overheadMs,
      [SpanAttribute.FACTORY_STARTUP_UNCOVERED_MS]: uncoveredMs,
    });
    if (isFailedOutcome(outcome)) {
      this.rootSpan.setStatus({ code: SpanStatusCode.ERROR, message: outcome });
      // OTel semconv: error.type is required on any span that ends in error.
      // The outcome enum doubles as the bounded error.type vocabulary.
      this.rootSpan.setAttributes({ [SpanAttribute.ERROR_TYPE]: outcome });
    }
    this.rootSpan.end(this.monotonicToUnixMs(monoMs));
  }

  /**
   * Coverage of the root window [monotonic 0, closeMonoMs] by the union of
   * all operation intervals (open operations extend to the close). The
   * window deliberately starts at monotonic zero, so runtime boot time
   * before the first instrumented line is reported as a leading gap rather
   * than hidden.
   */
  private computeCoverage(closeMonoMs: number): {
    uncoveredMs: number;
    gaps: CoverageGap[];
  } {
    const intervals = [...this.recordsById.values()]
      .map((record) => ({
        start: Math.min(Math.max(record.startMonoMs, 0), closeMonoMs),
        end: Math.min(record.endMonoMs ?? closeMonoMs, closeMonoMs),
      }))
      .filter((interval) => interval.end > interval.start)
      .sort((a, b) => a.start - b.start);
    const gaps: CoverageGap[] = [];
    let cursor = 0;
    for (const interval of intervals) {
      if (interval.start > cursor) {
        gaps.push({ startMonoMs: cursor, endMonoMs: interval.start });
      }
      cursor = Math.max(cursor, interval.end);
    }
    if (cursor < closeMonoMs) {
      gaps.push({ startMonoMs: cursor, endMonoMs: closeMonoMs });
    }
    const uncoveredMs = gaps.reduce(
      (sum, gap) => sum + (gap.endMonoMs - gap.startMonoMs),
      0
    );
    return { uncoveredMs, gaps };
  }

  /**
   * Retention policy: an operation that ends after the root closed is
   * dropped once its listeners and span end have run, or at drain if it
   * ended before tracing drained. Long-lived processes (the daemon) keep
   * opening startup-phase operations for every hosted session, so keeping
   * them would grow the record and span maps for the life of the process.
   * The trade-off is replay: `subscribe` replays only records still held,
   * so a later subscriber sees operations that ended before the root closed
   * but not those released after it. Pre-root records are kept so that
   * replay and the startup trace stay complete; a child opened after its
   * parent was released parents to the root.
   */
  private releaseIfPastStartup(id: number): void {
    if (!this.rootClosed) return;
    if (!this.drained) {
      // The drain replay (and a pending root close's coverage) still reads it.
      this.endedPastRootBeforeDrain.push(id);
      return;
    }
    this.recordsById.delete(id);
    this.spansById.delete(id);
  }

  private releaseEndedPastRootBeforeDrain(): void {
    for (const id of this.endedPastRootBeforeDrain) {
      this.recordsById.delete(id);
      this.spansById.delete(id);
    }
    this.endedPastRootBeforeDrain.length = 0;
  }

  private createSpan(record: StartupOperationRecord): void {
    if (!this.client || !this.rootSpan) return;
    const parentSpan =
      (record.parentId !== undefined
        ? this.spansById.get(record.parentId)
        : undefined) ?? this.rootSpan;
    const span = this.client.startSpan(
      record.name,
      trace.setSpan(ROOT_CONTEXT, parentSpan),
      {
        [SpanAttribute.FACTORY_CLI_STARTUP_PHASE]: record.phase,
        [SpanAttribute.FACTORY_CLI_STARTUP_DOMAIN]: getStartupPhaseDomain(
          record.phase
        ),
        [SpanAttribute.FACTORY_EXECUTION_JOIN]: record.join,
        [SpanAttribute.FACTORY_EXECUTION_DOMAIN]: record.executionDomain,
        ...record.attributes,
      },
      { startTime: this.monotonicToUnixMs(record.startMonoMs) }
    );
    if (!span) return;
    for (const dependencyId of record.dependsOn ?? []) {
      const dependency = this.spansById.get(dependencyId);
      if (dependency) {
        span.addLink({ context: dependency.spanContext() });
      }
    }
    this.spansById.set(record.id, span);
  }

  private finishSpan(record: StartupOperationRecord): void {
    const span = this.spansById.get(record.id);
    if (!span || record.endMonoMs === undefined) return;
    span.setAttributes({
      ...record.attributes,
      ...(record.outcome === undefined
        ? {}
        : { [SpanAttribute.FACTORY_STARTUP_OUTCOME]: record.outcome }),
    });
    if (isFailedOutcome(record.outcome)) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: record.outcome });
      // OTel semconv: error.type is required on any span that ends in error.
      span.setAttributes({ [SpanAttribute.ERROR_TYPE]: record.outcome });
    }
    span.end(this.monotonicToUnixMs(record.endMonoMs));
  }
}

// Keys whose record *values* are secrets while the key set itself is benign
// config shape (org-managed `env`, MCP server `env`/`headers`): entry values
// are redacted, entry keys are kept so structural divergence stays visible.
const SECRET_RECORD_KEYS = new Set(['env', 'headers']);
// Keys whose entire value is credential material. `token$` (suffix, not
// substring) redacts authToken/accessToken without catching token-count
// settings like compactionTokenLimit.
const SECRET_KEY_PATTERN =
  /api[-_]?key|secret|password|credential|authorization|bearer|token$/i;
const REDACTED = '[redacted]';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

/**
 * Returns a copy of `state` with secret-bearing values replaced by a
 * constant, so no credential material can influence the exported digest.
 * Recursion is limited to plain objects/arrays. Shared references map to
 * one shared redacted copy (never the unredacted original), so cycles stay
 * cycles and fall through to canonicalJsonStringify's own circular
 * handling (digest -> undefined).
 */
function redactSecretsForDigest(
  value: unknown,
  copies: WeakMap<object, unknown>
): unknown {
  if (Array.isArray(value)) {
    const existing = copies.get(value);
    if (existing !== undefined) return existing;
    const redacted: unknown[] = [];
    copies.set(value, redacted);
    for (const entry of value) {
      redacted.push(redactSecretsForDigest(entry, copies));
    }
    return redacted;
  }
  if (!isPlainObject(value)) return value;
  const existing = copies.get(value);
  if (existing !== undefined) return existing;
  const redacted: Record<string, unknown> = {};
  copies.set(value, redacted);
  for (const [key, entry] of Object.entries(value)) {
    if (SECRET_RECORD_KEYS.has(key) && isPlainObject(entry)) {
      redacted[key] = Object.fromEntries(
        Object.keys(entry).map((entryKey) => [entryKey, REDACTED])
      );
    } else if (SECRET_KEY_PATTERN.test(key)) {
      redacted[key] = REDACTED;
    } else {
      redacted[key] = redactSecretsForDigest(entry, copies);
    }
  }
  return redacted;
}

/**
 * SHA-256 hex fingerprint of one startup fetch phase's state, stamped as
 * `factory.startup.state_digest` on the phase span (CLI-1963 step 1).
 * Canonical-JSON serialization makes the digest key-order-insensitive, so
 * equal state always yields equal digests across processes. Secret-bearing
 * keys are redacted before hashing: even a one-way hash of credential
 * material would allow cross-trace correlation and offline guess
 * confirmation, so secrets must never influence the digest. Best-effort by
 * design: unserializable state returns undefined rather than ever failing
 * a startup phase. Uses Web Crypto because this module is reachable from
 * browser bundles via `@factory/logging/tracing`.
 */
export async function computeStartupStateDigest(
  state: unknown
): Promise<string | undefined> {
  try {
    const canonical = canonicalJsonStringify(
      redactSecretsForDigest(state, new WeakMap())
    );
    if (typeof canonical !== 'string') return undefined;
    const digest = await globalThis.crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(canonical)
    );
    return [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return undefined;
  }
}

let recorder: StartupTraceRecorder | undefined;

/**
 * Process-wide recorder accessor. The first caller (the process entrypoint)
 * fixes the clock anchor, so call this before any other startup work.
 */
export function getStartupTraceRecorder(): StartupTraceRecorder {
  recorder ??= new StartupTraceRecorder();
  return recorder;
}
