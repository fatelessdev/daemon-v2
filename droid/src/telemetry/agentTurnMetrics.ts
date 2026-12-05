/**
 * Per-turn product metrics emitted alongside every AgentTurnCompleted event
 * for a turn that started.
 *
 * A session accumulates tool-call counts and user-elicitation pauses as they
 * happen; `emitAgentTurnCompletedMetrics` snapshots and resets the
 * accumulator when the turn's completion notification is emitted. Pauses are
 * intersected with the emitting turn's own window, so a pause spanning a
 * turn boundary is split exactly and time paused between turns is charged to
 * neither turn. Tool-call counts recorded between turns (e.g. a durable
 * Script run dispatching an inner tool after its starting turn already
 * completed) roll into the next completed turn for that session instead of
 * being dropped.
 *
 * Label discipline: the aggregated OTel stream keeps only the allowlisted
 * dimensions (`outcome`, `modelId`, `reasoningEffort`,
 * `toolCallCountBucket`); the join keys, exact measurements
 * (`sessionId`, `turnId`, counts, durations) and `originalOutcome` ride
 * the per-event leg only. See `PRODUCT_METRIC_ALLOWED_ATTRIBUTES` in
 * `@factory/logging`.
 */

import { DroidRuntime } from '@factory/droid-core/core/enums';
import {
  scriptCliTool,
  waitForScriptCliTool,
} from '@factory/droid-core/tools/definitions';
import { Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import { loggableModelRef } from '@factory/utils/llm';

import type { MissingApproverSource } from '@/exec/enums';
import type { ProcessStop } from '@/exec/types';
import { AgentTurnEnding, StopHookDecision } from '@/telemetry/agent/enums';
import {
  clearCompletedAgentTurnLatency,
  getAgentTurnLatencySnapshot,
  resetAgentTurnLatencyForTesting,
} from '@/telemetry/agent/turnLatency';
import type { AgentTurnExit } from '@/telemetry/agent/types';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { getCustomerTelemetrySessionId } from '@/telemetry/customer/CustomerTelemetryContext';
import { AttributeName, MetricName } from '@/telemetry/customer/enums';
import type { ConnectorCatalogCacheStatus } from '@/tools/executors/client/connectors/enums';
import { ToolExecutionSurface } from '@/utils/toolAvailability/enums';
import { getToolCategory } from '@/utils/toolCatalog';

import type { DroidMode } from '@factory/common/shared';
import type { LlmFailureFacts } from '@factory/droid-core/llms/errors';
import type { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import type { AutonomyMode } from '@factory/droid-sdk-core/protocol/shared';

/**
 * Script orchestration tools are excluded from the direct count: a Script
 * call's real work is the inner tools it dispatches, which are counted with
 * `surface: 'script'` from the REPL bridge instead.
 */
const SCRIPT_ORCHESTRATION_TOOL_NAMES = new Set<string>([
  scriptCliTool.llmId,
  waitForScriptCliTool.llmId,
]);

/**
 * Script and WaitForScript are internal orchestration that customer telemetry
 * never shows; their nested calls are reported as ordinary tool calls instead.
 */
export function isScriptOrchestrationTool(toolName: string): boolean {
  return SCRIPT_ORCHESTRATION_TOOL_NAMES.has(toolName);
}

interface AgentTurnMetricsState {
  directToolCallCount: number;
  scriptToolCallCount: number;
  failedToolCallCount: number;
  connectorCatalogResolutions: Map<
    string,
    { durationMs: number; cacheStatus: ConnectorCatalogCacheStatus }
  >;
}

const stateBySession = new Map<string, AgentTurnMetricsState>();

function getOrCreateState(sessionId: string): AgentTurnMetricsState {
  let state = stateBySession.get(sessionId);
  if (!state) {
    state = {
      directToolCallCount: 0,
      scriptToolCallCount: 0,
      failedToolCallCount: 0,
      connectorCatalogResolutions: new Map(),
    };
    stateBySession.set(sessionId, state);
  }
  return state;
}

export function recordAgentTurnConnectorCatalogResolution({
  sessionId,
  turnId,
  durationMs,
  cacheStatus,
}: {
  sessionId: string;
  turnId: string;
  durationMs: number;
  cacheStatus: ConnectorCatalogCacheStatus;
}): void {
  getOrCreateState(sessionId).connectorCatalogResolutions.set(turnId, {
    durationMs,
    cacheStatus,
  });
}

function resolveSessionId(sessionId: string | undefined): string | undefined {
  if (sessionId) {
    return sessionId;
  }
  return getCustomerTelemetrySessionId() ?? undefined;
}

interface ToolCallRecordParams {
  sessionId: string | undefined;
  toolName: string;
  surface: ToolExecutionSurface;
}

function resolveCountableState(
  params: ToolCallRecordParams
): AgentTurnMetricsState | undefined {
  const sessionId = resolveSessionId(params.sessionId);
  if (!sessionId) {
    return undefined;
  }
  if (
    params.surface === ToolExecutionSurface.Direct &&
    SCRIPT_ORCHESTRATION_TOOL_NAMES.has(params.toolName)
  ) {
    return undefined;
  }
  return getOrCreateState(sessionId);
}

/**
 * Record one executed tool call for the session's in-flight turn.
 *
 * Called from the shared dispatch pipeline in `agent/tools.ts` only once a
 * call is accepted for execution (preflight, tool resolution, and permission
 * checks all passed), so denied or unresolvable calls are never counted.
 * `surface: 'direct'` is a tool call the model issued directly;
 * Script/WaitForScript themselves are skipped there. `surface: 'script'` is
 * an inner tool dispatched by a running Script program.
 */
export function recordAgentTurnToolCall(params: ToolCallRecordParams): void {
  const state = resolveCountableState(params);
  if (!state) {
    return;
  }
  if (params.surface === ToolExecutionSurface.Direct) {
    state.directToolCallCount += 1;
  } else {
    state.scriptToolCallCount += 1;
  }
}

/**
 * Record that an already-dispatched tool call failed (the executor surfaced
 * a model-visible error rather than a result). Counted in addition to the
 * dispatch count, so `failedToolCallCount / toolCallCount` is the turn's
 * tool failure rate: a counterweight that separates high tool-call turns
 * doing productive work from speculative "shotgun" dispatching that mostly
 * errors out. User-initiated aborts are excluded at the call site, and tools
 * whose dispatch was never counted (Script orchestration on the direct
 * surface) are skipped here symmetrically so the rate cannot exceed 1.
 */
export function recordAgentTurnToolCallFailure(
  params: ToolCallRecordParams
): void {
  const state = resolveCountableState(params);
  if (!state) {
    return;
  }
  state.failedToolCallCount += 1;
}

/** Bounded label so the aggregated stream can slice by tool intensity. */
function getToolCallCountBucket(count: number): string {
  if (count === 0) return '0';
  if (count === 1) return '1';
  if (count <= 5) return '2_5';
  if (count <= 10) return '6_10';
  return '11_plus';
}

/**
 * Clears both tool-count metrics and latency pauses for one completed turn.
 *
 * Call only after the turn snapshot is emitted, or when its trace closes
 * without an authoritative completion event.
 */
export function clearCompletedAgentTurnMetrics(sessionId: string): void {
  stateBySession.delete(sessionId);
  clearCompletedAgentTurnLatency(sessionId);
}

/**
 * Emit the per-turn Metrics snapshot and reset the session's accumulator.
 * Called from the single AgentTurnCompleted emission point so the metric and
 * the notification always travel together.
 *
 * Elicitation is the intersection of the pause union with the turn window
 * `[turnStartedAtMs, now]`: a pause opened before the turn (e.g. a Script
 * permission prompt spanning a turn boundary) only charges the slice inside
 * this turn, and time paused between turns charges neither turn. Since the
 * pause windows are disjoint and clipped to the window, the subtraction can
 * never go negative.
 */
export function emitAgentTurnCompletedMetrics(params: {
  sessionId: string;
  turnId: string;
  reason: AgentTurnCompletionReason;
  turnStartedAtMs: number | undefined;
  /** How the agent loop ended the turn; absent where no loop recorded it. */
  turnExit?: AgentTurnExit;
  /** Facts of the failure the turn's reason was classified from, when it carries them. */
  failureFacts?: LlmFailureFacts;
  noApproverSource?: MissingApproverSource;
  processStop?: ProcessStop;
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  /** Distinct earlier outcomes of the turn that differ from `reason`, comma-separated in first-observed order. */
  originalOutcome?: string;
}): void {
  // Turn metrics measure from the turn's start. Completions emitted without
  // one close messages that were accepted but never started (queued when the
  // worker shut down, vetoed by a prompt hook, refused before the loop).
  // Counting them added 0 ms turns under the session's model, and resetting
  // the accumulator would drop tool calls owed to the next turn.
  if (params.turnStartedAtMs === undefined) {
    return;
  }
  const state = stateBySession.get(params.sessionId);
  const now = Date.now();
  const windowStartMs = Math.min(params.turnStartedAtMs, now);
  const totalDurationMs = now - windowStartMs;

  const latency = getAgentTurnLatencySnapshot(
    params.sessionId,
    windowStartMs,
    now
  );
  const elicitationMs = latency.humanWaitMs;
  const directToolCallCount = state?.directToolCallCount ?? 0;
  const scriptToolCallCount = state?.scriptToolCallCount ?? 0;
  const failedToolCallCount = state?.failedToolCallCount ?? 0;
  const connectorCatalogResolution = state?.connectorCatalogResolutions.get(
    params.turnId
  );
  clearCompletedAgentTurnMetrics(params.sessionId);

  const toolCallCount = directToolCallCount + scriptToolCallCount;
  const activeDurationMs = latency.activeMs;
  const modelId = loggableModelRef(params.modelId);
  const labels = {
    outcome: params.reason,
    sessionId: params.sessionId,
    turnId: params.turnId,
    ...(modelId !== undefined && { modelId }),
    ...(params.reasoningEffort !== undefined && {
      reasoningEffort: params.reasoningEffort,
    }),
    toolCallCountBucket: getToolCallCountBucket(toolCallCount),
    toolCallCount,
    directToolCallCount,
    scriptToolCallCount,
    failedToolCallCount,
    elicitationDurationMs: Math.round(elicitationMs),
    totalDurationMs: Math.round(totalDurationMs),
  };
  Metrics.recordHistogram(
    Metric.AGENT_TURN_LATENCY_MS,
    Math.round(activeDurationMs),
    {
      ...labels,
      ...(params.originalOutcome !== undefined && {
        originalOutcome: params.originalOutcome,
      }),
      turnEnding: params.turnExit?.ending ?? AgentTurnEnding.Unknown,
      stopHookDecision:
        params.turnExit?.stopHookDecision ?? StopHookDecision.Unknown,
      ...(params.turnExit?.errorType !== undefined && {
        errorType: params.turnExit.errorType,
      }),
      ...params.failureFacts,
      ...(params.noApproverSource !== undefined && {
        noApproverSource: params.noApproverSource,
      }),
      ...(params.processStop?.cause !== undefined && {
        stopCause: params.processStop.cause,
      }),
      ...(params.processStop?.timedOut && { timedOut: 'true' }),
      ...(params.processStop?.waitKind !== undefined && {
        kind: params.processStop.waitKind,
      }),
    }
  );
  Metrics.recordHistogram(
    Metric.AGENT_TURN_TOOL_CALL_COUNT,
    toolCallCount,
    labels
  );
  if (connectorCatalogResolution) {
    Metrics.recordHistogram(
      Metric.CONNECTOR_CATALOG_RESOLUTION_LATENCY_MS,
      connectorCatalogResolution.durationMs,
      {
        ...labels,
        cacheStatus: connectorCatalogResolution.cacheStatus,
      }
    );
  }
}

/** Test-only: drop all per-session accumulators. */
export function resetAgentTurnMetricsForTesting(): void {
  stateBySession.clear();
  resetAgentTurnLatencyForTesting();
}

/**
 * Latency and invocation metrics for one tool call that ran. Only the internal
 * histogram carries the surface or sees Script itself; customer metrics never
 * distinguish direct calls from Script-nested ones.
 */
export function recordToolExecutionMetrics({
  toolName,
  latencyMs,
  succeeded,
  surface,
  autonomyMode,
  environmentType,
}: {
  toolName: string;
  latencyMs: number;
  succeeded: boolean;
  surface: ToolExecutionSurface;
  autonomyMode: AutonomyMode;
  environmentType: DroidMode;
}): void {
  Metrics.recordHistogram(
    Metric.DROID_MODE_TOOL_EXECUTION_LATENCY,
    latencyMs / 1000,
    {
      toolId: toolName,
      runtime: DroidRuntime.Local,
      isError: !succeeded,
      surface,
    }
  );
  if (isScriptOrchestrationTool(toolName)) return;
  const customerMetricAttrs = {
    [AttributeName.TOOL_NAME]: toolName,
    [AttributeName.TOOL_CATEGORY]: getToolCategory(toolName),
    [AttributeName.TOOL_RUNTIME]: DroidRuntime.Local,
    [AttributeName.TOOL_SUCCEEDED]: succeeded,
    [AttributeName.AUTONOMY_MODE]: autonomyMode,
    [AttributeName.ENVIRONMENT_TYPE]: environmentType,
  };
  CustomerMetrics.recordHistogram(
    MetricName.TOOL_EXECUTION_TIME,
    latencyMs,
    customerMetricAttrs
  );
  CustomerMetrics.addToCounter(
    MetricName.TOOL_INVOCATIONS,
    1,
    customerMetricAttrs
  );
}
