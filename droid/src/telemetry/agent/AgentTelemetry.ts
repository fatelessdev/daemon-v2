/**
 * Agent-loop trace: one `droid.turn` root span per user turn, with
 * `droid.llm_call <model>` and `droid.tool_execution <tool>` children. Tool
 * spans are siblings of the LLM calls that requested them, never nested
 * inside one.
 *
 * Structural spans are mirrored to Factory and, when configured, the
 * organization's collector. Message and tool content is written only to the
 * customer span and only when the content gate is enabled.
 */

import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  context as otelContext,
  trace as otelTrace,
  type Attributes,
  type Context,
  type Span,
  type Tracer,
} from '@opentelemetry/api';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { ScriptFailureCategory } from '@factory/common/session';
import { visibleMessageContent } from '@factory/daemon-sdk';
import { scriptCliTool } from '@factory/droid-core/tools/definitions';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageVisibility,
  type FactoryDroidMessage,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { MCP_TOOL_NAME_SEPARATOR } from '@factory/droid-sdk-core/protocol/tools';
import { logException, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import { OtelTracing, SpanAttribute, SpanName } from '@factory/logging/tracing';
import { getStartupTraceRecorder } from '@factory/logging/tracing/startup';
import { getFlag } from '@factory/runtime/feature-flags';
import { assertNever } from '@factory/utils/errors';
import { isAbortError } from '@factory/utils/function';
import { loggableModelRef } from '@factory/utils/llm';
import {
  parseScriptCall,
  toolResultDisplayText,
} from '@factory/utils/messages';

import {
  AgentEvent,
  subscribeToAgentEventsAcrossScopes,
} from '@/events/AgentEventBus';
import {
  ATTRIBUTE_TRUNCATION_SUFFIX,
  ASK_USER_WAIT_SPAN_NAME,
  INFERENCE_REQUEST_SPAN_NAME,
  ITERATION_SPAN_NAME,
  LLM_CALL_SPAN_PREFIX,
  MAX_ATTRIBUTE_LENGTH,
  MAX_TRACKED_SESSION_ENTRIES,
  MESSAGE_PREPARATION_SPAN_NAME,
  PERMISSION_WAIT_SPAN_NAME,
  SPAN_NAME_SUBJECT_REGEX,
  TOOL_SEQUENCE_SPAN_NAME,
  TOOL_EXECUTION_SPAN_PREFIX,
  TURN_INITIALIZATION_SPAN_NAME,
  TURN_INITIALIZATION_STEP_SPAN_PREFIX,
  TURN_IDLE_CLOSE_DELAY_MS,
  TURN_SPAN_NAME,
  TURN_WRAP_UP_SPAN_NAME,
} from '@/telemetry/agent/constants';
import {
  AgentLifecycleErrorType,
  AgentPhaseOutcome,
  AgentSpanAttribute,
  AgentSpanType,
  type AgentTurnKind,
  AgentWaitKind,
  AgentWaitLifecycleOutcome,
  type PreTurnStep,
  PreTurnStepOutcome,
  ToolDecision,
  ToolSpanErrorType,
} from '@/telemetry/agent/enums';
import {
  isSpanContentEnabled,
  sanitizeToolName,
  sanitizeToolUseId,
} from '@/telemetry/agent/spanContentGate';
import {
  getAgentTurnLatencySnapshot,
  withAgentTurnElicitation,
} from '@/telemetry/agent/turnLatency';
import type {
  AgentInitializationStepOptions,
  AgentPhaseSpanHandle,
  AgentSpanEndOptions,
  AgentTraceSink,
  AgentWaitOptions,
  AgentWaitOutcome,
  AgentWaitSpanHandle,
  AgentWrapUpStepOptions,
  FactoryAgentTraceSink,
  LlmCallOutcome,
  LlmCallSpanHandle,
  LlmCallSpanOptions,
  PreTurnStepOptions,
  ToolExecutionOutcome,
  ToolExecutionSpanHandle,
  ToolSpanOptions,
} from '@/telemetry/agent/types';
import {
  clearCompletedAgentTurnMetrics,
  isScriptOrchestrationTool,
  resetAgentTurnMetricsForTesting,
} from '@/telemetry/agentTurnMetrics';
import { getCustomerTelemetrySessionId } from '@/telemetry/customer/CustomerTelemetryContext';
import {
  GenAiOperationName,
  GenAiTokenType,
  type GenAiProviderName,
} from '@/telemetry/genai/enums';
import { GenAiMetrics } from '@/telemetry/genai/GenAiMetrics';
import { deriveProviderName } from '@/telemetry/genai/semconv';
import { getVisibleAssistantText } from '@/utils/cleanMessage';
import { isStringResult } from '@/utils/isStringResult';

import type { TokenUsage } from '@factory/common/session/settings';
import type { TelemetrySettings } from '@factory/common/settings';

enum AgentTraceSinkFailureReason {
  CustomerWrite = 'customer_write',
  MirroredWrite = 'mirrored_write',
  SpanStart = 'span_start',
  TracerLookup = 'tracer_lookup',
}

const reportedPartialSinkFailures = new Set<AgentTraceSinkFailureReason>();

function reportPartialSinkFailure(
  error: unknown,
  reason: AgentTraceSinkFailureReason
): void {
  if (reportedPartialSinkFailures.has(reason)) return;
  reportedPartialSinkFailures.add(reason);
  logException(error, '[AgentTelemetry] Trace sink failure', { reason });
}

class MirroredSpan {
  private readonly customerSpan: Span | undefined;

  private readonly factorySpan: Span | undefined;

  private ended = false;

  constructor(customerSpan?: Span, factorySpan?: Span) {
    this.customerSpan = customerSpan;
    this.factorySpan = factorySpan;
  }

  get isRecording(): boolean {
    return this.customerSpan !== undefined || this.factorySpan !== undefined;
  }

  get customer(): Span | undefined {
    return this.customerSpan;
  }

  get factory(): Span | undefined {
    return this.factorySpan;
  }

  get factoryContext(): Context | undefined {
    return this.factorySpan
      ? otelTrace.setSpan(ROOT_CONTEXT, this.factorySpan)
      : undefined;
  }

  private apply(operation: (span: Span) => void): void {
    this.applyBySink(operation, operation);
  }

  private applyBySink(
    customerOperation: (span: Span) => void,
    factoryOperation: (span: Span) => void
  ): void {
    let firstError: unknown;
    let succeeded = false;
    for (const [span, operation] of [
      [this.customerSpan, customerOperation],
      [this.factorySpan, factoryOperation],
    ] as const) {
      if (!span) continue;
      try {
        operation(span);
        succeeded = true;
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError === undefined) return;
    if (!succeeded) throw firstError;
    reportPartialSinkFailure(
      firstError,
      AgentTraceSinkFailureReason.MirroredWrite
    );
  }

  setAttribute(key: string, value: string | number | boolean): void {
    if (this.ended) return;
    this.apply((span) => span.setAttribute(key, value));
  }

  setSinkAttributes({
    key,
    customerValue,
    factoryValue,
  }: {
    key: string;
    customerValue: string;
    factoryValue: string;
  }): void {
    if (this.ended) return;
    this.applyBySink(
      (span) => span.setAttribute(key, customerValue),
      (span) => span.setAttribute(key, factoryValue)
    );
  }

  setCustomerAttribute(key: string, value: string): void {
    if (this.ended || !this.customerSpan) return;
    try {
      this.customerSpan.setAttribute(key, value);
    } catch (error) {
      reportPartialSinkFailure(
        error,
        AgentTraceSinkFailureReason.CustomerWrite
      );
    }
  }

  setStatus(status: { code: SpanStatusCode }): void {
    if (this.ended) return;
    this.apply((span) => span.setStatus(status));
  }

  end(endTime?: number): void {
    if (this.ended) return;
    this.ended = true;
    const timestamp =
      endTime ?? getStartupTraceRecorder().monotonicToUnixMs(performance.now());
    this.apply((span) => span.end(timestamp));
  }
}

interface TurnRecord {
  span: MirroredSpan;
  /**
   * Id of the turn this span covers, when the caller knew one. Completion
   * events name their turn, and only the matching one may close this span.
   */
  turnId?: string;
  /** Wall clock at turn open, for the `invoke_agent` duration metric. */
  startedAtMs: number;
  llmCalls: number;
  toolCalls: number;
  /**
   * Every user message of the turn, joined into one content attribute and
   * capped at the attribute budget so a long turn does not rebuild and retain
   * an ever-growing string.
   */
  userMessage: string;
  iterationSequence: number;
  initializationSpan?: MirroredSpan;
  currentIterationSpan?: MirroredSpan;
  currentMessagePreparationSpan?: MirroredSpan;
  currentToolSequenceSpan?: MirroredSpan;
  currentWrapUpSpan?: MirroredSpan;
  /** In-flight LLM, inference, tool, and human-wait leaves. */
  activeLeafSpans: Set<MirroredSpan>;
  /** In-flight tool spans by tool use id, so nested Script calls can find their parent. */
  openToolSpans: Map<string, MirroredSpan>;
  /** Pending close armed by the idle transition; cleared when it lands. */
  idleCloseTimer?: ReturnType<typeof setTimeout>;
  /**
   * Idle boundary in the metric wall clock and anchored span clock. The
   * fallback excludes its grace timer from both, even if wall time drifts.
   */
  idleArmedAt?: { wallMs: number; spanTimeMs: number };
}

interface TurnEndPayload {
  /** Turn the completion describes; absent on the fallback closes. */
  turnId?: string;
  reason: AgentTurnCompletionReason;
  tokenUsage: TokenUsage;
  durationMs: number;
}

interface StartMirroredSpanOptions {
  name: string;
  factoryName?: string;
  attributes?: Attributes;
  customerParent?: Span;
  factoryParent?: Span;
  factoryParentContext?: Context;
}

interface StartFactorySpanOptions {
  name: string;
  attributes?: Attributes;
  parent?: Span;
}

type SpanFailure =
  | 'turn_start'
  | 'turn_parent_lookup'
  | 'turn_user_message'
  | 'turn_end'
  | 'llm_call_start'
  | 'llm_call_ttft'
  | 'llm_call_end'
  | 'tool_execution_start'
  | 'tool_execution_end'
  | 'tool_rejected'
  | 'phase_start'
  | 'phase_end'
  | 'wait_start';

/**
 * Terminal reasons that describe how a turn ended rather than a failure.
 * Everything else marks the turn span ERROR, so a reason added later is
 * reported until it is classified here.
 */
const NON_ERROR_TURN_REASONS: ReadonlySet<AgentTurnCompletionReason> = new Set([
  AgentTurnCompletionReason.Completed,
  AgentTurnCompletionReason.SpecHandoff,
  AgentTurnCompletionReason.Cancelled,
  AgentTurnCompletionReason.PermissionRejected,
  AgentTurnCompletionReason.ProcessExit,
  AgentTurnCompletionReason.NoApproverAvailable,
]);

const NOOP_LLM_CALL_SPAN: LlmCallSpanHandle = {
  recordFirstToken: () => {},
  startInferenceRequest: () => {},
  endInferenceRequest: () => {},
  end: () => {},
};

const NOOP_PHASE_SPAN: AgentPhaseSpanHandle = { end: () => {} };
const NOOP_WAIT_SPAN: AgentWaitSpanHandle = { end: () => {} };

const NOOP_TOOL_EXECUTION_SPAN: ToolExecutionSpanHandle = { end: () => {} };

let sink: AgentTraceSink | null = null;
let factorySink: FactoryAgentTraceSink | null = null;
let managedTelemetrySettings: TelemetrySettings | undefined;
let unsubscribe: (() => void) | null = null;

const turnsBySession = new Map<string, TurnRecord>();
const turnSequenceBySession = new Map<string, number>();

/**
 * Runs `operation`, reporting rather than propagating a throw: telemetry may
 * never take down the agent loop it observes.
 */
function runSafely<T>(reason: SpanFailure, operation: () => T, fallback: T): T {
  try {
    return operation();
  } catch (error) {
    logException(error, '[AgentTelemetry] Failed to record agent trace', {
      reason,
    });
    return fallback;
  }
}

const recordSafely = (reason: SpanFailure, operation: () => void): void =>
  runSafely(reason, operation, undefined);

/**
 * The Factory process envelope (`cli.exec` in top-level exec, nothing in
 * other modes) for Factory-only spans that open outside any request.
 */
function factoryTraceParentContext(): Context | undefined {
  return runSafely(
    'turn_parent_lookup',
    () => factorySink?.getAgentTraceParentContext?.(),
    undefined
  );
}

const createSpanSafely = (
  reason: SpanFailure,
  create: () => MirroredSpan | null
): MirroredSpan | null => runSafely(reason, create, null);

function bumpTurnCounter(
  sessionId: string,
  counter: 'llmCalls' | 'toolCalls'
): void {
  const turn = turnsBySession.get(sessionId);
  if (turn) turn[counter]++;
}

/** Next turn number for the session, recorded for the turn after it. */
function nextTurnSequence(sessionId: string): number {
  const sequence = (turnSequenceBySession.get(sessionId) ?? 0) + 1;
  // Delete-then-set moves the key to the back: `set` on an existing key keeps
  // its original position, which would let a long-lived active session reach
  // the front and get evicted, resetting its sequence.
  turnSequenceBySession.delete(sessionId);
  turnSequenceBySession.set(sessionId, sequence);
  if (turnSequenceBySession.size > MAX_TRACKED_SESSION_ENTRIES) {
    // Map iterates in insertion order, so the first key is the session that
    // least recently started a turn.
    const oldest = turnSequenceBySession.keys().next();
    if (!oldest.done) turnSequenceBySession.delete(oldest.value);
  }
  return sequence;
}

/**
 * Cap a string attribute to the budget, marking the cut. Exported for the
 * TEMPORARY legacy emitter (`customer/CustomerEvents`, removal: FAC-21282),
 * which shares this budget.
 */
export function truncateAttribute(value: string): string {
  if (value.length <= MAX_ATTRIBUTE_LENGTH) return value;
  const max = Math.max(
    0,
    MAX_ATTRIBUTE_LENGTH - ATTRIBUTE_TRUNCATION_SUFFIX.length
  );
  return `${value.slice(0, max)}${ATTRIBUTE_TRUNCATION_SUFFIX}`;
}

/**
 * Reasoning left unclosed by a stream cut mid-block. The shared visible-text
 * helper answers "what did the user see", which is not the same question:
 * whatever it leaves behind, an unmatched `<thinking>` tail must never export
 * as assistant content.
 */
const UNTERMINATED_THINKING_REGEX = /<thinking>[\s\S]*$/i;

function stripUnterminatedThinking(text: string): string {
  return text.replace(UNTERMINATED_THINKING_REGEX, '').trim();
}

function buildSpanName(prefix: string, subject?: string): string {
  return subject && SPAN_NAME_SUBJECT_REGEX.test(subject)
    ? `${prefix} ${subject}`
    : prefix;
}

function isContentEnabled(): boolean {
  return isSpanContentEnabled({
    managedTelemetry: managedTelemetrySettings,
    hasDistinctCustomerTraceSink: sink?.hasDistinctCustomerTraceSink() ?? false,
  });
}

/**
 * Resolved live rather than cached: the sink is built before the org settings
 * and remote flags settle, and `getTracer` starts returning a tracer only once
 * the pipeline is enabled.
 */
function getCustomerAgentTracer(): Tracer | null {
  return sink?.getAgentTracer() ?? null;
}

function getFactoryAgentTracer(): Tracer | null {
  return factorySink?.getAgentTracer() ?? null;
}

function hasAnyAgentTracer(): boolean {
  let available = false;
  let firstError: unknown;
  try {
    available = getCustomerAgentTracer() !== null;
  } catch (error) {
    firstError = error;
  }
  try {
    available = getFactoryAgentTracer() !== null || available;
  } catch (error) {
    firstError ??= error;
  }
  if (firstError !== undefined) {
    if (!available) throw firstError;
    reportPartialSinkFailure(
      firstError,
      AgentTraceSinkFailureReason.TracerLookup
    );
  }
  return available;
}

function startMirroredSpan({
  name,
  factoryName,
  attributes,
  customerParent,
  factoryParent,
  factoryParentContext,
}: StartMirroredSpanOptions): MirroredSpan | null {
  const startTime = getStartupTraceRecorder().monotonicToUnixMs(
    performance.now()
  );
  let customerSpan: Span | undefined;
  let factorySpan: Span | undefined;
  let firstError: unknown;
  try {
    const customerTracer = getCustomerAgentTracer();
    customerSpan = customerTracer?.startSpan(
      name,
      { kind: SpanKind.INTERNAL, attributes, startTime },
      customerParent
        ? otelTrace.setSpan(ROOT_CONTEXT, customerParent)
        : ROOT_CONTEXT
    );
  } catch (error) {
    firstError = error;
  }
  try {
    const factoryTracer = getFactoryAgentTracer();
    factorySpan = factoryTracer?.startSpan(
      factoryName ?? name,
      { kind: SpanKind.INTERNAL, attributes, startTime },
      factoryParent
        ? otelTrace.setSpan(ROOT_CONTEXT, factoryParent)
        : (factoryParentContext ?? ROOT_CONTEXT)
    );
  } catch (error) {
    firstError ??= error;
  }
  if (firstError !== undefined) {
    if (!customerSpan && !factorySpan) throw firstError;
    reportPartialSinkFailure(firstError, AgentTraceSinkFailureReason.SpanStart);
  }
  const span = new MirroredSpan(customerSpan, factorySpan);
  return span.isRecording ? span : null;
}

function startFactorySpan({
  name,
  attributes,
  parent,
}: StartFactorySpanOptions): MirroredSpan | null {
  const tracer = getFactoryAgentTracer();
  const factorySpan = tracer?.startSpan(
    name,
    {
      kind: SpanKind.INTERNAL,
      attributes,
      startTime: getStartupTraceRecorder().monotonicToUnixMs(performance.now()),
    },
    parent ? otelTrace.setSpan(ROOT_CONTEXT, parent) : ROOT_CONTEXT
  );
  const span = new MirroredSpan(undefined, factorySpan ?? undefined);
  return span.isRecording ? span : null;
}

function startFactoryChildSpan(
  name: string,
  parent: MirroredSpan,
  attributes?: Attributes
): MirroredSpan | null {
  return startFactorySpan({
    name,
    attributes,
    parent: parent.factory,
  });
}

function setNumberAttributeIfPresent(
  span: MirroredSpan,
  key: AgentSpanAttribute,
  value: number | undefined
): void {
  if (value === undefined) return;
  span.setAttribute(key, value);
}

/**
 * Shape gate for `error.type`, which is on the agent-span allowlist and so
 * must never carry message text. `Error.name` is a mutable instance property that
 * providers and tools sometimes stuff with prose; anything that does not look
 * like an identifier is rejected. The constructor name is no substitute: the
 * shipped binary minifies class identifiers (bun `--minify` without
 * keep-names), while repo error classes assign `name` as a string literal,
 * which survives.
 */
const ERROR_TYPE_TOKEN_REGEX = /^[\w.$-]{1,64}$/;

function sanitizeErrorType(rawName: string | undefined): string | null {
  return rawName !== undefined && ERROR_TYPE_TOKEN_REGEX.test(rawName)
    ? rawName
    : null;
}

function classifyError(error: unknown): string {
  if (error instanceof Error) return sanitizeErrorType(error.name) ?? 'Error';
  return typeof error;
}

/**
 * A circular or otherwise unserializable tool input must not cost the span:
 * the empty string leaves the byte count at 0 and the input attribute empty
 * while everything else the span records still ships.
 */
function serializeToolInput(input: unknown): string {
  try {
    return JSON.stringify(input) ?? '';
  } catch {
    return '';
  }
}

/** Whether a Script call text carries an input block after a program line. */
function hasInterleavedInputBlocks(
  toolName: string,
  input: Record<string, unknown>
): boolean {
  if (toolName !== scriptCliTool.llmId || typeof input.script !== 'string') {
    return false;
  }
  try {
    return parseScriptCall(input.script).interleavedInputs === true;
  } catch {
    // A call text that does not decode never starts a run.
    return false;
  }
}

function startToolSpan(
  {
    sessionId,
    toolUseId,
    toolName,
    tool,
    input,
    decisionSource,
    blockedMs,
    parentToolUseId,
    scriptOnlyDirectCall,
  }: ToolSpanOptions,
  decision: ToolDecision
): MirroredSpan | null {
  const turn = turnsBySession.get(sessionId);
  if (!turn) return null;
  // A Script that already finished (a detached run outliving its call) has no
  // open span; its nested calls then fall back to the turn's own parents.
  const parentToolSpan =
    parentToolUseId === undefined
      ? undefined
      : turn.openToolSpans.get(parentToolUseId);
  // No buildSpanName here: a sanitized name always passes the subject gate,
  // placeholder included.
  const safeToolName = sanitizeToolName(toolName);
  // An MCP server names itself and its tools, so a server's tool name never
  // reaches Factory's span names. An admitted call is read by its
  // registration, since a connector's tool can share a server tool's name; a
  // call nothing was admitted for has only its name.
  const namesServerTool = tool
    ? tool.mcpIdentity !== undefined
    : safeToolName.includes(MCP_TOOL_NAME_SEPARATOR);
  const factoryToolName = namesServerTool ? 'mcp_tool' : safeToolName;
  const factoryParent =
    parentToolSpan?.factory ??
    turn.currentToolSequenceSpan?.factory ??
    turn.currentIterationSpan?.factory ??
    turn.span.factory;
  // Customer traces never show Script: its span is Factory-only, and its
  // nested calls sit directly under the turn like any other tool call.
  const span = isScriptOrchestrationTool(toolName)
    ? startFactorySpan({
        name: `${TOOL_EXECUTION_SPAN_PREFIX} ${factoryToolName}`,
        parent: factoryParent,
      })
    : startMirroredSpan({
        name: `${TOOL_EXECUTION_SPAN_PREFIX} ${safeToolName}`,
        factoryName: `${TOOL_EXECUTION_SPAN_PREFIX} ${factoryToolName}`,
        customerParent: turn.span.customer,
        factoryParent,
      });
  if (!span) return null;

  // Mirror of the end-path `finally`: the span exists from here on, and the
  // surrounding guard swallows a throw, so an unguarded write failure would
  // leave it open and unexportable forever. Ended-empty still exports.
  try {
    const serializedInput = serializeToolInput(input);
    span.setAttribute(AgentSpanAttribute.SpanType, AgentSpanType.ToolExecution);
    span.setAttribute(AgentSpanAttribute.SessionId, sessionId);
    span.setSinkAttributes({
      key: AgentSpanAttribute.ToolName,
      customerValue: safeToolName,
      factoryValue: factoryToolName,
    });
    span.setAttribute(
      AgentSpanAttribute.ToolUseId,
      sanitizeToolUseId(toolUseId)
    );
    span.setAttribute(AgentSpanAttribute.ToolDecision, decision);
    span.setAttribute(AgentSpanAttribute.ToolDecisionSource, decisionSource);
    span.setAttribute(
      AgentSpanAttribute.ToolInputBytes,
      Buffer.byteLength(serializedInput)
    );
    if (blockedMs !== undefined) {
      span.setAttribute(AgentSpanAttribute.ToolBlockedMs, blockedMs);
    }
    if (scriptOnlyDirectCall) {
      span.setAttribute(AgentSpanAttribute.ToolScriptOnlyDirectCall, true);
    }
    if (hasInterleavedInputBlocks(toolName, input)) {
      span.setAttribute(AgentSpanAttribute.ScriptInputBlocksInterleaved, true);
    }
    if (isContentEnabled()) {
      span.setCustomerAttribute(
        AgentSpanAttribute.ToolInput,
        truncateAttribute(serializedInput)
      );
    }
    return span;
  } catch (error) {
    span.end();
    throw error;
  }
}

/**
 * The tool result as the span records it: its size always, its text only when
 * the content gate is open.
 *
 * With the gate closed and a plain-string result the size is measured on the
 * raw string. Extraction exists to build the text, and its only effect on the
 * size is the whitespace it trims from the ends; running it to count bytes
 * nobody reads would scan every tool result of every turn for nothing.
 */
function readToolResult(
  outcome: ToolExecutionOutcome | undefined,
  contentEnabled: boolean
): { bytes: number; text: string | undefined } {
  const result = outcome?.result;
  if (!result) {
    const errorMessage = outcome?.errorMessage ?? '';
    return {
      bytes: Buffer.byteLength(errorMessage),
      text: contentEnabled ? errorMessage : undefined,
    };
  }
  if (!contentEnabled) {
    return {
      bytes: Buffer.byteLength(
        isStringResult(result) ? result : toolResultDisplayText(result)
      ),
      text: undefined,
    };
  }
  const text = toolResultDisplayText(result);
  return { bytes: Buffer.byteLength(text), text };
}

/**
 * The GenAI metrics of one finished LLM call: how long it took, when its first
 * chunk arrived (recorded separately, at that moment) and what it consumed.
 *
 * Token counts cross the same flag gate the span attributes cross, applied
 * here at the call site: `GenAiMetrics` records whatever it is handed.
 */
function recordLlmCallMetrics({
  startedAtMs,
  modelId,
  providerName,
  errorType,
  usage,
}: {
  startedAtMs: number;
  modelId: string | undefined;
  providerName: GenAiProviderName | undefined;
  errorType: string | undefined;
  /**
   * Structurally typed: the streaming result's token counts and the session's
   * are two separate shapes that agree on the two fields read here.
   */
  usage: { inputTokens?: number; outputTokens?: number } | undefined;
}): void {
  GenAiMetrics.recordOperationDuration({
    seconds: (Date.now() - startedAtMs) / 1000,
    providerName,
    requestModel: modelId,
    ...(errorType !== undefined ? { errorType } : {}),
  });

  if (!usage || !getFlag(FactoryFeatureFlags.SensitiveCustomerOtel)) return;
  const counts = [
    [GenAiTokenType.Input, usage.inputTokens],
    [GenAiTokenType.Output, usage.outputTokens],
  ] as const;
  for (const [tokenType, tokens] of counts) {
    if (typeof tokens !== 'number') continue;
    GenAiMetrics.recordTokenUsage({
      tokens,
      tokenType,
      operationName: GenAiOperationName.Chat,
      providerName,
      requestModel: modelId,
    });
  }
}

function closeTurnSpan(
  sessionId: string,
  options?: {
    payload?: TurnEndPayload;
    activeLeafErrorType?: AgentLifecycleErrorType;
  }
): void {
  const payload = options?.payload;
  const activeLeafErrorType =
    options?.activeLeafErrorType ?? AgentLifecycleErrorType.TurnClosed;
  const turn = turnsBySession.get(sessionId);
  if (!turn) return;
  // A completion naming another turn arrived late: the agent loop reports
  // idle before completion persistence finishes, so its event can land after
  // the next turn opened. Dropping it leaves the open turn to its own
  // completion rather than closing it with a predecessor's reason and tokens.
  if (
    payload?.turnId !== undefined &&
    turn.turnId !== undefined &&
    payload.turnId !== turn.turnId
  ) {
    return;
  }
  turnsBySession.delete(sessionId);
  if (turn.idleCloseTimer) clearTimeout(turn.idleCloseTimer);

  // A close without the authoritative event ends the turn at the idle
  // transition that armed the fallback: the grace the timer waited (and any
  // time an armed record sat before a shutdown sweep) is telemetry delay,
  // not turn time. An authoritative completion or interrupted wrap-up ends now.
  const endTimeMs =
    payload || turn.currentWrapUpSpan
      ? Date.now()
      : (turn.idleArmedAt?.wallMs ?? Date.now());
  const spanEndTimeMs =
    !payload && !turn.currentWrapUpSpan && turn.idleArmedAt
      ? turn.idleArmedAt.spanTimeMs
      : getStartupTraceRecorder().monotonicToUnixMs(performance.now());

  for (const leaf of [...turn.activeLeafSpans].reverse()) {
    recordSafely('phase_end', () => {
      try {
        leaf.setStatus({ code: SpanStatusCode.ERROR });
        leaf.setAttribute(AgentSpanAttribute.ErrorType, activeLeafErrorType);
      } finally {
        leaf.end(spanEndTimeMs);
      }
    });
    if (turn.currentWrapUpSpan === leaf) {
      turn.currentWrapUpSpan = undefined;
    }
  }
  turn.activeLeafSpans.clear();
  turn.openToolSpans.clear();

  for (const child of [
    turn.currentMessagePreparationSpan,
    turn.currentToolSequenceSpan,
    turn.currentIterationSpan,
    turn.currentWrapUpSpan,
    turn.initializationSpan,
  ]) {
    recordSafely('phase_end', () => {
      if (!child) return;
      try {
        child.setStatus({ code: SpanStatusCode.ERROR });
        child.setAttribute(AgentSpanAttribute.ErrorType, activeLeafErrorType);
      } finally {
        child.end(spanEndTimeMs);
      }
    });
  }

  // The record is gone, so nothing here runs twice: `end()` sits in a finally
  // because a throwing attribute or metric write would otherwise leave the
  // span open forever and drop it from the export.
  try {
    turn.span.setAttribute(AgentSpanAttribute.TurnLlmCalls, turn.llmCalls);
    turn.span.setAttribute(AgentSpanAttribute.TurnToolCalls, turn.toolCalls);
    const durationMs = payload
      ? Math.max(0, payload.durationMs)
      : Math.max(0, endTimeMs - turn.startedAtMs);
    const latency = getAgentTurnLatencySnapshot(
      sessionId,
      endTimeMs - durationMs,
      endTimeMs
    );
    turn.span.setAttribute(AgentSpanAttribute.TurnWallMs, latency.wallMs);
    turn.span.setAttribute(AgentSpanAttribute.TurnActiveMs, latency.activeMs);
    turn.span.setAttribute(
      AgentSpanAttribute.TurnHumanWaitMs,
      latency.humanWaitMs
    );
    turn.span.setAttribute(
      AgentSpanAttribute.TurnPermissionWaitMs,
      latency.permissionWaitMs
    );
    turn.span.setAttribute(
      AgentSpanAttribute.TurnAskUserWaitMs,
      latency.askUserWaitMs
    );

    const errorType =
      payload && !NON_ERROR_TURN_REASONS.has(payload.reason)
        ? payload.reason
        : undefined;

    if (payload) {
      // Read live: the flag arrives from the async fetch after telemetry
      // starts, and token counts must begin flowing on the first turn that
      // follows.
      if (getFlag(FactoryFeatureFlags.SensitiveCustomerOtel)) {
        const {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreationTokens,
        } = payload.tokenUsage;
        setNumberAttributeIfPresent(
          turn.span,
          AgentSpanAttribute.TokenInput,
          inputTokens
        );
        setNumberAttributeIfPresent(
          turn.span,
          AgentSpanAttribute.TokenOutput,
          outputTokens
        );
        setNumberAttributeIfPresent(
          turn.span,
          AgentSpanAttribute.TokenCacheRead,
          cacheReadTokens
        );
        setNumberAttributeIfPresent(
          turn.span,
          AgentSpanAttribute.TokenCacheWrite,
          cacheCreationTokens
        );
      }

      if (errorType !== undefined) {
        turn.span.setStatus({ code: SpanStatusCode.ERROR });
        turn.span.setAttribute(AgentSpanAttribute.ErrorType, errorType);
      }
    }

    // Before `end()`: that call runs the processors' `onEnd` synchronously,
    // and a throwing processor must not cost the turn its metrics.
    GenAiMetrics.recordInvokeAgent({
      durationSeconds: durationMs / 1000,
      inferenceCalls: turn.llmCalls,
      toolCalls: turn.toolCalls,
      ...(errorType !== undefined ? { errorType } : {}),
    });
  } finally {
    turn.span.end(spanEndTimeMs);
    if (!payload) clearCompletedAgentTurnMetrics(sessionId);
  }
}

/**
 * Opens the turn span for a session unless one is already open.
 *
 * Call it as early as a session id exists in a run: continuations re-enter the
 * agent loop within one logical turn, and the second call must keep the first
 * span rather than start a rival one. A turn still open from a previous run is
 * closed first, so its successor never nests underneath it.
 *
 * @param options.turnId - Id of the turn being opened. Recorded so a
 * completion event that names a different turn cannot close this span.
 * @param options.getCallingSessionId - Resolves the session that spawned this
 * one, for a subagent turn. A thunk rather than a value so the lookup runs
 * inside this function's crash guard: the agent loop owns the session graph,
 * and telemetry reading it back directly would invert the dependency.
 * @param options.factoryParentContext - Explicit Factory-only request parent.
 * JSON-RPC uses this to attach the turn to the inbound add-user-message span
 * without changing the customer trace hierarchy.
 */
export function ensureTurnStarted(
  sessionId: string,
  options?: {
    turnId?: string;
    kind?: AgentTurnKind;
    getCallingSessionId?: () => string | undefined;
    factoryParentContext?: Context;
  }
): void {
  if (!sessionId) return;
  recordSafely('turn_start', () => {
    const open = turnsBySession.get(sessionId);
    if (open) {
      // Idle already fired for this turn: the run that owned it is over, so a
      // caller starting work now belongs to the next turn.
      if (!open.idleCloseTimer) return;
      closeTurnSpan(sessionId);
    }

    if (!hasAnyAgentTracer()) return;

    const sequence = nextTurnSequence(sessionId);

    // Guarded separately from the surrounding recordSafely so a throwing
    // resolver costs only the parent linkage, not the whole turn span.
    const callingSessionId = options?.getCallingSessionId
      ? runSafely('turn_parent_lookup', options.getCallingSessionId, undefined)
      : undefined;
    const parentSessionId =
      callingSessionId ?? process.env.DROID_PARENT_SESSION_ID;
    const factoryParentContext =
      options?.factoryParentContext ?? factoryTraceParentContext();

    // ROOT_CONTEXT, not the ambient context: whatever span happens to be
    // active at the call site (CLI-startup tracing, instrumented libraries)
    // must not adopt the turn, which the trace contract promises is a root.
    const rootAttributes: Attributes = {
      [AgentSpanAttribute.SpanType]: AgentSpanType.Turn,
      [AgentSpanAttribute.SessionId]: sessionId,
      [AgentSpanAttribute.TurnSequence]: sequence,
      ...(options?.kind ? { [AgentSpanAttribute.TurnKind]: options.kind } : {}),
      ...(parentSessionId
        ? { [AgentSpanAttribute.TurnParentSessionId]: parentSessionId }
        : {}),
    };
    const span = startMirroredSpan({
      name: TURN_SPAN_NAME,
      attributes: rootAttributes,
      factoryParentContext,
    });
    if (!span) return;

    const initializationSpan = createSpanSafely('phase_start', () =>
      startFactorySpan({
        name: TURN_INITIALIZATION_SPAN_NAME,
        parent: span.factory,
        attributes: {
          [AgentSpanAttribute.SpanType]: AgentSpanType.TurnInitialization,
          [AgentSpanAttribute.SessionId]: sessionId,
          [AgentSpanAttribute.TurnSequence]: sequence,
        },
      })
    );

    turnsBySession.set(sessionId, {
      span,
      ...(options?.turnId !== undefined ? { turnId: options.turnId } : {}),
      startedAtMs: Date.now(),
      llmCalls: 0,
      toolCalls: 0,
      userMessage: '',
      iterationSequence: 0,
      activeLeafSpans: new Set(),
      openToolSpans: new Map(),
      ...(initializationSpan ? { initializationSpan } : {}),
    });

    if (turnsBySession.size > MAX_TRACKED_SESSION_ENTRIES) {
      // Map iterates in insertion order, so the first key is the turn that
      // opened longest ago. Close it rather than drop it: a turn whose end
      // event never arrived would otherwise leak an unexportable open span.
      const oldest = turnsBySession.keys().next();
      if (!oldest.done) closeTurnSpan(oldest.value);
    }
  });
}

/**
 * The public end options plus what only this module's pre-turn recorder
 * supplies: the outcome-named `error.type` of a step that resolved short
 * (timed out, degraded), which has no error to classify, and the endpoint its
 * duration sample measured.
 */
interface PhaseEndOptions<
  TOutcome extends string,
> extends AgentSpanEndOptions<TOutcome> {
  errorType?: PreTurnStepOutcome;
  endTime?: number;
}

function createPhaseHandle<TOutcome extends string>(
  span: MirroredSpan | null,
  onEnd?: () => void,
  outcomeAttribute: AgentSpanAttribute = AgentSpanAttribute.PhaseOutcome
): { end(options?: PhaseEndOptions<TOutcome>): void } {
  if (!span) return { end: () => {} };
  let ended = false;
  return {
    end: (options) => {
      if (ended) return;
      ended = true;
      recordSafely('phase_end', () => {
        try {
          if (options?.outcome) {
            span.setAttribute(outcomeAttribute, options.outcome);
          }
          if (options?.outcome === AgentPhaseOutcome.Error) {
            span.setStatus({ code: SpanStatusCode.ERROR });
          }
          const errorType =
            options?.errorType ??
            (options?.error !== undefined
              ? classifyError(options.error)
              : undefined);
          if (errorType !== undefined) {
            span.setStatus({ code: SpanStatusCode.ERROR });
            span.setAttribute(AgentSpanAttribute.ErrorType, errorType);
          }
        } finally {
          try {
            span.end(options?.endTime);
          } finally {
            onEnd?.();
          }
        }
      });
    },
  };
}

/**
 * Starts the next Factory-only iteration and supersedes any open iteration.
 *
 * Returns a no-op handle when the session has no open turn.
 */
export function startAgentIteration(sessionId: string): AgentPhaseSpanHandle {
  const turn = turnsBySession.get(sessionId);
  if (!turn) return NOOP_PHASE_SPAN;
  recordSafely('phase_end', () => turn.initializationSpan?.end());
  turn.initializationSpan = undefined;
  recordSafely('phase_end', () => turn.currentIterationSpan?.end());
  turn.iterationSequence += 1;
  const span = createSpanSafely('phase_start', () =>
    startFactoryChildSpan(ITERATION_SPAN_NAME, turn.span, {
      [AgentSpanAttribute.SpanType]: AgentSpanType.Iteration,
      [AgentSpanAttribute.SessionId]: sessionId,
      [AgentSpanAttribute.IterationIndex]: turn.iterationSequence,
    })
  );
  if (!span) return NOOP_PHASE_SPAN;
  turn.currentIterationSpan = span;
  return createPhaseHandle<AgentPhaseOutcome>(span, () => {
    if (turn.currentIterationSpan === span) {
      turn.currentIterationSpan = undefined;
    }
  });
}

async function runPhaseStep<T>({
  turn,
  span,
  run,
}: {
  turn: TurnRecord;
  span: MirroredSpan | null;
  run: () => T | Promise<T>;
}): Promise<T> {
  if (!span?.factory) return await run();
  turn.activeLeafSpans.add(span);
  const handle = createPhaseHandle<AgentPhaseOutcome>(span, () =>
    turn.activeLeafSpans.delete(span)
  );
  try {
    const result = await otelContext.with(
      otelTrace.setSpan(otelContext.active(), span.factory),
      run
    );
    handle.end({ outcome: AgentPhaseOutcome.Success });
    return result;
  } catch (error) {
    handle.end({
      error,
      outcome: isAbortError(error)
        ? AgentPhaseOutcome.Cancelled
        : AgentPhaseOutcome.Error,
    });
    throw error;
  }
}

/**
 * Records one bounded step on the turn-initialization path.
 *
 * The step is parented under `droid.turn.initialize`, so a trace makes the
 * pre-iteration critical path visible without logging user or catalog data.
 */
export async function withTurnInitializationStep<T>(
  options: AgentInitializationStepOptions<T>
): Promise<T> {
  const turn = turnsBySession.get(options.sessionId);
  if (!turn) return await options.run();
  const span = createSpanSafely('phase_start', () =>
    startFactoryChildSpan(
      `${TURN_INITIALIZATION_STEP_SPAN_PREFIX}.${options.step}`,
      turn.initializationSpan ?? turn.span,
      {
        [AgentSpanAttribute.SpanType]: AgentSpanType.TurnInitializationStep,
        [AgentSpanAttribute.SessionId]: options.sessionId,
        [AgentSpanAttribute.InitializationStep]: options.step,
      }
    )
  );
  return await runPhaseStep({ turn, span, run: options.run });
}

/** Runs a content-free Factory step under the currently open wrap-up phase. */
export async function withTurnWrapUpStep<T>(
  options: AgentWrapUpStepOptions<T>
): Promise<T> {
  const turn = options.sessionId
    ? turnsBySession.get(options.sessionId)
    : undefined;
  const parent = turn?.currentWrapUpSpan;
  if (!turn || !parent) return await options.run();
  const span = createSpanSafely('phase_start', () =>
    startFactoryChildSpan(`${TURN_WRAP_UP_SPAN_NAME}.${options.step}`, parent, {
      [AgentSpanAttribute.SpanType]: AgentSpanType.TurnWrapUpStep,
      [AgentSpanAttribute.SessionId]: options.sessionId,
      [AgentSpanAttribute.WrapUpStep]: options.step,
    })
  );
  return await runPhaseStep({ turn, span, run: options.run });
}

/**
 * How a pre-turn wait's span ends for the outcome its step settled with: the
 * one translation from the pre-turn outcome vocabulary into the phase
 * vocabulary every Factory phase span shares. A step that fell short is an
 * error naming its outcome on `error.type`; a cancellation is not an error.
 */
function preTurnWaitEnd(
  outcome: PreTurnStepOutcome | undefined
): PhaseEndOptions<AgentPhaseOutcome> {
  switch (outcome) {
    case undefined:
    case PreTurnStepOutcome.Released:
    case PreTurnStepOutcome.Cached:
      return { outcome: AgentPhaseOutcome.Success };
    case PreTurnStepOutcome.Cancelled:
      return { outcome: AgentPhaseOutcome.Cancelled };
    case PreTurnStepOutcome.TimedOut:
    case PreTurnStepOutcome.Degraded:
      return { outcome: AgentPhaseOutcome.Error, errorType: outcome };
    default:
      return assertNever(outcome);
  }
}

/**
 * Opens a step's `cli.pre_turn_wait` span on the process tracing client, the
 * scope its sibling CLI spans export under. The wait precedes the turn, so it
 * is never a turn child: it hangs under the active span when one is open (the
 * JSON-RPC request serving the turn, or an enclosing wait) and otherwise under
 * the Factory process envelope, so a renderless exec's waits sit in the
 * `cli.exec` waterfall rather than opening traces of their own.
 */
function startPreTurnWaitSpan(
  step: PreTurnStep,
  startTime: number
): MirroredSpan | null {
  const active = otelContext.active();
  const span = OtelTracing.startSpan(SpanName.CLI_PRE_TURN_WAIT, {
    parentContext: otelTrace.getSpan(active)
      ? active
      : (factoryTraceParentContext() ?? active),
    attributes: { [SpanAttribute.FACTORY_CLI_PRE_TURN_STEP]: step },
    startTime,
  });
  const mirrored = new MirroredSpan(undefined, span ?? undefined);
  return mirrored.isRecording ? mirrored : null;
}

/**
 * Runs one step on a session's pre-turn path and records it once: the same
 * two monotonic clock readings and the same outcome feed its
 * `pre_turn_step_duration_ms` sample and its `cli.pre_turn_wait` span, so
 * the two cannot disagree on how long it took or how it settled. The span's
 * timestamps take the startup recorder's anchor so the worker campaign can
 * place it against the turn.
 *
 * The sample is emitted, and `labelsOf` runs, when the step ends: the
 * record's timestamp is the step's end, which is how the perf harness
 * reconstructs the step's window from the record alone, and its keys name
 * the session current at that moment. A cancelled step records its duration
 * without an outcome. A step that throws records no sample: the turn never
 * starts, and the caller's error path owns that signal. Its span records an
 * abort as cancelled and any other throw as an error naming the error's
 * class, never the error itself.
 *
 * Telemetry never changes the step: a span that fails to start leaves `run`
 * to execute untraced, and one that fails to end is reported while the step
 * keeps its own settlement. `run` executes once.
 */
export async function recordPreTurnStep<T>({
  step,
  run,
  labelsOf,
}: PreTurnStepOptions<T>): Promise<T> {
  const recorder = getStartupTraceRecorder();
  const startedAt = performance.now();
  const span = createSpanSafely('phase_start', () =>
    startPreTurnWaitSpan(step, recorder.monotonicToUnixMs(startedAt))
  );
  const wait = createPhaseHandle<AgentPhaseOutcome>(span);
  let result: T;
  try {
    result = await (span?.factory
      ? otelContext.with(
          otelTrace.setSpan(otelContext.active(), span.factory),
          run
        )
      : run());
  } catch (error) {
    wait.end(
      isAbortError(error)
        ? preTurnWaitEnd(PreTurnStepOutcome.Cancelled)
        : { error, outcome: AgentPhaseOutcome.Error }
    );
    throw error;
  }
  const endedAt = performance.now();
  const { outcome, ...keys } = labelsOf(result);
  wait.end({
    ...preTurnWaitEnd(outcome),
    endTime: recorder.monotonicToUnixMs(endedAt),
  });
  Metrics.recordHistogram(
    Metric.PRE_TURN_STEP_DURATION_MS,
    Math.round(endedAt - startedAt),
    {
      phase: step,
      ...keys,
      ...(outcome !== undefined &&
        outcome !== PreTurnStepOutcome.Cancelled && { outcome }),
    }
  );
  return result;
}

/**
 * Starts Factory-only message preparation under the active iteration.
 *
 * A second call closes the previous preparation span. Returns a no-op handle
 * when the session has no open turn.
 */
export function startMessagePreparation(
  sessionId: string
): AgentPhaseSpanHandle {
  const turn = turnsBySession.get(sessionId);
  if (!turn) return NOOP_PHASE_SPAN;
  recordSafely('phase_end', () => turn.currentMessagePreparationSpan?.end());
  const span = createSpanSafely('phase_start', () =>
    startFactoryChildSpan(
      MESSAGE_PREPARATION_SPAN_NAME,
      turn.currentIterationSpan ?? turn.span,
      {
        [AgentSpanAttribute.SpanType]: AgentSpanType.MessagePreparation,
        [AgentSpanAttribute.SessionId]: sessionId,
      }
    )
  );
  if (!span) return NOOP_PHASE_SPAN;
  turn.currentMessagePreparationSpan = span;
  return createPhaseHandle<AgentPhaseOutcome>(span, () => {
    if (turn.currentMessagePreparationSpan === span) {
      turn.currentMessagePreparationSpan = undefined;
    }
  });
}

/** Ends the current Factory-only message-preparation span, if one is open. */
export function finishMessagePreparation(sessionId: string): void {
  const turn = turnsBySession.get(sessionId);
  recordSafely('phase_end', () => turn?.currentMessagePreparationSpan?.end());
  if (turn) turn.currentMessagePreparationSpan = undefined;
}

/**
 * Starts a Factory-only tool-sequence phase under the active iteration.
 *
 * Returns a no-op handle when the session has no open turn.
 */
export function startToolSequence(
  sessionId: string,
  toolCount: number
): AgentPhaseSpanHandle {
  const turn = turnsBySession.get(sessionId);
  if (!turn) return NOOP_PHASE_SPAN;
  const span = createSpanSafely('phase_start', () =>
    startFactoryChildSpan(
      TOOL_SEQUENCE_SPAN_NAME,
      turn.currentIterationSpan ?? turn.span,
      {
        [AgentSpanAttribute.SpanType]: AgentSpanType.ToolSequence,
        [AgentSpanAttribute.SessionId]: sessionId,
        [AgentSpanAttribute.ToolSequenceCount]: toolCount,
      }
    )
  );
  if (!span) return NOOP_PHASE_SPAN;
  turn.currentToolSequenceSpan = span;
  return createPhaseHandle<AgentPhaseOutcome>(span, () => {
    if (turn.currentToolSequenceSpan === span) {
      turn.currentToolSequenceSpan = undefined;
    }
  });
}

/**
 * Starts a Factory-only human-wait span under the narrowest active phase.
 *
 * Returns a no-op handle when the session has no open turn.
 */
export function startAgentWait(
  sessionId: string | undefined,
  kind: AgentWaitKind,
  toolCount?: number
): AgentWaitSpanHandle {
  if (!sessionId) return NOOP_WAIT_SPAN;
  const turn = turnsBySession.get(sessionId);
  if (!turn) return NOOP_WAIT_SPAN;
  const name =
    kind === AgentWaitKind.Permission
      ? PERMISSION_WAIT_SPAN_NAME
      : ASK_USER_WAIT_SPAN_NAME;
  const parent =
    turn.currentToolSequenceSpan ?? turn.currentIterationSpan ?? turn.span;
  const span = createSpanSafely('wait_start', () =>
    startFactoryChildSpan(name, parent, {
      [AgentSpanAttribute.SpanType]: AgentSpanType.HumanWait,
      [AgentSpanAttribute.SessionId]: sessionId,
      [AgentSpanAttribute.WaitKind]: kind,
      ...(toolCount !== undefined
        ? { [AgentSpanAttribute.WaitToolCount]: toolCount }
        : {}),
    })
  );
  if (!span) return NOOP_WAIT_SPAN;
  turn.activeLeafSpans.add(span);
  return createPhaseHandle<AgentWaitOutcome>(
    span,
    () => turn.activeLeafSpans.delete(span),
    AgentSpanAttribute.WaitOutcome
  );
}

/** Records a human wait as both a trace span and inactive turn latency. */
export async function withAgentWait<T>(
  options: AgentWaitOptions<T>
): Promise<T> {
  const sessionId =
    options.sessionId ?? getCustomerTelemetrySessionId() ?? undefined;
  const span = startAgentWait(sessionId, options.kind, options.toolCount);
  try {
    const result = await withAgentTurnElicitation(
      sessionId,
      options.run,
      options.kind
    );
    span.end({
      outcome:
        typeof options.successOutcome === 'function'
          ? options.successOutcome(result)
          : options.successOutcome,
    });
    return result;
  } catch (error) {
    span.end({
      error,
      outcome: AgentWaitLifecycleOutcome.CancelledOrFailed,
    });
    throw error;
  }
}

/**
 * Arms the fallback turn close. Interactive sessions never emit
 * AgentTurnCompleted, so the idle transition is their only turn boundary; the
 * delay lets the authoritative event, which carries token counts and the
 * terminal reason, close the turn first where it exists.
 */
function scheduleIdleTurnClose(sessionId: string): void {
  recordSafely('turn_end', () => {
    const turn = turnsBySession.get(sessionId);
    if (!turn || turn.idleCloseTimer) return;
    turn.idleArmedAt = {
      wallMs: Date.now(),
      spanTimeMs: getStartupTraceRecorder().monotonicToUnixMs(
        performance.now()
      ),
    };
    // Idle can be published before mission completion finishes. Keep the turn
    // open until its joined wrap-up work ends, then arm the idle fallback.
    if (turn.currentWrapUpSpan) return;
    const timer = setTimeout(() => {
      // Guarded inside the callback: a throw here lands on the event loop
      // seconds later, where nothing is left to catch it.
      recordSafely('turn_end', () => closeTurnSpan(sessionId));
    }, TURN_IDLE_CLOSE_DELAY_MS);
    // A pending close must not hold an otherwise finished process open.
    timer.unref?.();
    turn.idleCloseTimer = timer;
  });
}

/**
 * Starts Factory-only turn wrap-up after closing all earlier turn phases.
 *
 * The returned handle is a no-op when the session has no open turn.
 */
export function startTurnWrapUp(
  sessionId: string | undefined
): AgentPhaseSpanHandle {
  if (!sessionId) return NOOP_PHASE_SPAN;
  const turn = turnsBySession.get(sessionId);
  if (!turn) return NOOP_PHASE_SPAN;
  recordSafely('phase_end', () => turn.initializationSpan?.end());
  turn.initializationSpan = undefined;
  finishMessagePreparation(sessionId);
  recordSafely('phase_end', () => turn.currentToolSequenceSpan?.end());
  turn.currentToolSequenceSpan = undefined;
  recordSafely('phase_end', () => turn.currentIterationSpan?.end());
  turn.currentIterationSpan = undefined;
  recordSafely('phase_end', () => turn.currentWrapUpSpan?.end());
  const span = createSpanSafely('phase_start', () =>
    startFactoryChildSpan(TURN_WRAP_UP_SPAN_NAME, turn.span, {
      [AgentSpanAttribute.SpanType]: AgentSpanType.TurnWrapUp,
      [AgentSpanAttribute.SessionId]: sessionId,
    })
  );
  if (!span) return NOOP_PHASE_SPAN;
  turn.currentWrapUpSpan = span;
  turn.activeLeafSpans.add(span);
  return createPhaseHandle<AgentPhaseOutcome>(span, () => {
    turn.activeLeafSpans.delete(span);
    if (turn.currentWrapUpSpan === span) {
      turn.currentWrapUpSpan = undefined;
      if (turn.idleArmedAt !== undefined) scheduleIdleTurnClose(sessionId);
    }
  });
}

/**
 * Opens a `droid.llm_call` span under the session's turn.
 *
 * The returned handle is always safe to use: it is inert when telemetry is
 * disabled or no turn is open. Callers must `end` it on both the success and
 * the failure path.
 */
export function startLlmCall({
  sessionId,
  modelId,
  attempt,
}: LlmCallSpanOptions): LlmCallSpanHandle {
  const turn = turnsBySession.get(sessionId);
  if (!turn) return NOOP_LLM_CALL_SPAN;
  const telemetrySafeModelId = loggableModelRef(modelId);
  const openSpan = createSpanSafely('llm_call_start', () => {
    const factoryParent =
      turn.currentIterationSpan?.factory ?? turn.span.factory;
    const span = startMirroredSpan({
      name: buildSpanName(LLM_CALL_SPAN_PREFIX, modelId),
      factoryName: buildSpanName(LLM_CALL_SPAN_PREFIX, telemetrySafeModelId),
      customerParent: turn.span.customer,
      factoryParent,
    });
    if (!span) return null;
    // Mirror of the end-path `finally`: a throwing write would strand the
    // span open once the guard swallows it. See startToolSpan.
    try {
      span.setAttribute(AgentSpanAttribute.SpanType, AgentSpanType.LlmCall);
      span.setAttribute(AgentSpanAttribute.SessionId, sessionId);
      span.setAttribute(AgentSpanAttribute.LlmAttempt, attempt ?? 1);
      if (modelId && telemetrySafeModelId) {
        span.setSinkAttributes({
          key: AgentSpanAttribute.ModelId,
          customerValue: modelId,
          factoryValue: telemetrySafeModelId,
        });
      }
      return span;
    } catch (error) {
      span.end();
      throw error;
    }
  });
  if (!openSpan) return NOOP_LLM_CALL_SPAN;
  turn.activeLeafSpans.add(openSpan);

  const startedAtMs = Date.now();
  // Derived once for the call: both the first-chunk and the duration metric
  // label their datapoint with it, and the model cannot change under an open
  // span.
  const providerName = deriveProviderName(modelId);
  let firstTokenRecorded = false;
  let inferenceAttempt = 0;
  let inferenceSpan: MirroredSpan | null = null;
  let ended = false;

  const closeInferenceRequest = (
    error?: unknown,
    forcedErrorType?: AgentLifecycleErrorType
  ): void => {
    if (!inferenceSpan) return;
    const span = inferenceSpan;
    inferenceSpan = null;
    recordSafely('phase_end', () => {
      try {
        const errorType =
          forcedErrorType ??
          (error !== undefined ? classifyError(error) : undefined);
        if (errorType !== undefined) {
          span.setStatus({ code: SpanStatusCode.ERROR });
          span.setAttribute(AgentSpanAttribute.ErrorType, errorType);
        }
      } finally {
        turn.activeLeafSpans.delete(span);
        span.end();
      }
    });
  };

  return {
    // The boolean check stays outside the guard: this runs on every text and
    // thinking delta, and all but the first return here.
    recordFirstToken: () => {
      if (firstTokenRecorded || ended) return;
      firstTokenRecorded = true;
      recordSafely('llm_call_ttft', () => {
        const elapsedMs = Date.now() - startedAtMs;
        openSpan.setAttribute(AgentSpanAttribute.LlmTtftMs, elapsedMs);
        GenAiMetrics.recordTimeToFirstChunk({
          seconds: elapsedMs / 1000,
          providerName,
          requestModel: modelId,
        });
      });
    },
    startInferenceRequest: () => {
      if (ended) return undefined;
      finishMessagePreparation(sessionId);
      closeInferenceRequest(undefined, AgentLifecycleErrorType.Superseded);
      inferenceAttempt += 1;
      inferenceSpan = createSpanSafely('phase_start', () =>
        startFactoryChildSpan(INFERENCE_REQUEST_SPAN_NAME, openSpan, {
          [AgentSpanAttribute.SpanType]: AgentSpanType.InferenceRequest,
          [AgentSpanAttribute.SessionId]: sessionId,
          [AgentSpanAttribute.InferenceAttempt]: inferenceAttempt,
        })
      );
      if (inferenceSpan) turn.activeLeafSpans.add(inferenceSpan);

      const factoryContext = inferenceSpan?.factoryContext;
      if (!factoryContext) return undefined;
      return OtelTracing.injectContext({}, factoryContext);
    },
    endInferenceRequest: (error) => {
      if (ended) return;
      closeInferenceRequest(error);
    },
    end: (outcome: LlmCallOutcome) => {
      if (ended) return;
      ended = true;
      finishMessagePreparation(sessionId);
      recordSafely('llm_call_end', () => {
        // `end()` in a finally, and the whole block inside the guard:
        // `Span.end()` runs the processors' `onEnd` synchronously, so a
        // throwing processor would otherwise turn a successful LLM call into
        // an agent error at the call site, while a throw above it would leave
        // the span open with the dedup flag already set against a retry.
        try {
          const errorType =
            outcome.error !== undefined
              ? classifyError(outcome.error)
              : undefined;
          if (errorType !== undefined) {
            openSpan.setStatus({ code: SpanStatusCode.ERROR });
            openSpan.setAttribute(AgentSpanAttribute.ErrorType, errorType);
          }
          closeInferenceRequest(outcome.error);
          if (outcome.result?.stopReason) {
            openSpan.setAttribute(
              AgentSpanAttribute.LlmStopReason,
              outcome.result.stopReason
            );
          }
          // Gate first: extraction scans the whole assistant message, and an
          // org without content enabled would pay for it on every call.
          if (isContentEnabled()) {
            const visibleText = stripUnterminatedThinking(
              getVisibleAssistantText(outcome.result?.content ?? '')
            );
            if (visibleText) {
              openSpan.setCustomerAttribute(
                AgentSpanAttribute.AssistantMessage,
                truncateAttribute(visibleText)
              );
            }
          }
          bumpTurnCounter(sessionId, 'llmCalls');
          recordLlmCallMetrics({
            startedAtMs,
            modelId,
            providerName,
            errorType,
            usage: outcome.result?.usage,
          });
        } finally {
          try {
            closeInferenceRequest();
          } finally {
            turn.activeLeafSpans.delete(openSpan);
            openSpan.end();
          }
        }
      });
    },
  };
}

/**
 * Opens a `droid.tool_execution` span for an approved tool call.
 *
 * Use for calls that actually run; a call the approver turned down is a
 * {@link recordRejectedTool} span instead. `end` is idempotent so callers can
 * close the span where the outcome is known and still guarantee closure from a
 * `finally`.
 */
export function startToolExecution(
  options: ToolSpanOptions
): ToolExecutionSpanHandle {
  const openSpan = createSpanSafely('tool_execution_start', () =>
    startToolSpan(options, ToolDecision.Approve)
  );
  if (!openSpan) return NOOP_TOOL_EXECUTION_SPAN;
  const turn = turnsBySession.get(options.sessionId);
  turn?.activeLeafSpans.add(openSpan);
  turn?.openToolSpans.set(options.toolUseId, openSpan);

  const startedAtMs = Date.now();
  let ended = false;

  return {
    end: (outcome?: ToolExecutionOutcome) => {
      if (ended) return;
      ended = true;
      recordSafely('tool_execution_end', () => {
        // `end()` in a finally, and the whole block inside the guard: a
        // throwing span processor must not convert a finished tool run into a
        // tool failure at the call site, and a throw above `end()` must not
        // strand the span, which the dedup flag above bars a retry from
        // closing.
        try {
          const { bytes, text } = readToolResult(outcome, isContentEnabled());
          openSpan.setAttribute(AgentSpanAttribute.ToolResultBytes, bytes);
          if (text) {
            openSpan.setCustomerAttribute(
              AgentSpanAttribute.ToolResult,
              truncateAttribute(text)
            );
          }
          // Callers forward thrown errors' `name` strings here, so the value
          // crosses the same shape gate as classifyError's.
          const errorType =
            outcome?.errorMessage !== undefined
              ? (sanitizeErrorType(outcome.errorType) ??
                ToolSpanErrorType.ToolError)
              : undefined;
          if (errorType !== undefined) {
            openSpan.setStatus({ code: SpanStatusCode.ERROR });
            openSpan.setAttribute(AgentSpanAttribute.ErrorType, errorType);
          }
          const scriptFailure = outcome?.scriptFailure;
          if (scriptFailure) {
            openSpan.setAttribute(
              AgentSpanAttribute.ScriptFailureCategory,
              scriptFailure.category
            );
            if (
              scriptFailure.category === ScriptFailureCategory.NestedTool &&
              scriptFailure.toolErrorType
            ) {
              openSpan.setAttribute(
                AgentSpanAttribute.ScriptNestedToolErrorType,
                scriptFailure.toolErrorType
              );
            }
          }
          // The turn counts the calls the model made; a Script's nested calls
          // are under its own span.
          const isNested = options.parentToolUseId !== undefined;
          if (!isNested) {
            bumpTurnCounter(options.sessionId, 'toolCalls');
          }
          if (!isScriptOrchestrationTool(options.toolName)) {
            GenAiMetrics.recordToolDuration({
              // Same gate as the span path: the raw name is model prose on a
              // hallucinated call, and a metric attribute crosses no allowlist.
              toolName: sanitizeToolName(options.toolName),
              seconds: (Date.now() - startedAtMs) / 1000,
              ...(errorType !== undefined ? { errorType } : {}),
            });
          }
        } finally {
          turn?.activeLeafSpans.delete(openSpan);
          if (turn?.openToolSpans.get(options.toolUseId) === openSpan) {
            turn.openToolSpans.delete(options.toolUseId);
          }
          openSpan.end();
        }
      });
    },
  };
}

/**
 * Records a tool call the approver turned down. The span ends immediately with
 * no status: a rejection is a decision, not a failure. No `execute_tool`
 * duration is recorded either — the tool never ran, and a zero-second
 * datapoint would drag the distribution of the ones that did.
 */
export function recordRejectedTool(options: ToolSpanOptions): void {
  recordSafely('tool_rejected', () => {
    const span = startToolSpan(options, ToolDecision.Reject);
    if (!span) return;
    if (options.parentToolUseId === undefined) {
      bumpTurnCounter(options.sessionId, 'toolCalls');
    }
    span.end();
  });
}

/**
 * Text the user actually typed. An LLM-only message, such as a background
 * Execute completion, holds none, and its quoted command output can close the
 * reminder around it early. Reminder and other hidden blocks ride inside the
 * real user message, and they are Factory-authored context rather than user
 * content.
 */
function extractUserMessageText(message: FactoryDroidMessage): string {
  if (message.visibility === MessageVisibility.LLMOnly) return '';
  return visibleMessageContent(message)
    .flatMap((block) =>
      block.type === MessageContentBlockType.Text ? [block.text] : []
    )
    .join('\n')
    .trim();
}

/**
 * Appends to the turn's user-message attribute. A turn can carry several user
 * messages (queued messages drained mid-turn), and setAttribute overwrites, so
 * the turn keeps the joined value and re-writes it.
 *
 * The kept value is the truncated one, so the string grows to the attribute
 * budget and no further: once it is full nothing a later message adds could
 * reach the wire, and the append is skipped rather than paid for.
 *
 * Takes the whole message rather than its text so the extraction, which walks
 * every content block, stays behind the content gate.
 */
function recordTurnUserMessage(
  sessionId: string,
  message: FactoryDroidMessage
): void {
  recordSafely('turn_user_message', () => {
    const turn = turnsBySession.get(sessionId);
    if (!turn || !isContentEnabled()) return;
    if (turn.userMessage.length >= MAX_ATTRIBUTE_LENGTH) return;
    const text = extractUserMessageText(message);
    if (!text) return;
    turn.userMessage = truncateAttribute(
      turn.userMessage ? `${turn.userMessage}\n\n${text}` : text
    );
    turn.span.setCustomerAttribute(
      AgentSpanAttribute.UserMessage,
      turn.userMessage
    );
  });
}

/**
 * Ends every turn span still open, so a process that exits before a turn
 * boundary lands still exports the root of the trace.
 *
 * Renderless exec (`--output-format text` / `stream-json`) never emits
 * AgentTurnCompleted for the turn it runs, and the idle fallback is an
 * unref'd timer that a finishing process outruns. Without this the turn span
 * is dropped while its `droid.llm_call` and `droid.tool_execution` children
 * still ship, pointing at a parent that never arrives. Call before flushing
 * the trace exporters: an unended span is not exportable.
 */
export function endOpenTurnSpans(): void {
  for (const sessionId of [...turnsBySession.keys()]) {
    recordSafely('turn_end', () => {
      closeTurnSpan(sessionId, {
        activeLeafErrorType: AgentLifecycleErrorType.ProcessExit,
      });
    });
  }
}

function ensureAgentTelemetrySubscription(): void {
  if (unsubscribe) return;
  unsubscribe = subscribeToAgentEventsAcrossScopes({
    [AgentEvent.UserMessage]: (payload) => {
      recordTurnUserMessage(payload.sessionId, payload.message);
    },

    [AgentEvent.AgentTurnCompleted]: (payload) => {
      recordSafely('turn_end', () => {
        closeTurnSpan(payload.sessionId, {
          payload: {
            ...(payload.turnId !== undefined ? { turnId: payload.turnId } : {}),
            reason: payload.reason,
            tokenUsage: payload.tokenUsage,
            durationMs: payload.durationMs,
          },
        });
      });
    },

    [AgentEvent.WorkingStateChanged]: (payload) => {
      if (payload.state !== DroidWorkingState.Idle) return;
      scheduleIdleTurnClose(payload.sessionId);
    },
  });
}

/**
 * Starts the agent trace. Idempotent, and safe to call before feature flags
 * have settled: flag-derived gates are read live per span. Org-managed
 * settings are those of the most recent init call — a process that starts
 * logged out runs on env/flag configuration until something re-runs
 * `initCustomerTelemetry` after login (see its known-limitation note).
 *
 * Callers must source `managedTelemetry` from the Org settings level only (see
 * `SettingsService.getOrgTelemetrySettings`), never from merged settings.
 */
export function initAgentTelemetry(
  traceSink: AgentTraceSink,
  managedTelemetry?: TelemetrySettings
): void {
  // Adopted before the idempotence guard: a re-init after login must hand its
  // fresher org policy to the per-write gates even though the subscription
  // and sink survive from the first call. `undefined` keeps the last known
  // block — an unresolved org must never loosen a resolved one.
  if (managedTelemetry !== undefined) {
    managedTelemetrySettings = managedTelemetry;
  }
  sink ??= traceSink;
  ensureAgentTelemetrySubscription();
}

/** Install or clear the Factory-owned, content-free trace sink. */
export function initFactoryAgentTelemetry(
  traceSink: FactoryAgentTraceSink | null
): void {
  factorySink = traceSink;
  if (traceSink) ensureAgentTelemetrySubscription();
}

export function _resetAgentTelemetryForTests(): void {
  unsubscribe?.();
  unsubscribe = null;
  sink = null;
  factorySink = null;
  managedTelemetrySettings = undefined;
  reportedPartialSinkFailures.clear();
  for (const turn of turnsBySession.values()) {
    if (turn.idleCloseTimer) clearTimeout(turn.idleCloseTimer);
  }
  turnsBySession.clear();
  turnSequenceBySession.clear();
  resetAgentTurnMetricsForTesting();
}
