/**
 * CLI startup instrumentation over the process-wide StartupTraceRecorder.
 *
 * Every instrumented startup operation produces exactly one recorder record;
 * the KR metrics, structured logs, and profiler samples in this module are
 * projections of that record, so no duration is ever measured twice. The
 * metric projection owns the frozen KR metric names, the label allowlist,
 * and cohort/resume attribution.
 */

import fs from 'node:fs';
import path from 'node:path';

import { EnvironmentVariable } from '@factory/environment';
import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  SpanAttribute,
  SpanName,
  StartupOperationJoin,
  StartupOperationOutcome,
  computeStartupStateDigest,
  StartupPhase,
  getStartupTraceRecorder,
} from '@factory/logging/tracing/startup';
import {
  getFactoryHome,
  getFactoryHomeOperationalPath,
} from '@factory/runtime/cli/home';
import { getProcessEnvironment } from '@factory/runtime/environment';
import { getFactoryDirName } from '@factory/utils/environment/factory-dir-name';
import { getErrorCode, getErrorKind } from '@factory/utils/errors';

import { getCliVersion } from '@/environment';
import { getCliProfilerService } from '@/profiling/CliProfilerService';
import type { StartupPhaseInput } from '@/profiling/types';
import { POST_FIRST_PAINT_BACKGROUND_FALLBACK_MS } from '@/utils/constants';
import { getStartupRunId } from '@/utils/startupProcess';
import {
  classifyStartupFailureOutcome,
  hasRecordedStartupEvent,
  recordStartupBoundary as recordStartupTraceBoundary,
  recordStartupMilestone as recordStartupTraceMilestone,
  runBlockingStartupPhase as runBlockingStartupTracePhase,
  setStartupRootCloseAttributesProvider,
  settleDeferredStartupWarnings,
  settleStartupPhaseUntilInputMounted,
  waitForStartupFirstPaint,
  waitForStartupInputMounted,
} from '@/utils/startupTrace';
import type { StartupMetricPhase } from '@/utils/types';

import type { MetricLabels } from '@factory/logging/metrics/types';
import type {
  StartupOperationRecord,
  StartupOperationScope,
  StartupRootEvent,
} from '@factory/logging/tracing';
import type { Attributes } from '@opentelemetry/api';

type StartupLatencyLabels<T> = MetricLabels | ((result: T) => MetricLabels);
type StartupPhaseResultOptions<T> = {
  /**
   * Selects the canonical state this fetch phase produced, fingerprinted as
   * `factory.startup.state_digest` on the phase span (CLI-1963 step 1:
   * measure TUI-vs-worker state divergence before any warm handoff ships).
   * Only the SHA-256 hex digest leaves the process, never the content.
   */
  stateDigest?: (result: T) => unknown;
  /**
   * Bounded result attributes stamped on the completed phase operation.
   * Values must stay low-cardinality; unbounded results belong in
   * `stateDigest`.
   */
  attributes?: (result: T) => Attributes;
  /**
   * The operation's own abort owner. A failure after it aborted records the
   * phase as cancelled rather than errored.
   */
  signal?: AbortSignal;
};
type BackgroundStartupPhaseOptions<T> = StartupPhaseResultOptions<T> & {
  /** Non-fatal background work can return a skipped or failed result. */
  outcome?: (result: T) => StartupOperationOutcome;
};
type BlockingStartupPhaseOptions<T> = StartupPhaseResultOptions<T> & {
  /**
   * Already-open record created by the orchestration owner. The leaf still
   * owns execution context, completion, outcome, and result attributes.
   */
  operation?: StartupOperationScope;
};
type StartupLatencyOptions<T> = StartupPhaseResultOptions<T> & {
  /**
   * Classifies whether this operation participates in the startup readiness
   * critical path. Use `Detached` for work intentionally allowed to outlive
   * the startup root.
   */
  join?: StartupOperationJoin;
  /**
   * Overrides the phase derived from a compatibility-retained metric name.
   */
  phase?: StartupPhase;
};
type StartupMetricPhaseOptions = {
  /**
   * Classifies whether this operation participates in startup readiness.
   */
  join?: StartupOperationJoin;
};
type StartupBoundaryPhase =
  | 'shell_paint'
  | 'discovery_complete'
  | 'first_paint'
  | 'input_mounted'
  | 'agent_ready';
type StartupMilestone = Parameters<typeof recordStartupTraceMilestone>[0];
type StartupCohort = NonNullable<MetricLabels['cohort']>;
type StartupLabelContext = {
  cohortPromise: Promise<StartupCohort | undefined>;
  /** Resolved cohort, cached so root-span close can stamp it synchronously. */
  cohort?: StartupCohort;
  resume: NonNullable<MetricLabels['resume']>;
};

const STARTUP_VERSION_MARKER_FILE = 'last-startup-version';
const STARTUP_PERF_MARKER_DIR = path.join('tmp', 'startup-perf');
const STARTUP_PERF_RUN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const POST_STARTUP_TRACE_FLUSH_DELAY_MS = 2_000;

/**
 * The only metric labels startup projections may emit beyond the runtime
 * labels. `startupRunId` is deliberately absent: it is unbounded and lives
 * on spans, logs, and profiler samples instead. This list may shrink but
 * must never grow without a cardinality review.
 */
const STARTUP_METRIC_LABEL_KEYS = [
  'phase',
  'cohort',
  'resume',
  // Reuses an existing metric column with two values at agent_ready:
  // folder_trust / no_folder_trust. No per-directory cardinality.
  'classification',
  'outcome',
  'status',
  // Errno codes (EBUSY, EPERM, ...) are a closed set; everything else is
  // reported as `unknown`.
  'errorCode',
  'source',
  // Bounded render-mode segmentation for the render-call metric: a boolean
  // string plus a small fixed reason set.
  'incrementalRendering',
  'incrementalRenderingReason',
] as const satisfies readonly (keyof MetricLabels)[];

/**
 * Frozen KR metrics projected from recorder operations begun outside this
 * module (packages that cannot import the CLI projection layer). Keyed by
 * phase; consulted only when the operation has no pending metric owner.
 */
const PHASE_METRIC_PROJECTIONS: Readonly<Record<string, string>> = {
  [StartupPhase.SettingsOrg]: Metric.CLI_STARTUP_SETTINGS_ORG_LATENCY,
  [StartupPhase.SettingsDynamicConfig]:
    Metric.CLI_STARTUP_SETTINGS_DYNAMIC_CONFIG_LATENCY,
  [StartupPhase.UpdateDownload]: Metric.CLI_STARTUP_UPDATE_PHASE_LATENCY,
  [StartupPhase.UpdateVerify]: Metric.CLI_STARTUP_UPDATE_PHASE_LATENCY,
  [StartupPhase.UpdateStage]: Metric.CLI_STARTUP_UPDATE_PHASE_LATENCY,
  [StartupPhase.UpdatePreserve]: Metric.CLI_STARTUP_UPDATE_PHASE_LATENCY,
  [StartupPhase.UpdateSwap]: Metric.CLI_STARTUP_UPDATE_PHASE_LATENCY,
  [StartupPhase.UpdateWarm]: Metric.CLI_STARTUP_UPDATE_PHASE_LATENCY,
};

const SETTINGS_INIT_AGGREGATE_PHASES = new Set<StartupPhase>([
  StartupPhase.SettingsLocal,
  StartupPhase.SettingsOrg,
  StartupPhase.SettingsDynamicConfig,
]);

let labelContext: StartupLabelContext | undefined;
let projectionSubscribed = false;
let postStartupFlushScheduled = false;
let emitTotalLatencyOnReady = false;
let warnedDisallowedLabelKey = false;
let settingsInitStartMonoMs: number | undefined;
const pendingMetricByOperationId = new Map<
  number,
  { metric: string; labels: MetricLabels }
>();
let startupBackgroundWindowPromise: Promise<void> | undefined;
let startupBackgroundQuietTimer: ReturnType<typeof setTimeout> | undefined;

function getShellName(): string | undefined {
  // Raw SHELL/ComSpec rather than the canonical resolveShell(): the label
  // wants the user's actual shell when known and omission when unknown, not
  // the platform default the CLI would fall back to for spawning.
  const env = getProcessEnvironment();
  const shellPath = env.SHELL ?? env.ComSpec;
  if (!shellPath) return undefined;
  return shellPath.split(/[\\/]/).filter(Boolean).at(-1);
}

function getBinaryKind(): string {
  const argvEntry = process.argv[1] ?? '';
  if (
    argvEntry.endsWith('/src/index.ts') ||
    argvEntry.endsWith('\\src\\index.ts')
  ) {
    return 'source';
  }
  if (argvEntry.includes('/bundle/') || argvEntry.includes('\\bundle\\')) {
    return 'bundle';
  }
  const execName = process.execPath.split(/[\\/]/).filter(Boolean).at(-1) ?? '';
  if (execName === 'droid' || execName === 'droid.exe') {
    return 'compiled';
  }
  return 'unknown';
}

export function getCliRuntimeMetricLabels(): MetricLabels {
  const shell = getShellName();
  return {
    arch: process.arch,
    binaryKind: getBinaryKind(),
    ...(shell ? { shell } : {}),
  };
}

/** Labels for `cli_startup_pending_update_apply_latency`, shared by every entrypoint that applies a pending update. */
export function getPendingWindowsUpdateLabels(result: {
  applied: boolean;
  error?: Error;
}): MetricLabels {
  if (result.applied) return { status: 'applied' };
  if (result.error) {
    return {
      status: 'error',
      errorCode: getErrorCode(result.error) ?? 'unknown',
    };
  }
  return { status: 'skipped' };
}

/**
 * Buckets a sampled CLI process-tree size for low-cardinality telemetry.
 *
 * Use after a successful process-tree sample, which always includes the root.
 */
export function getProcessCountBucket(
  processCount: number
): NonNullable<MetricLabels['processCountBucket']> {
  if (processCount === 1) return '1';
  if (processCount <= 3) return '2_3';
  if (processCount <= 7) return '4_7';
  return '8_plus';
}

/**
 * Emits an elapsed-time metric measured by the caller for per-interaction
 * runtime observations (file search, session load, worker spawn) that share
 * the runtime labels. Never use this for process-startup work: startup
 * phases must go through the recorder-backed wrappers in this module so the
 * duration exists exactly once.
 */
export function recordRuntimeLatency(
  metric: string,
  startTime: number,
  labels: MetricLabels = {}
): void {
  Metrics.addToCounter(metric, performance.now() - startTime, {
    ...getCliRuntimeMetricLabels(),
    ...labels,
  });
}

async function resolveStartupCohort(): Promise<StartupCohort | undefined> {
  const currentVersion = getCliVersion() ?? 'unknown';
  const markerPath = getFactoryHomeOperationalPath(
    'state',
    STARTUP_VERSION_MARKER_FILE
  );

  let previousVersion: string | undefined;
  try {
    previousVersion = (await fs.promises.readFile(markerPath, 'utf8')).trim();
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      // Recovered label degradation, not a defect: log a bounded code rather
      // than the raw fs error (its message embeds the marker path).
      logWarn('[tui-startup] Failed to read startup cohort marker', {
        code: getErrorCode(error) ?? 'unknown',
      });
      return undefined;
    }
    previousVersion = undefined;
  }

  if (previousVersion === currentVersion) {
    return 'warm';
  }

  try {
    await fs.promises.mkdir(path.dirname(markerPath), { recursive: true });
    await fs.promises.writeFile(markerPath, `${currentVersion}\n`);
  } catch (error) {
    logWarn('[tui-startup] Failed to write startup cohort marker', {
      code: getErrorCode(error) ?? 'unknown',
    });
    return undefined;
  }
  return 'cold';
}

function copyStartupLabel<K extends keyof MetricLabels>(
  source: MetricLabels,
  target: MetricLabels,
  key: K
): void {
  const value = source[key];
  if (value !== undefined) {
    target[key] = value;
  }
}

function emitAllowlistedMetric(
  metric: string,
  valueMs: number,
  labels: MetricLabels
): void {
  const safeLabels: MetricLabels = getCliRuntimeMetricLabels();
  for (const key of STARTUP_METRIC_LABEL_KEYS) {
    copyStartupLabel(labels, safeLabels, key);
  }
  if (!warnedDisallowedLabelKey) {
    const disallowed = Object.keys(labels).find(
      (key) =>
        !(STARTUP_METRIC_LABEL_KEYS as readonly string[]).includes(key) &&
        labels[key as keyof MetricLabels] !== undefined
    );
    if (disallowed !== undefined) {
      warnedDisallowedLabelKey = true;
      logWarn('[tui-startup] Dropped disallowed startup metric label', {
        key: disallowed,
        metric,
      });
    }
  }
  Metrics.addToCounter(metric, valueMs, safeLabels);
}

/** Emits a startup metric once the cohort is known, stamping cohort/resume. */
function emitStartupPhaseMetric(
  metric: string,
  durationMs: number,
  labels: MetricLabels
): void {
  const context = labelContext;
  if (!context) {
    emitAllowlistedMetric(metric, durationMs, labels);
    return;
  }
  void context.cohortPromise.then((cohort) => {
    emitAllowlistedMetric(metric, durationMs, {
      ...labels,
      ...(cohort ? { cohort } : {}),
      resume: context.resume,
    });
  });
}

const PROFILER_OUTCOME: Record<
  StartupOperationOutcome,
  StartupPhaseInput['outcome']
> = {
  [StartupOperationOutcome.Success]: 'success',
  [StartupOperationOutcome.Skipped]: 'skipped',
  [StartupOperationOutcome.Error]: 'error',
  [StartupOperationOutcome.Timeout]: 'timeout',
  [StartupOperationOutcome.Cancelled]: 'cancelled',
};

function projectOperationRecord(
  record: Readonly<StartupOperationRecord>
): void {
  if (record.endMonoMs === undefined) return;
  const durationMs = record.endMonoMs - record.startMonoMs;
  const spanContext = getStartupTraceRecorder().getOperationSpanContext(
    record.id
  );
  getCliProfilerService().recordStartupPhase({
    phase: record.phase,
    taskType:
      record.join === StartupOperationJoin.Detached ? 'background' : 'blocking',
    outcome: PROFILER_OUTCOME[record.outcome ?? StartupOperationOutcome.Error],
    durationMs,
    startMonoMs: record.startMonoMs,
    endMonoMs: record.endMonoMs,
    startupRunId: getStartupRunId(),
    ...(spanContext
      ? { traceId: spanContext.traceId, spanId: spanContext.spanId }
      : {}),
  });
  if (
    record.outcome === StartupOperationOutcome.Success ||
    record.outcome === StartupOperationOutcome.Skipped
  ) {
    logInfo('[tui-startup] Startup phase completed', {
      phase: record.phase,
      outcome: record.outcome,
      durationMs,
      startupRunId: getStartupRunId(),
    });
  }
  if (SETTINGS_INIT_AGGREGATE_PHASES.has(record.phase)) {
    settingsInitStartMonoMs = Math.min(
      settingsInitStartMonoMs ?? record.startMonoMs,
      record.startMonoMs
    );
  } else if (record.phase === StartupPhase.SettingsReady) {
    const aggregateStartMonoMs = Math.min(
      settingsInitStartMonoMs ?? record.startMonoMs,
      record.startMonoMs
    );
    settingsInitStartMonoMs = undefined;
    emitStartupPhaseMetric(
      Metric.CLI_STARTUP_SETTINGS_INIT_LATENCY,
      record.endMonoMs - aggregateStartMonoMs,
      {
        outcome: record.outcome ?? StartupOperationOutcome.Error,
      }
    );
  }
  const pendingMetric = pendingMetricByOperationId.get(record.id);
  if (pendingMetric) {
    pendingMetricByOperationId.delete(record.id);
    emitStartupPhaseMetric(
      pendingMetric.metric,
      durationMs,
      pendingMetric.labels
    );
    return;
  }
  const projectedMetric = PHASE_METRIC_PROJECTIONS[record.phase];
  if (projectedMetric !== undefined) {
    emitStartupPhaseMetric(projectedMetric, durationMs, {
      ...(projectedMetric === Metric.CLI_STARTUP_UPDATE_PHASE_LATENCY
        ? { phase: record.phase }
        : {}),
      outcome: record.outcome ?? StartupOperationOutcome.Error,
    });
  }
}

/** Only `agent_ready` carries an outcome; every other root event is reached or not. */
function rootEventOutcome(
  event: Readonly<StartupRootEvent>
): StartupOperationOutcome {
  const value = event.attributes?.[SpanAttribute.FACTORY_STARTUP_OUTCOME];
  return value === StartupOperationOutcome.Error ||
    value === StartupOperationOutcome.Timeout
    ? value
    : StartupOperationOutcome.Success;
}

/** Sets apart startups that waited on something other than startup work. */
function classifyAgentReady(): string {
  if (hasRecordedStartupEvent('remote_session_open')) return 'remote_session';
  return hasRecordedStartupEvent('folder_trust_prompt')
    ? 'folder_trust'
    : 'no_folder_trust';
}

function projectRootEvent(event: Readonly<StartupRootEvent>): void {
  const rootContext = getStartupTraceRecorder().getRootSpanContext();
  const outcome = rootEventOutcome(event);
  getCliProfilerService().recordStartupPhase({
    phase: event.name,
    taskType: 'boundary',
    outcome: PROFILER_OUTCOME[outcome],
    elapsedMs: event.monoMs,
    startupRunId: getStartupRunId(),
    ...(rootContext
      ? { traceId: rootContext.traceId, spanId: rootContext.spanId }
      : {}),
  });
  // Structured logs retain durationMs; profiler artifacts distinguish elapsedMs.
  logInfo('[tui-startup] Boundary reached', {
    phase: event.name,
    outcome,
    durationMs: event.monoMs,
    startupRunId: getStartupRunId(),
  });
  // Boundaries past a remote session's open include the wait on its machine.
  const waitLabels: MetricLabels = hasRecordedStartupEvent(
    'remote_session_open'
  )
    ? { classification: 'remote_session' }
    : {};
  switch (event.name) {
    case 'shell_paint':
    case 'discovery_complete':
    case 'first_paint':
    case 'input_mounted':
    case 'agent_ready':
    case 'folder_trust_prompt':
      emitStartupPhaseMetric(Metric.CLI_STARTUP_PHASE_MS, event.monoMs, {
        phase: event.name,
        outcome,
        ...(event.name === 'agent_ready'
          ? { classification: classifyAgentReady() }
          : waitLabels),
      });
      if (event.name === 'first_paint') {
        emitStartupPhaseMetric(
          Metric.CLI_TUI_FIRST_VISIBLE_LATENCY,
          event.monoMs,
          waitLabels
        );
      }
      break;
    case 'render_called':
      emitStartupPhaseMetric(
        Metric.CLI_STARTUP_TOTAL_LATENCY,
        event.monoMs,
        waitLabels
      );
      break;
    case 'ready':
      // Only the user-facing exec entrypoint opts in: the TUI's total is the
      // render_called milestone and daemon startups never emitted it.
      if (emitTotalLatencyOnReady) {
        emitStartupPhaseMetric(
          Metric.CLI_STARTUP_TOTAL_LATENCY,
          event.monoMs,
          {}
        );
      }
      break;
    case 'bootstrap_complete':
      emitStartupPhaseMetric(
        Metric.CLI_STARTUP_BOOTSTRAP_LATENCY,
        event.monoMs,
        {}
      );
      break;
    default:
      break;
  }
}

/**
 * Resolves a phase's state digest from its selector. Best-effort: a
 * throwing selector or unserializable state yields undefined; digest
 * failure must never fail (or even log inside) a startup phase.
 */
async function resolveStateDigest<T>(
  selector: ((result: T) => unknown) | undefined,
  phaseResult: T
): Promise<string | undefined> {
  if (!selector) return undefined;
  try {
    return await computeStartupStateDigest(selector(phaseResult));
  } catch {
    return undefined;
  }
}

/**
 * Ends an operation that owns a KR metric. The metric is normally projected
 * from the recorder's record; when the record was dropped (pre-drain buffer
 * cap), the metric falls back to a locally measured duration so KR data
 * never depends on recorder capacity.
 */
function endOperationWithMetric(
  operationId: number,
  metric: string,
  labels: MetricLabels,
  outcome: StartupOperationOutcome,
  fallbackStartMonoMs: number,
  attributes?: Attributes
): number {
  pendingMetricByOperationId.set(operationId, { metric, labels });
  const record = getStartupTraceRecorder().endOperation(operationId, {
    outcome,
    ...(attributes !== undefined ? { attributes } : {}),
  });
  if (!record) {
    pendingMetricByOperationId.delete(operationId);
    const fallbackDurationMs = performance.now() - fallbackStartMonoMs;
    emitStartupPhaseMetric(metric, fallbackDurationMs, labels);
    return fallbackDurationMs;
  }
  return (record.endMonoMs ?? performance.now()) - record.startMonoMs;
}

const STARTUP_PHASE_BY_METRIC: Readonly<Partial<Record<Metric, StartupPhase>>> =
  {
    [Metric.CLI_STARTUP_PENDING_UPDATE_APPLY_LATENCY]:
      StartupPhase.PendingUpdateApply,
    [Metric.CLI_STARTUP_CERTIFICATES_LATENCY]: StartupPhase.Certificates,
    [Metric.CLI_STARTUP_AUTH_TOKEN_LATENCY]: StartupPhase.AuthToken,
    [Metric.CLI_STARTUP_FEATURE_FLAGS_WARM_LATENCY]:
      StartupPhase.FeatureFlagsWarm,
    [Metric.CLI_STARTUP_UPDATE_LATENCY]: StartupPhase.Update,
    [Metric.CLI_STARTUP_UPDATE_CHECK_LATENCY]: StartupPhase.UpdateCheck,
    [Metric.CLI_STARTUP_UPDATE_INSTALL_LATENCY]: StartupPhase.UpdateInstall,
    [Metric.CLI_STARTUP_SETTINGS_ORG_LATENCY]: StartupPhase.SettingsOrg,
    [Metric.CLI_STARTUP_SETTINGS_DYNAMIC_CONFIG_LATENCY]:
      StartupPhase.SettingsDynamicConfig,
    [Metric.CLI_STARTUP_TOOLS_READY_LATENCY]: StartupPhase.ToolsReady,
    [Metric.CLI_TUI_RENDER_CALL_LATENCY]: StartupPhase.RenderCall,
  };

/** Maps a frozen startup metric name to its closed-set phase identifier. */
function startupPhaseFromMetric(metric: string): StartupPhase {
  const phase = STARTUP_PHASE_BY_METRIC[metric as Metric];
  if (phase === undefined) {
    throw new MetaError('Unsupported startup metric', { metric });
  }
  return phase;
}

/**
 * Runs a startup operation that owns one of the frozen `cli_startup_*`
 * latency metrics, recording it once and projecting span + metric + log +
 * profiler output from that single record.
 */
export async function withStartupLatency<T>(
  metric: string,
  operation: () => Promise<T>,
  labels: StartupLatencyLabels<T> = {},
  options: StartupLatencyOptions<T> = {}
): Promise<T> {
  const recorder = getStartupTraceRecorder();
  const operationId = recorder.beginOperation({
    name: SpanName.CLI_STARTUP_PHASE,
    phase: options.phase ?? startupPhaseFromMetric(metric),
    ...(options.join !== undefined ? { join: options.join } : {}),
  });
  const fallbackStartMonoMs = performance.now();
  try {
    const result = await recorder.runInOperationContext(operationId, operation);
    const successLabels =
      typeof labels === 'function' ? labels(result) : labels;
    // Only digest-opted phases pay the await: an unconditional await would
    // add a microtask to every startup phase and shift timing-sensitive
    // callers (e.g. the daemon update deadline race) for no benefit.
    const stateDigest = options.stateDigest
      ? await resolveStateDigest(options.stateDigest, result)
      : undefined;
    endOperationWithMetric(
      operationId,
      metric,
      { ...successLabels, outcome: 'success' },
      StartupOperationOutcome.Success,
      fallbackStartMonoMs,
      stateDigest === undefined
        ? undefined
        : {
            [SpanAttribute.FACTORY_STARTUP_STATE_DIGEST]: stateDigest,
          }
    );
    return result;
  } catch (error) {
    const outcome = classifyStartupFailureOutcome(error, options.signal);
    const errorLabels = typeof labels === 'function' ? {} : labels;
    endOperationWithMetric(
      operationId,
      metric,
      { ...errorLabels, outcome },
      outcome,
      fallbackStartMonoMs
    );
    throw error;
  }
}

export function runBlockingStartupPhase<T>(
  phase: StartupPhase,
  operation: () => Promise<T>,
  options: BlockingStartupPhaseOptions<T> = {}
): Promise<T> {
  return runBlockingStartupTracePhase(phase, operation, options);
}

/**
 * Starts detached startup work whose exact completion is joined later.
 *
 * Use when work should overlap startup but a correctness boundary must await
 * this operation rather than starting a duplicate.
 */
export function startBackgroundStartupOperation<T>(
  phase: StartupPhase,
  operation: () => Promise<T>,
  options: BackgroundStartupPhaseOptions<T> = {}
): Promise<T> {
  const recorder = getStartupTraceRecorder();
  const operationId = recorder.beginOperation({
    name: SpanName.CLI_STARTUP_PHASE,
    phase,
    join: StartupOperationJoin.Detached,
  });
  return Promise.resolve()
    .then(() => recorder.runInOperationContext(operationId, operation))
    .then(async (result) => {
      const stateDigest = options.stateDigest
        ? await resolveStateDigest(options.stateDigest, result)
        : undefined;
      const attributes = {
        ...options.attributes?.(result),
        ...(stateDigest === undefined
          ? {}
          : { [SpanAttribute.FACTORY_STARTUP_STATE_DIGEST]: stateDigest }),
      };
      recorder.endOperation(operationId, {
        outcome: options.outcome?.(result) ?? StartupOperationOutcome.Success,
        ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
      });
      return result;
    })
    .catch((error) => {
      recorder.endOperation(operationId, {
        outcome: classifyStartupFailureOutcome(error, options.signal),
      });
      throw error;
    });
}

/**
 * Starts best-effort startup work without exposing an awaitable result.
 *
 * Use for startup work that must never delay the first TUI render. Supply a
 * state digest selector when the completed operation should record its result.
 */
export function startBackgroundStartupTask<T>(
  phase: StartupPhase,
  operation: () => Promise<T>,
  options: BackgroundStartupPhaseOptions<T> = {}
): void {
  void startBackgroundStartupOperation(phase, operation, options).catch(
    (error) => {
      logException(error, '[tui-startup] Background task failed', {
        phase,
        startupRunId: getStartupRunId(),
      });
    }
  );
}

/**
 * Schedules one best-effort trace flush shortly after startup completes so
 * the startup trace survives sessions killed before the batch exporter's
 * normal cadence. Unref'd: it never keeps the process alive.
 */
function schedulePostStartupTraceFlush(): void {
  if (postStartupFlushScheduled) return;
  postStartupFlushScheduled = true;
  const timer = setTimeout(() => {
    void import('@factory/logging/tracing')
      .then(({ OtelTracing }) => OtelTracing.forceFlush())
      .catch((error) => {
        logWarn('[tui-startup] Post-startup trace flush failed', {
          cause: error,
        });
      });
  }, POST_STARTUP_TRACE_FLUSH_DELAY_MS);
  timer.unref();
}

let startupDaemonState: 'ready' | 'started' | 'unavailable' | undefined;
let startupComputerId: string | undefined;

/**
 * Traces a daemon connection opened while the startup root is still open as
 * detached `daemon_connect` work and records the connection state observed at
 * root close (`agent_ready`/`ready`) on the root span: it is the biggest
 * warm/cold confounder besides OS cache. A connection opened after the root
 * closed (re-authentication, adapter rotation) is not startup work and runs
 * untraced; state updates after the root closes are ignored by construction.
 */
export function traceStartupDaemonConnect<T>(
  connect: () => Promise<T>
): Promise<T> {
  if (getStartupTraceRecorder().isRootClosed()) {
    return connect();
  }
  startupDaemonState = 'started';
  return startBackgroundStartupOperation(
    StartupPhase.DaemonConnect,
    connect
  ).then(
    (controller) => {
      startupDaemonState = 'ready';
      return controller;
    },
    (error) => {
      startupDaemonState = 'unavailable';
      throw error;
    }
  );
}

/**
 * Records a computerId learned after tracing init (detached daemon
 * registration) so it can be stamped on the root span at close. Entrypoints
 * that already know the id at init pass it via rootAttributes instead and
 * never call this, so the close-time stamp only fills the gap. Updates
 * after the root closes are ignored by construction.
 */
export function setStartupComputerId(computerId: string): void {
  startupComputerId = computerId;
}

/**
 * Close-time root attributes (cohort, resume, daemon state, computer id).
 * Registered with `startupTrace` so the close performed at the truthful
 * `agent_ready` instant carries them; also spread into every direct close
 * this module performs (ready, failure, shutdown backstop).
 */
function buildStartupRootCloseAttributes(): Attributes {
  const context = labelContext;
  return {
    ...(context?.cohort
      ? { [SpanAttribute.FACTORY_CLI_STARTUP_COHORT]: context.cohort }
      : {}),
    ...(context
      ? { [SpanAttribute.FACTORY_CLI_STARTUP_RESUME]: context.resume }
      : {}),
    ...(startupDaemonState
      ? { [SpanAttribute.FACTORY_CLI_DAEMON_STATE]: startupDaemonState }
      : {}),
    ...(startupComputerId
      ? { [SpanAttribute.FACTORY_COMPUTER_ID]: startupComputerId }
      : {}),
  };
}

function closeStartupRoot(outcome?: StartupOperationOutcome): void {
  settleDeferredStartupWarnings();
  settleStartupPhaseUntilInputMounted(outcome);
  getStartupTraceRecorder().closeRoot(
    buildStartupRootCloseAttributes(),
    outcome
  );
  schedulePostStartupTraceFlush();
}

/**
 * Initializes the process-wide owner of startup labels and subscribes the
 * metric/log/profiler projections to the recorder. The subscription replays
 * operations completed before this point (bootstrap phases), so pre-main
 * work is projected with full cohort/resume attribution.
 */
export function initializeStartupTelemetry(options: { resume: boolean }): void {
  const resume = options.resume ? 'true' : 'false';
  if (labelContext) {
    labelContext.resume = resume;
  } else {
    const context: StartupLabelContext = {
      resume,
      // Only the metric label degrades (unlabeled cohort); a warning with the
      // errno kind is the right weight, not an exception report.
      cohortPromise: resolveStartupCohort().catch((error: unknown) => {
        logWarn('[tui-startup] Failed to resolve startup cohort', {
          reason: getErrorKind(error),
        });
        return undefined;
      }),
    };
    void context.cohortPromise.then((cohort) => {
      context.cohort = cohort;
    });
    labelContext = context;
  }
  if (!projectionSubscribed) {
    projectionSubscribed = true;
    setStartupRootCloseAttributesProvider(buildStartupRootCloseAttributes);
    getStartupTraceRecorder().subscribe({
      onOperationComplete: projectOperationRecord,
      onRootEvent: projectRootEvent,
    });
  }
  if (hasRecordedStartupEvent('agent_ready')) {
    closeStartupRoot();
  }
}

let startupAgentReadyGate: Promise<StartupOperationOutcome> | undefined;
let startupAgentReadyRequested = false;

/**
 * Records a once-only startup boundary (root-span event + KR metric + log +
 * profiler sample). `shell_paint` is the raw startup composer's first frame,
 * before React; `input_mounted` is the focused ChatInput/parser boundary.
 * The root closes at `agent_ready`, after the registered prerequisites
 * for a first submission settle, with the outcome those prerequisites
 * produced. External `input_ready` remains the PTY-observed visible echo
 * measured by the startup harness.
 */
export function recordStartupBoundary(
  phase: StartupBoundaryPhase,
  outcome: StartupOperationOutcome = StartupOperationOutcome.Success
): void {
  if (phase === 'input_mounted') {
    if (!recordStartupTraceBoundary(phase)) return;
    if (startupAgentReadyGate === undefined || startupAgentReadyRequested) {
      if (startupAgentReadyGate === undefined) {
        recordStartupBoundary('agent_ready');
      }
      return;
    }
    startupAgentReadyRequested = true;
    const gate = startupAgentReadyGate;
    startupAgentReadyGate = undefined;
    void gate.then((gateOutcome) =>
      recordStartupBoundary('agent_ready', gateOutcome)
    );
    return;
  }
  if (!recordStartupTraceBoundary(phase, outcome)) return;
  if (phase === 'agent_ready') {
    schedulePostStartupTraceFlush();
  }
}

/**
 * Registers the blocking prerequisite joined by the focused-input mount
 * signal before recording internal `agent_ready`. It does not delay the
 * externally observed input echo boundary used by the startup benchmark. A
 * rejected gate still reaches readiness (the user can type) but records it
 * as degraded, so the root closes errored and the benchmark rejects the run.
 * The caller owns logging the failure; this only classifies it.
 */
export function setStartupAgentReadyGate(gate: Promise<unknown>): void {
  startupAgentReadyRequested = false;
  startupAgentReadyGate = gate.then(
    () => StartupOperationOutcome.Success,
    (error: unknown) => classifyStartupFailureOutcome(error)
  );
}

const STARTUP_BACKGROUND_QUIET_MS = 500;

/** Refreshes the pending quiet window while a mounted input surface is active. */
export function deferStartupBackgroundWorkForInput(): void {
  startupBackgroundQuietTimer?.refresh();
}

/**
 * Starts detached warmups after focused input has been quiet. The input owner
 * refreshes the pending wait. First paint supplies a fixed deadline only for
 * parked sessions that never mount an input surface; active typing always wins
 * over speculative warmups.
 *
 * TUI-only: exec and daemon entrypoints never record `input_mounted` or
 * `first_paint`.
 */
export function waitForStartupBackgroundWindow(): Promise<void> {
  startupBackgroundWindowPromise ??= new Promise<void>((resolve) => {
    let opened = false;
    let inputMounted = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const open = (): void => {
      if (opened) return;
      opened = true;
      clearTimeout(startupBackgroundQuietTimer);
      clearTimeout(fallbackTimer);
      startupBackgroundQuietTimer = undefined;
      fallbackTimer = undefined;
      resolve();
    };

    void waitForStartupInputMounted().then(() => {
      if (opened) return;
      inputMounted = true;
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
      startupBackgroundQuietTimer = setTimeout(
        open,
        STARTUP_BACKGROUND_QUIET_MS
      );
      startupBackgroundQuietTimer.unref();
    });
    void waitForStartupFirstPaint().then(() => {
      if (opened || inputMounted) return;
      fallbackTimer = setTimeout(
        open,
        POST_FIRST_PAINT_BACKGROUND_FALLBACK_MS + STARTUP_BACKGROUND_QUIET_MS
      );
      fallbackTimer.unref();
    });
  });
  return startupBackgroundWindowPromise;
}

/**
 * Signals the isolated startup harness after deferred plugin reconciliation.
 *
 * The child receives only an opaque run token, never an arbitrary path. This
 * keeps the production code path inert while giving first-vs-second launch
 * probes a deterministic completion boundary before the first process exits.
 */
export async function recordStartupPerfPluginSyncCompletion(
  status: 'success' | 'error'
): Promise<void> {
  const env = getProcessEnvironment();
  const runId = env[EnvironmentVariable.FACTORY_STARTUP_PERF_RUN_ID]?.trim();
  if (runId === undefined || runId === '') return;
  if (!STARTUP_PERF_RUN_ID_PATTERN.test(runId)) {
    throw new MetaError('Invalid startup performance run ID');
  }
  if (
    env[EnvironmentVariable.FACTORY_TELEMETRY_INGEST_BASE_URL] !== undefined
  ) {
    // Only traced diagnostics flush here; no-trace runs use shutdown's flush.
    const { CliTelemetryClient } = await import('@/utils/cliTelemetryClient');
    await CliTelemetryClient.getInstance().forceFlush();
  }
  // Perf-harness contract shared with perf-engine/postUpdateStartup.ts; the
  // marker lives outside the operational roots and is never written sealed.
  const directory = path.join(
    getFactoryHome(),
    getFactoryDirName(),
    STARTUP_PERF_MARKER_DIR
  );
  await fs.promises.mkdir(directory, { recursive: true });
  await fs.promises.writeFile(
    path.join(directory, `${runId}.plugin-sync`),
    `${status}\n`,
    { flag: 'wx' }
  );
}

/** Records a once-only lifecycle milestone as a startup root-span event. */
export function recordStartupMilestone(milestone: StartupMilestone): void {
  recordStartupTraceMilestone(milestone);
}

/**
 * Marks a non-TUI entrypoint (exec, daemon) ready: records the `ready`
 * milestone and closes the startup root span. The user-facing exec
 * entrypoint opts into projecting total startup latency from this point.
 */
export function markStartupReady(options?: {
  emitTotalLatency?: boolean;
}): void {
  if (options?.emitTotalLatency) {
    emitTotalLatencyOnReady = true;
  }
  recordStartupMilestone('ready');
  closeStartupRoot();
}

/**
 * Closes the startup root as failed. Entrypoint catch paths call this
 * before exiting so the root span (with its failure status) is ended and
 * exportable instead of staying open forever. No-op after a success close.
 */
export function markStartupFailed(error: unknown): void {
  closeStartupRoot(classifyStartupFailureOutcome(error));
}

/**
 * Shutdown backstop: closes the startup root with an `exit_before_ready`
 * milestone when the process exits without ever reaching a readiness or
 * failure call (early-return commands, unexpected exits). Runs right
 * before the shutdown trace flush so no process can leak an unclosed
 * startup root. No-op when the root already closed.
 */
export function ensureStartupRootClosedForShutdown(): void {
  if (getStartupTraceRecorder().isRootClosed()) return;
  recordStartupMilestone('exit_before_ready');
  closeStartupRoot();
}

/**
 * Begins a recorder-backed startup phase that owns a frozen KR metric but
 * cannot be expressed as one wrapped promise (multi-exit flows, completions
 * that arrive in later callbacks). The handle is the only timing source:
 * `end` projects the metric from the recorder record and `emitInterim`
 * reports progress snapshots against the same start instant.
 */
export function beginStartupMetricPhase(
  metric: string,
  phaseOptions: StartupMetricPhaseOptions = {}
): StartupMetricPhase {
  const recorder = getStartupTraceRecorder();
  const operationId = recorder.beginOperation({
    name: SpanName.CLI_STARTUP_PHASE,
    phase: startupPhaseFromMetric(metric),
    ...(phaseOptions.join !== undefined ? { join: phaseOptions.join } : {}),
  });
  const startMonoMs = performance.now();
  let ended = false;
  return {
    runInContext<T>(operation: () => T): T {
      return recorder.runInOperationContext(operationId, operation);
    },
    emitInterim(labels: MetricLabels = {}): void {
      if (ended) return;
      emitStartupPhaseMetric(metric, performance.now() - startMonoMs, labels);
    },
    end(
      labels?: MetricLabels,
      endOptions?: { failed?: boolean; attributes?: Attributes }
    ): number | undefined {
      if (ended) return undefined;
      ended = true;
      // Returns the recorder-owned duration so call sites can log it without
      // running a duplicate wall clock beside the recorder.
      return endOperationWithMetric(
        operationId,
        metric,
        labels ?? {},
        endOptions?.failed
          ? StartupOperationOutcome.Error
          : StartupOperationOutcome.Success,
        startMonoMs,
        endOptions?.attributes
      );
    },
    detach(): void {
      if (ended) return;
      getStartupTraceRecorder().detachOperation(operationId);
    },
    endWithoutMetric(): void {
      if (ended) return;
      ended = true;
      recorder.endOperation(operationId, {
        outcome: StartupOperationOutcome.Success,
      });
    },
  };
}
