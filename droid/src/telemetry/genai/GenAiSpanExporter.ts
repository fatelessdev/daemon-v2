/**
 * Rewrites the CLI's agent trace into OpenTelemetry GenAI spans on the way to
 * the organization's own collector, for an organization whose
 * `telemetry.format` is `genai`.
 *
 * `droid.turn` becomes `invoke_agent droid`, `droid.llm_call <model>` becomes
 * `chat <model>`, `droid.tool_execution <tool>` becomes
 * `execute_tool <tool>`, and every raw `droid` attribute is either projected
 * onto its `gen_ai.*` counterpart or dropped. Only the general semconv keys
 * `session.id`, `error.type`, `server.address` and `server.port` survive
 * under their own names.
 *
 * Mapping happens here, at export time, rather than at write time: the raw
 * agent spans are the in-process source of truth (and the metric-recording
 * chokepoints), and the projection is derived from them on the way out.
 * Nothing is invented — an attribute the raw span does not carry
 * has no mapped counterpart, so a `gen_ai.*` key is absent rather than
 * defaulted. The one classification the mapper makes itself is `error.type`
 * for a tool call the approver denied, whose raw `tool.decision` the mapped
 * surface has no room for.
 */

import { SpanKind } from '@opentelemetry/api';
import {
  ATTR_ERROR_TYPE,
  ATTR_SERVER_ADDRESS,
  ATTR_SERVER_PORT,
} from '@opentelemetry/semantic-conventions';

import { logWarn } from '@factory/logging';

import {
  AGENT_SPAN_ATTRIBUTE_ALLOWLIST,
  LLM_CALL_SPAN_PREFIX,
} from '@/telemetry/agent/constants';
import {
  AgentSpanAttribute,
  AgentSpanType,
  ToolDecision,
} from '@/telemetry/agent/enums';
import { sanitizeToolName } from '@/telemetry/agent/spanContentGate';
import { SpanMappingExporter } from '@/telemetry/customer/SpanMappingExporter';
import {
  GEN_AI_AGENT_NAME,
  REJECTED_TOOL_ERROR_TYPE,
} from '@/telemetry/genai/constants';
import {
  GenAiAttribute,
  GenAiOperationName,
  GenAiToolType,
} from '@/telemetry/genai/enums';
import { deriveProviderName } from '@/telemetry/genai/semconv';
import {
  serializeInputMessages,
  serializeOutputMessages,
} from '@/telemetry/genai/serializeMessages';
import type { GenAiSpanExporterOptions } from '@/telemetry/genai/types';

import type { Attributes, AttributeValue } from '@opentelemetry/api';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-node';

/** Name of the mapped root span: the operation, then the agent. */
const INVOKE_AGENT_SPAN_NAME = `${GenAiOperationName.InvokeAgent} ${GEN_AI_AGENT_NAME}`;

/**
 * The subset of `attributes` an allowlist permits. Feeds the mapping-failure
 * fallback, which puts an unmapped span through the operational allowlist
 * rather than exporting it whole.
 */
function filterAllowlistedAttributes(
  attributes: Attributes,
  allowlist: ReadonlySet<string>
): Attributes {
  const allowed: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (allowlist.has(key)) {
      allowed[key] = value;
    }
  }
  return allowed;
}

interface SpanOverrides {
  name: string;
  attributes: Attributes;
  /** Left out to keep the raw span's kind. */
  kind?: SpanKind;
}

function readString(
  attributes: ReadableSpan['attributes'],
  key: AgentSpanAttribute
): string | undefined {
  const value = attributes[key];
  return typeof value === 'string' ? value : undefined;
}

function readNumber(
  attributes: ReadableSpan['attributes'],
  key: AgentSpanAttribute
): number | undefined {
  const value = attributes[key];
  return typeof value === 'number' ? value : undefined;
}

/**
 * The key union is the mapped surface: a raw `droid` key other than
 * `session.id`, which the mapped surface keeps under its own name, cannot be
 * written through this helper, so the surface stays `gen_ai.*` plus the three
 * general semconv keys by construction.
 */
function put(
  target: Attributes,
  key:
    | GenAiAttribute
    | AgentSpanAttribute.SessionId
    | typeof ATTR_ERROR_TYPE
    | typeof ATTR_SERVER_ADDRESS
    | typeof ATTR_SERVER_PORT,
  value: AttributeValue | undefined
): void {
  if (value !== undefined) target[key] = value;
}

/**
 * The attributes every mapped span carries: the conversation, under the GenAI
 * name and under the session id's own name (spec keeps both so a consumer can
 * still join against the CLI's other signals), and the error type the raw span
 * classified.
 */
function putCarriedOver(
  target: Attributes,
  attributes: ReadableSpan['attributes']
): void {
  const sessionId = readString(attributes, AgentSpanAttribute.SessionId);
  put(target, AgentSpanAttribute.SessionId, sessionId);
  put(target, GenAiAttribute.ConversationId, sessionId);
  put(
    target,
    ATTR_ERROR_TYPE,
    readString(attributes, AgentSpanAttribute.ErrorType)
  );
}

/**
 * Token counts, wherever the raw span carries them. The agent trace writes
 * them on the turn span only, and only for an organization the token flag
 * covers; the LLM span is read too so moving them there later needs no change
 * here.
 */
function putTokenUsage(
  target: Attributes,
  attributes: ReadableSpan['attributes']
): void {
  put(
    target,
    GenAiAttribute.UsageInputTokens,
    readNumber(attributes, AgentSpanAttribute.TokenInput)
  );
  put(
    target,
    GenAiAttribute.UsageOutputTokens,
    readNumber(attributes, AgentSpanAttribute.TokenOutput)
  );
  put(
    target,
    GenAiAttribute.UsageCacheReadInputTokens,
    readNumber(attributes, AgentSpanAttribute.TokenCacheRead)
  );
  put(
    target,
    GenAiAttribute.UsageCacheCreationInputTokens,
    readNumber(attributes, AgentSpanAttribute.TokenCacheWrite)
  );
}

function mapTurnSpan(span: ReadableSpan): SpanOverrides {
  const { attributes } = span;
  const mapped: Attributes = {
    [GenAiAttribute.OperationName]: GenAiOperationName.InvokeAgent,
    [GenAiAttribute.AgentName]: GEN_AI_AGENT_NAME,
  };
  putTokenUsage(mapped, attributes);
  putCarriedOver(mapped, attributes);

  const userMessage = readString(attributes, AgentSpanAttribute.UserMessage);
  if (userMessage !== undefined) {
    put(
      mapped,
      GenAiAttribute.InputMessages,
      serializeInputMessages(userMessage)
    );
  }

  return { name: INVOKE_AGENT_SPAN_NAME, attributes: mapped };
}

/**
 * The model of an LLM call. `model.id` is absent when the caller had no model
 * id to record, in which case the span name has no subject either.
 */
function readRequestModel(span: ReadableSpan): string | undefined {
  const fromAttribute = readString(span.attributes, AgentSpanAttribute.ModelId);
  if (fromAttribute !== undefined) return fromAttribute;
  const namePrefix = `${LLM_CALL_SPAN_PREFIX} `;
  return span.name.startsWith(namePrefix)
    ? span.name.slice(namePrefix.length)
    : undefined;
}

function mapLlmCallSpan(
  span: ReadableSpan,
  options: GenAiSpanExporterOptions
): SpanOverrides {
  const { attributes } = span;
  const requestModel = readRequestModel(span);
  const mapped: Attributes = {
    [GenAiAttribute.OperationName]: GenAiOperationName.Chat,
  };
  put(mapped, GenAiAttribute.ProviderName, deriveProviderName(requestModel));
  put(mapped, GenAiAttribute.RequestModel, requestModel);
  // Chat spans only: the turn and the tool run happen in this process, so
  // neither addresses a server.
  put(mapped, ATTR_SERVER_ADDRESS, options.serverAddress);
  put(mapped, ATTR_SERVER_PORT, options.serverPort);
  putTokenUsage(mapped, attributes);
  putCarriedOver(mapped, attributes);

  const stopReason = readString(attributes, AgentSpanAttribute.LlmStopReason);
  put(
    mapped,
    GenAiAttribute.ResponseFinishReasons,
    stopReason !== undefined ? [stopReason] : undefined
  );

  const assistantMessage = readString(
    attributes,
    AgentSpanAttribute.AssistantMessage
  );
  if (assistantMessage !== undefined) {
    put(
      mapped,
      GenAiAttribute.OutputMessages,
      serializeOutputMessages(assistantMessage, stopReason)
    );
  }

  return {
    name: requestModel
      ? `${GenAiOperationName.Chat} ${requestModel}`
      : GenAiOperationName.Chat,
    attributes: mapped,
    // The raw span is INTERNAL because the agent trace makes no claim about
    // transport; a mapped chat span is a call out to the model API.
    kind: SpanKind.CLIENT,
  };
}

/**
 * The tool name as the mapped surface carries it. The agent leg already
 * shape-checks what it writes, but the mapper rebuilds a span name out of the
 * raw attribute and a span name crosses no allowlist, so it applies the same
 * gate rather than trusting its input: a hallucinated call maps to the same
 * placeholder name and attribute the agent leg exported for it.
 */
function readToolName(
  attributes: ReadableSpan['attributes']
): string | undefined {
  const raw = readString(attributes, AgentSpanAttribute.ToolName);
  return raw === undefined ? undefined : sanitizeToolName(raw);
}

function mapToolExecutionSpan(span: ReadableSpan): SpanOverrides {
  const { attributes } = span;
  const toolName = readToolName(attributes);
  const mapped: Attributes = {
    [GenAiAttribute.OperationName]: GenAiOperationName.ExecuteTool,
    [GenAiAttribute.ToolType]: GenAiToolType.Function,
  };
  put(mapped, GenAiAttribute.ToolName, toolName);
  put(
    mapped,
    GenAiAttribute.ToolCallId,
    readString(attributes, AgentSpanAttribute.ToolUseId)
  );
  put(
    mapped,
    GenAiAttribute.ToolCallArguments,
    readString(attributes, AgentSpanAttribute.ToolInput)
  );
  put(
    mapped,
    GenAiAttribute.ToolCallResult,
    readString(attributes, AgentSpanAttribute.ToolResult)
  );
  putCarriedOver(mapped, attributes);

  // `tool.decision` itself is a raw key and is dropped, but a denied call
  // never ran, and `error.type` is the one attribute of the mapped surface
  // that separates it from a run that did.
  if (attributes[AgentSpanAttribute.ToolDecision] === ToolDecision.Reject) {
    put(mapped, ATTR_ERROR_TYPE, REJECTED_TOOL_ERROR_TYPE);
  }

  return {
    name: toolName
      ? `${GenAiOperationName.ExecuteTool} ${toolName}`
      : GenAiOperationName.ExecuteTool,
    attributes: mapped,
  };
}

export class GenAiSpanExporter extends SpanMappingExporter {
  private readonly options: GenAiSpanExporterOptions;

  constructor(delegate: SpanExporter, options: GenAiSpanExporterOptions = {}) {
    super(delegate);
    this.options = options;
  }

  protected mapSpan(span: ReadableSpan): ReadableSpan {
    try {
      const overrides = this.buildOverrides(span);
      // A span with no recognized `span.type` degrades exactly like a
      // throwing map: allowlisted, never unfiltered. The routing layer only
      // hands this exporter agent spans, so the case is defensive.
      return overrides
        ? SpanMappingExporter.withOverriddenProperties(span, overrides)
        : GenAiSpanExporter.toAllowlistedSpan(span);
    } catch (error) {
      logWarn(
        '[GenAiSpanExporter] Failed to map span, exporting it allowlisted',
        { cause: error }
      );
      return GenAiSpanExporter.toAllowlistedSpan(span);
    }
  }

  /**
   * The degraded surface for a span the mapper cannot shape (unknown type or
   * a throwing map): the raw span reduced to the operational attribute
   * allowlist. Degrading to it costs conformance rather than the span — but
   * content and the raw operational keys are written for the mapped surface,
   * and an unmapped span must not carry them out under names the projection
   * never promised.
   *
   * Reading the attributes is itself what failed on some paths here, so a
   * second failure exports the span with none rather than propagating: a
   * throw would fail the whole batch.
   */
  private static toAllowlistedSpan(span: ReadableSpan): ReadableSpan {
    let allowed: Attributes = {};
    try {
      allowed = filterAllowlistedAttributes(
        span.attributes,
        AGENT_SPAN_ATTRIBUTE_ALLOWLIST
      );
    } catch (error) {
      logWarn(
        '[GenAiSpanExporter] Failed to read span attributes, exporting none',
        { cause: error }
      );
    }
    return SpanMappingExporter.withOverriddenProperty(
      span,
      'attributes',
      allowed
    );
  }

  /**
   * `undefined` for a span outside the agent trace; the caller degrades it
   * to the allowlisted shape rather than exporting attributes the mapped
   * surface never promised.
   */
  private buildOverrides(span: ReadableSpan): SpanOverrides | undefined {
    switch (span.attributes[AgentSpanAttribute.SpanType]) {
      case AgentSpanType.Turn:
        return mapTurnSpan(span);
      case AgentSpanType.LlmCall:
        return mapLlmCallSpan(span, this.options);
      case AgentSpanType.ToolExecution:
        return mapToolExecutionSpan(span);
      default:
        return undefined;
    }
  }
}
