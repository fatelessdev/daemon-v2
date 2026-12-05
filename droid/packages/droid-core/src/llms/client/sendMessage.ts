/**
 * Provider-agnostic send-message orchestration for droid-core.
 *
 * Owns the LLM "send a turn" pipeline: provider selection, retry handling,
 * chunk processing, and provider request construction. Host-specific
 * concerns (auth headers, proxy routing, telemetry, settings, tools
 * registry, IDE integration, etc.) are injected via
 * {@link SendMessageDeps} so this implementation can be reused by any
 * host (interactive CLI streaming, prompt-tuning candidate generation,
 * eval runners, ACP servers, etc.).
 */

import { randomUUID } from 'node:crypto';

import Anthropic from '@anthropic-ai/sdk';
import { ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import OpenAI from 'openai';

import {
  LLM_PROXY_UPSTREAM_ERROR_HEADER,
  RESPONSES_WS_CONNECTION_SCOPED_CLOSE_REASONS,
} from '@factory/common/api/llm-proxy';
import { YOU_ARE_DROID_SYSTEM_PROMPT } from '@factory/common/cli';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  CLAUDE_MAX_OUTPUT_TOKENS,
  LLMMessageCallType,
  LLMOperation,
} from '@factory/common/llm';
import {
  ChatCompletionReasoningField,
  ReasoningEffort,
  ModelID,
  ModelProvider,
  ApiProvider,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  FactoryDroidMessage,
  FactoryDroidMessageWithCaching,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  TextBlock,
  CacheLabel,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { CustomModelAuthMode } from '@factory/droid-sdk-core/protocol/settings';
import { TOOL_LLM_ID_APPLY_PATCH } from '@factory/droid-sdk-core/protocol/tools';
import {
  logError,
  logException,
  logWarn,
  logWarnOnce,
  type MetricLabels,
  Metrics,
  Metric,
  logInfo,
  MetaError,
} from '@factory/logging';
import {
  FetchError,
  markDroidCoreLlmRequestError,
} from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';
import { retry } from '@factory/utils';
import { mergeHeaders } from '@factory/utils/api/fetch';
import { getShieldModel, isShieldModelId } from '@factory/utils/droid-shield';
import { isAbortError } from '@factory/utils/function';
import {
  findClosestImageModelId,
  isImageModelId,
} from '@factory/utils/image-models';
import { isRecord } from '@factory/utils/json';
import { canonicalizeJsonRenderTags } from '@factory/utils/jsonRender';
import {
  getLLMConfig,
  configureGeminiRequest,
  isCustomModelID,
  loggableModelRef,
  parseReasoningEffort,
  resolveChatCompletionsRequestConfig,
  resolveByokModelProfile,
  resolveCustomModelCapabilityId,
  resolveModelCapabilities,
  supportsProviderResponsesWebSocket,
  type ResponsesWebSocketApiProvider,
} from '@factory/utils/llm';
import { configureAnthropicRequest } from '@factory/utils/llm/providers/anthropic';
import {
  chatCompletionsProviderParams,
  configureChatCompletionsOutputBudget,
  getChatCompletionsEffortFields,
  hasReasoningEnabled,
  resolveChatCompletionsProviderReasoningEffort,
  resolveChatCompletionsReasoningRequestConfig,
} from '@factory/utils/llm/providers/completions';
import {
  configureOpenAIRequest,
  getOpenAIPlatformHeadersForCustomModel,
} from '@factory/utils/llm/providers/openai';
import {
  clampMaxTokensAboveThinkingBudget,
  isOpenAIEffort,
} from '@factory/utils/llm/providers/reasoning';
import {
  findCustomModel,
  getCustomModelSupportedEfforts,
  getCustomModelTelemetryEndpoint,
  getCustomModelPreservedThinkingParams,
  getCustomModelUsageBaseUrl,
  getRequiredHttpCustomModel,
  isAzureEntraCustomModel,
  isBedrockCustomModel,
  isConverseBedrockCustomModel,
  isOpenAIBedrockCustomModel,
  resolveCustomModelRequestEffort,
} from '@factory/utils/models';
import {
  getByokOnlyRefusalReason,
  getEffectiveDisabledReasoningEfforts,
  getProxyReadReasoningEffort,
  isByokOnlyPolicy,
  resolveAllowedReasoningEffort,
  resolveByokInferenceModel,
} from '@factory/utils/models/policy';
import { registerSecretValue } from '@factory/utils/secretScrubber';
import { sanitizeTokenUsage } from '@factory/utils/usage';

import { LanguageModelFinishReason } from '../../streaming/enums';
import { ChatOutcomeRecorder } from '../../streaming/metrics/ChatOutcomeRecorder';
import {
  extractUpstreamRequestId,
  extractUpstreamRequestIdFromError,
  reportMissingUpstreamRequestIdHeaderOnce,
  isAuthenticationError,
  LLMError,
  LLMContentModerationError,
  LLMHostDurationLimitError,
  LLMNetworkError,
  mapStreamReaderError,
  ResponsesWsHttpFallbackError,
  ResponsesWsTransportError,
} from '../errors';
import {
  extractErrorName,
  extractErrorHeaders,
  extractHttpStatus,
  getReasoningEffortPolicyRejectionMessage,
  isNetworkIntermediaryError,
  isOverloadedError,
  isProviderCapacityError,
  isProviderCreditsExhaustedError,
  isRetryableLLMError,
  isRetryableOnAnotherProvider,
  isThrottlingError,
} from '../errors/utils';
import { bindModelToSession, getByokProviderHeaders } from '../provider';
import { ExplicitHeadersAnthropic } from '../provider/anthropic/client';
import {
  buildMidConversationToolChangesPlan,
  placeHarnessRemindersAsSystemMessages,
} from '../provider/anthropic/mid-conversation';
import {
  isAnthropicStreamErrorEvent,
  mapAnthropicReaderError,
} from '../provider/anthropic/stream-error-handler';
import {
  buildConverseRequest,
  isConverseThinkingSignatureEnforcedModel,
} from '../provider/converse/request';
import {
  isGeminiErrorEnvelope,
  mapGoogleError,
  mapGoogleHttpError,
} from '../provider/google/errors-mapper';
import { buildImageAwareGenerationConfig } from '../provider/google/generation-config';
import {
  getLeasedCredentialProvider,
  isLeasedCredentialRefusal,
} from '../provider/leased-credentials';
import { isMistralApiEndpoint } from '../provider/mistral';
import { ExplicitHeadersOpenAI } from '../provider/openai/client';
import { createOpenAIClientToolSearchCatalogResolver } from '../provider/openai/client-tool-search';
import {
  buildImageEditParams,
  buildImageGenerateParams,
  extractImageApiInputImages,
  getImagesApiOutputMediaType,
  sendImagesApiRequest,
} from '../provider/openai/images-api';
import { mapOpenAIReaderError } from '../provider/openai/openai-error-mappers';
import { createRoutingActivityRecorder } from '../provider/utils/prompt-caching';
import {
  startAbortableInFlight,
  waitForAbortableInFlight,
} from './abortableInFlight';
import {
  getApiKeyHelperCacheKey,
  getApiKeyHelperExecutionKey,
  invalidateApiKeyHelperCredential,
  isApiKeyHelperTimeout,
  recordApiKeyHelperProviderRejection,
  resolveApiKeyHelperCredential,
  resolveApiKeyHelperCredentialForRequest,
  resolveApiKeyHelperTtlMs,
  trackAuthentication,
} from './apiKeyHelper';
import {
  constructBedrockClient,
  mapBedrockReaderError,
} from './bedrock/anthropic';
import {
  constructConverseClient,
  mapConverseReaderError,
  processConverseChunk,
  resolveConverseClientConfig,
} from './bedrock/converse';
import {
  constructBedrockOpenAIClient,
  mapBedrockOpenAIReaderError,
} from './bedrock/openai';
import {
  buildBedrockRequestMetadataHeaders,
  createEnsureBedrockClient,
  getBedrockCredentialCacheKey,
  hasBedrockCredentialFailure,
  invalidateBedrockCredentialFailure,
  resolveBedrockClientConfig,
  resolveBedrockOpenAIClientConfig,
} from './bedrock/shared';
import {
  applyEmptyResponseBudgetEscalation,
  assertNonEmptyLLMResponse,
  createEmptyResponseRetryState,
  createInitialStreamingState,
  applyOpenAIResponseUsage,
  processAnthropicChunk,
  finalizeAnthropicStreamContent,
  processOpenAIChunk,
  fireworksCachedPromptTokens,
  processOpenAIChatChunk,
  processGeminiSSEChunk,
  finalizeOpenAIChatStream,
  parseToolInputJson,
  readFactoryProxyUsage,
  toCustomToolInput,
} from './chunk-processing';
import {
  PROXY_API_KEY_PLACEHOLDER,
  PROXY_UNREAD_SDK_HEADERS,
  ABORTED_RESULT,
  ONESHOT_USER_MESSAGE_ID_PREFIX,
  ONESHOT_ASSISTANT_MESSAGE_ID_PREFIX,
  EAGER_INPUT_STREAMING_BETA_FLAG,
  MID_CONVERSATION_TOOL_CHANGES_BETA_FLAG,
  ONE_HOUR_CACHE_CONTROL,
  MANAGED_INLINE_MEDIA_BYTES_BUDGET,
  MODEL_INFERENCE_POLICY_BLOCKED_MESSAGE,
  MODEL_CONFIGURATION_UNAVAILABLE_MESSAGE,
  NON_CREDENTIAL_HEADER_NAMES,
} from './constants';
import {
  convertDroidToOpenAIMessages,
  convertAnthropicToOpenAITools,
  convertDroidToOpenAiChatMessages,
  prepareChatCompletionsMessages,
  convertAnthropicToOpenAIChatTools,
  applyEagerInputStreaming,
  convertAnthropicToolsToGemini,
  convertAnthropicToConverseTools,
  convertDroidToGeminiContents,
  extractCuratedGeminiHistory,
  ensureGeminiThoughtSignatures,
  isOpenAICustomToolName,
  sanitizeAnthropicTools,
  getRequestMediaDiagnostics,
  resolveReasoningReplayContext,
} from './converters';
import {
  EagerInputStreamingCapability,
  ProviderRoute,
  RetryStrategy,
  StreamingContentBlockType,
} from './enums';
import {
  downgradePdfDocumentsToText,
  limitConversationImages,
  limitConversationPDFs,
  modelAcceptsImages,
  stripImagesFromConversation,
} from './image-limits';
import {
  createLlmClients,
  ModelInit,
  resolveCredentialModelRegistryId,
  getModelCredentialFetch,
  resolveInlineImageEdits,
} from './llmClients';
import {
  insertTurnBoundaries,
  moveTailBreakpointBeforeFinalMessage,
  planMidConversationEffort,
  prepareMessagesWithCaching as prepareMessagesWithCachingCore,
  stripOpenAIReasoningForForeignRoutes,
} from './message-preparation';
import { resolveHardDeprecatedModelFallback } from './model-deprecation';
import {
  applyModelFallback,
  resolveUnavailableCustomModelFallback,
} from './model-fallback';
import { guardCallbacksAgainstOutputDegeneration } from './output-degeneration';
import { promptCacheBreakMonitor } from './prompt-cache-break-monitor';
import {
  isFireworksAnthropicCompatModel,
  resolveProviderRoute,
  supportsDeveloperRoleSystemReminders,
  supportsEagerInputStreaming,
  supportsOpenAIClientToolSearch,
  supportsMidConversationEffortChanges,
  supportsMidConversationSystemMessages,
  supportsMidConversationToolChanges,
  resolveChatCompletionsInteropProvider,
} from './providerRouting';
import {
  resolveSdkClientTarget,
  selectSdkFetch,
  withManagedRequestGzip,
} from './redirectGuard';
import {
  getCustomOpenAIResponsesWsConfig,
  OpenAIResponsesWsSession,
} from './responsesWebSocket';
import {
  assertManagedStreamTerminated,
  assertManagedStreamWithinHostLimit,
  classifyStreamErrorAtHostLimit,
  createAnthropicStreamActivityMonitor,
  createStreamAttemptTracker,
  createStreamTruncationRetryState,
  guardChatStream,
  createTimeToFirstTokenRecorder,
  getStreamProgressLogMetadata,
  hasOpenAIChatTimeToFirstTokenDelta,
  logProviderResponseDiagnostics,
  resolveHostDeadlineMs,
  withStreamCompletionGrace,
  withStreamIdleTimeout,
} from './streaming-telemetry';
import {
  createThinkingBlockBindingFallback,
  createThinkingDisplayFallback,
} from './thinkingRouteFallbacks';

import type { LLMToolDescriptor } from '../../tools/types';
import type { LlmSentModel } from '../errors/types';
import type {
  AbortableInFlight,
  ApiKeyHelperCredential,
  ChunkProcessingOptions,
  HandleLlmErrorRequest,
  HeadlessHostDepsOptions,
  LeasedCredentialProvider,
  ManagedStreamCompletion,
  ModelContext,
  PrepareMessagesWithCachingOptions,
  PromptCacheBreakMonitorInput,
  ProviderMessageParams,
  RecordedTokenUsage,
  SendApiProviderMessageResult,
  SendMessageClient,
  SendCompletionParams,
  SendCompletionOverPrefixParams,
  SendPromptCachePromotionParams,
  SendPromptCacheRefreshParams,
  SendPromptCacheRefreshResult,
  SendCompletionResult,
  SendImageCompletionParams,
  SendImageCompletionResult,
  GeneratedImage,
  RequestPrefixPinOptions,
  ResolvedTurnTools,
  ResponsesWsSessionDeps,
  SendMessageDeps,
  SendMessageHostDeps,
  SendMessageParams,
  SendMessagePlatform,
  SendMessageRequestLimiter,
  SessionLike,
  StreamingCallbacks,
  StreamingContentBlock,
  StreamingResult,
  ToolSearchMetricsMetadata,
  ToolCallInfo,
} from './types';
import type { CustomModel } from '@factory/common/settings';
import type { TokenUsage } from '@factory/common/usage';
import type { DroidTraceContextCarrier } from '@factory/droid-sdk-core/observability';
import type { RouterID } from '@factory/droid-sdk-core/protocol/llm';
import type {
  HttpCustomModel,
  ModelAccessDecision,
} from '@factory/utils/models';
import type { GenerateContentResponse } from '@google/genai';

interface PersistSuccessfulProviderLockParams {
  result: SendApiProviderMessageResult;
  customModel: CustomModel | null;
}

// ---------------------------------------------------------------------------
// Module-private helpers
// ---------------------------------------------------------------------------

const BYOK_ONLY_CALL_KINDS: Partial<Record<LLMMessageCallType, LLMOperation>> =
  {
    [LLMMessageCallType.SessionTitleGeneration]: LLMOperation.Title,
    [LLMMessageCallType.CommandRiskClassification]: LLMOperation.RiskClassifier,
    [LLMMessageCallType.ModelRouting]: LLMOperation.AutoClassifier,
    [LLMMessageCallType.LocalSignalsClassification]: LLMOperation.Signals,
    [LLMMessageCallType.SignalsAsync]: LLMOperation.Signals,
  };

/** Labels a request for the BYOK-only rollout warning from what the seam knows. */
function getByokOnlyCallKind(
  requestedModelId: string,
  messageCallType: LLMMessageCallType | undefined,
  getSessionModelId: () => string
): LLMOperation {
  if (isShieldModelId(requestedModelId)) return LLMOperation.Shield;
  if (isImageModelId(requestedModelId)) return LLMOperation.Image;
  return (
    (messageCallType && BYOK_ONLY_CALL_KINDS[messageCallType]) ||
    (requestedModelId === getSessionModelId()
      ? LLMOperation.MainTurn
      : LLMOperation.Other)
  );
}

/** `usage` with each negative or non-finite count as zero. */
function floorTokenCounts(usage: RecordedTokenUsage): RecordedTokenUsage {
  const floored = { ...usage };
  for (const field of Object.keys(floored) as (keyof RecordedTokenUsage)[]) {
    const count = floored[field];
    if (count !== undefined && !(Number.isFinite(count) && count >= 0)) {
      floored[field] = 0;
    }
  }
  return floored;
}

/** Converts sanitized inclusive output to BYOK billing's disjoint counts. */
function toBYOKTokenUsage(usage: TokenUsage): TokenUsage {
  // Keep the existing thinking estimate when a gateway has no output count.
  const thinkingTokens =
    usage.outputTokens === 0
      ? usage.thinkingTokens
      : Math.min(usage.thinkingTokens, usage.outputTokens);
  return {
    ...usage,
    outputTokens: Math.max(0, usage.outputTokens - thinkingTokens),
    thinkingTokens,
  };
}

/**
 * The request field through which a custom model's `extraArgs` replace the
 * whole system prompt, on each route where that override still sends the
 * conversation.
 */
const SYSTEM_PROMPT_FIELD_BY_ROUTE: Partial<Record<ProviderRoute, string>> = {
  [ProviderRoute.Anthropic]: 'system',
  [ProviderRoute.OpenAIResponses]: 'instructions',
};

/**
 * `history` with the personal instructions block leading its first user turn
 * as a reminder, for a request whose system prompt `extraArgs` replace. The
 * host escapes the block's system tags, so the reminder holds it whole.
 */
function withPersonalInstructionsInFirstTurn(
  history: FactoryDroidMessageWithCaching[],
  personalInstructions: string
): FactoryDroidMessageWithCaching[] {
  const firstTurn = history.findIndex(
    (message) => message.role === MessageRole.User
  );
  return history.map((message, index) =>
    index === firstTurn
      ? {
          ...message,
          content: [
            {
              type: MessageContentBlockType.Text,
              text: `<system-reminder>\n${personalInstructions}\n</system-reminder>`,
            },
            ...message.content,
          ],
        }
      : message
  );
}

/**
 * `reasoningParams` with the fields that keep replayed reasoning in a custom
 * endpoint's chat template. A field both set, such as Z.ai's `thinking` beside
 * a custom thinking budget, merges key by key.
 */
function withPreservedThinkingParams(
  reasoningParams: Record<string, unknown>,
  preservedThinkingParams: Record<string, unknown>
): Record<string, unknown> {
  const merged = { ...reasoningParams };
  for (const [field, value] of Object.entries(preservedThinkingParams)) {
    const current = merged[field];
    merged[field] =
      isRecord(current) && isRecord(value) ? { ...current, ...value } : value;
  }
  return merged;
}

/**
 * Finish the `extraArgs` override of the replayed-reasoning fields once they
 * are spread: an override object merges over the added one key by key instead
 * of replacing it, and a `null` override drops the field.
 */
function applyExtraArgsToPreservedThinkingParams({
  params,
  preservedThinkingParams,
  extraArgs,
}: {
  params: Record<string, unknown>;
  preservedThinkingParams: Record<string, unknown>;
  extraArgs: Record<string, unknown> | undefined;
}): void {
  if (!extraArgs) return;
  for (const [field, value] of Object.entries(preservedThinkingParams)) {
    if (!Object.hasOwn(extraArgs, field)) continue;
    const override = extraArgs[field];
    if (override === null) {
      delete params[field];
    } else if (isRecord(override) && isRecord(value)) {
      params[field] = { ...value, ...override };
    }
  }
}

/** Request fields that carry a reasoning effort, as a level or `{ effort }`. */
type RequestEffortField = 'output_config' | 'reasoning' | 'reasoning_effort';

/**
 * Effort a custom-model usage report carries: the selected effort, or the level
 * a `customModel.extraArgs` override names. `extraArgs` merge over the
 * generated request, so an override of a field naming the effort decides what
 * the provider receives, and one naming no known level reads as absent. Only a
 * value the request still carries counts: Anthropic re-applies its own
 * `output_config` over `extraArgs`. Shaping that changes the effort without an
 * override, such as thinking guards or unsupported levels, still reports the
 * selected effort; reading it back would duplicate the request builders.
 */
function getReportedReasoningEffort({
  reasoningEffort,
  extraArgs,
  sentFields,
  effortFields,
}: {
  reasoningEffort: ReasoningEffort | undefined;
  extraArgs: Record<string, unknown> | undefined;
  sentFields: unknown;
  effortFields: readonly RequestEffortField[];
}): ReasoningEffort | undefined {
  if (!extraArgs || typeof sentFields !== 'object' || sentFields === null) {
    return reasoningEffort;
  }
  for (const field of effortFields) {
    const sent: unknown = Reflect.get(sentFields, field);
    if (!Object.hasOwn(extraArgs, field) || sent !== extraArgs[field]) {
      continue;
    }
    const effort =
      typeof sent === 'object' && sent !== null && 'effort' in sent
        ? sent.effort
        : sent;
    return typeof effort === 'string'
      ? parseReasoningEffort(effort)
      : undefined;
  }
  return reasoningEffort;
}

/**
 * Reasoning efforts cheapest-first, taken straight from the `ReasoningEffort`
 * declaration order (which is already ascending by effort; a sortedness test
 * in `@factory/droid-sdk-ext` guards against a reorder silently breaking the
 * floor). The first level a model supports wins, so the request stays valid
 * for models without an Off switch (GPT-5.x codex floors at Low, MiniMax M2.7
 * stays High and relies on the output-cap headroom instead).
 */
const REASONING_EFFORTS_BY_ASCENDING_EFFORT: ReasoningEffort[] =
  Object.values(ReasoningEffort);

/**
 * Extra output-token allowance when the floored effort still has reasoning
 * enabled, so reasoning that shares the output budget (chat-completions
 * `reasoning_content`, Anthropic thinking) cannot starve small output caps
 * (e.g. the compaction summary reserve).
 */
const REASONING_HEADROOM_TOKENS = 8192;
const MANAGED_ANTHROPIC_STREAM_IDLE_TIMEOUT_MS = 4 * 60 * 1000;
/**
 * Extended thinking can go silent for minutes between thinking deltas while
 * the model is still working. Cutting it off at the generic stall bound
 * restarts the same long think on retry and repeats the timeout, so an open
 * thinking block gets a longer budget than first-byte and text/tool stalls.
 */
const MANAGED_ANTHROPIC_THINKING_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const ANTHROPIC_STREAM_COMPLETION_GRACE_MS = 250;

function isAnthropicTerminalEvent(
  event: Anthropic.MessageStreamEvent
): boolean {
  return (
    event.type === 'message_stop' ||
    (event.type === 'message_delta' && event.delta?.stop_reason != null)
  );
}

function isReasoningDisabledEffort(effort: ReasoningEffort): boolean {
  return effort === ReasoningEffort.Off || effort === ReasoningEffort.None;
}

/**
 * The level a request may carry for `effort` under the organization's
 * `disabled` levels on a registry model. The proxy refuses the level it reads
 * off the wire, which the route can translate (Gemini sends Minimal as LOW),
 * so a level is refused when it or the level the proxy reads for it on
 * `apiProvider` is disabled, and steps to the nearest level that is neither.
 * Off is never disabled on a model that has it: the proxy admits a disabled
 * level such an Off request is read as. On a model without Off, and for None,
 * the level is checked like any other, because the proxy can read it as a
 * real level (GLM-5.3 on Databricks sends Off as max; adaptive thinking with
 * no effort reads as High); a refused one steps to Off where the model has
 * it, else to the nearest allowed level to the one the proxy reads.
 */
function resolveSendableReasoningEffort({
  modelId,
  support,
  effort,
  disabled,
  apiProvider,
}: {
  modelId: string;
  support: Parameters<typeof resolveAllowedReasoningEffort>[0];
  effort: ReasoningEffort;
  disabled: readonly ReasoningEffort[];
  apiProvider: ApiProvider | null | undefined;
}): ReasoningEffort {
  const modelHasOff = support.supported.includes(ReasoningEffort.Off);
  if (
    disabled.length === 0 ||
    (effort === ReasoningEffort.Off && modelHasOff)
  ) {
    return effort;
  }
  const proxyRead = (level: ReasoningEffort) =>
    getProxyReadReasoningEffort({ modelId, effort: level, apiProvider });
  const isRefused = (level: ReasoningEffort): boolean => {
    if (disabled.includes(level)) return true;
    const read = proxyRead(level);
    return read !== undefined && disabled.includes(read);
  };
  if (!isRefused(effort)) return effort;
  let anchor: ReasoningEffort = effort;
  if (isReasoningDisabledEffort(effort)) {
    if (modelHasOff) return ReasoningEffort.Off;
    anchor = proxyRead(effort) ?? effort;
  }
  const refused = [
    anchor,
    ...support.supported.filter(
      (level) => !isReasoningDisabledEffort(level) && isRefused(level)
    ),
  ];
  return resolveAllowedReasoningEffort(support, anchor, refused);
}
/**
 * Floor the effort to the cheapest level the model supports, so session-level
 * high/xhigh/max reasoning cannot produce thinking-only answers under small
 * output caps. An explicit caller effort wins; models without a registry
 * effort set keep the session effort.
 */
function resolveEffortFloor({
  minimizeReasoning,
  hasExplicitEffort,
  supportedEfforts,
  fallbackEffort,
}: {
  minimizeReasoning: boolean | undefined;
  hasExplicitEffort: boolean;
  supportedEfforts: readonly ReasoningEffort[] | undefined;
  fallbackEffort: ReasoningEffort;
}): ReasoningEffort {
  if (!minimizeReasoning || hasExplicitEffort || !supportedEfforts) {
    return fallbackEffort;
  }
  return (
    REASONING_EFFORTS_BY_ASCENDING_EFFORT.find((effort) =>
      supportedEfforts.includes(effort)
    ) ?? fallbackEffort
  );
}

/**
 * Bound an output ceiling by a custom model's declared context window.
 * Providers reserve the requested output inside the window, so asking for
 * more than half of it leaves the prompt too little room; foreground BYOK
 * turns apply the same half-window cap before they reach this client.
 */
function boundOutputCeilingByCustomWindow(
  ceiling: number | undefined,
  customModel: Pick<CustomModel, 'maxContextLimit'> | null
): number | undefined {
  const window = customModel?.maxContextLimit;
  if (window === undefined || window <= 0) return ceiling;
  const windowCap = Math.floor(window / 2);
  return ceiling === undefined ? windowCap : Math.min(ceiling, windowCap);
}

function needsReasoningHeadroom({
  expectsText,
  reasoningEffort,
  isCustomModel,
}: {
  expectsText: boolean | undefined;
  reasoningEffort: ReasoningEffort;
  isCustomModel: boolean;
}): boolean {
  return (
    expectsText === true &&
    (!isReasoningDisabledEffort(reasoningEffort) || isCustomModel)
  );
}

/**
 * Resolve the output cap when text is required. When the resolved effort still
 * has reasoning enabled (floored models without an Off switch, or pinned-effort
 * callers), or when a custom endpoint may ignore a disabled effort, add
 * headroom bounded by the model/custom output ceiling so shared-budget
 * reasoning cannot consume the entire cap.
 */
function resolveMaxTokensWithReasoningHeadroom({
  maxTokensOverride,
  expectsText,
  reasoningEffort,
  isCustomModel,
  ceiling,
}: {
  maxTokensOverride: number | undefined;
  expectsText: boolean | undefined;
  reasoningEffort: ReasoningEffort;
  isCustomModel: boolean;
  ceiling: number | undefined;
}): number | undefined {
  if (maxTokensOverride === undefined) return undefined;
  return Math.min(
    maxTokensOverride +
      (needsReasoningHeadroom({ expectsText, reasoningEffort, isCustomModel })
        ? REASONING_HEADROOM_TOKENS
        : 0),
    ceiling ?? Number.POSITIVE_INFINITY
  );
}

/**
 * Funnel a provider call through the host's optional concurrency
 * limiter. Hosts that don't supply one (the default — interactive UI)
 * call `fn` directly with no overhead.
 */
async function runWithLimiter<T>(
  limiter: SendMessageRequestLimiter | undefined,
  fn: () => Promise<T>
): Promise<T> {
  return limiter ? limiter.run(fn) : fn();
}

/**
 * Decides which provider lock (if any) to honor on a retry. Capacity,
 * overload, and throttling signals mean the locked proxy is unhealthy, and
 * provider-specific hard failures (e.g. a 404 for a model the locked
 * provider cannot serve) can only succeed elsewhere — both bypass the lock
 * so rotation can happen. HTTP 5xx get one retry only on the starting provider;
 * after an actual rotation, fallback 5xx rotate immediately. Marked 504s and
 * proxy credit-exhaustion 503s bypass the grace retry. Status-less capacity,
 * throttling, hard failures, and repeated network failures retain precedence
 * when no counted server failure is present.
 */
function getRetryProviderLock({
  error,
  currentProvider,
  repeatedProviderFailure,
  consecutiveServerFailures,
  immediateProviderFailure,
  hasRotatedProvider,
}: {
  error: unknown;
  currentProvider: ApiProvider | undefined;
  repeatedProviderFailure: boolean;
  consecutiveServerFailures: number;
  immediateProviderFailure: boolean;
  hasRotatedProvider: boolean;
}): ApiProvider | null {
  // A host-limit cut is not a provider failure, and its single retry should
  // keep the provider's warm prompt cache.
  if (error instanceof LLMHostDurationLimitError)
    return currentProvider ?? null;
  if (immediateProviderFailure) return null;
  if (consecutiveServerFailures > 0) {
    return hasRotatedProvider || consecutiveServerFailures >= 2
      ? null
      : (currentProvider ?? null);
  }
  if (
    repeatedProviderFailure ||
    isProviderCapacityError(error) ||
    isOverloadedError(error) ||
    isThrottlingError(error) ||
    isRetryableOnAnotherProvider(error, currentProvider)
  ) {
    return null;
  }

  return currentProvider ?? null;
}

/**
 * Records an upstream HTTP request id for the attempt and, when the response
 * carried none, reports the header names once per provider (or once per BYOK
 * host, since each gateway sends its own set) so the missing header name can
 * be added to the lookup list.
 */
function captureUpstreamRequestIdFromHeaders({
  headers,
  apiProvider,
  customModel,
  provider,
}: {
  headers: Headers;
  apiProvider: ApiProvider | undefined;
  customModel: Pick<CustomModel, 'baseUrl'> | null;
  provider: ModelProvider;
}): string | undefined {
  const upstreamRequestId = extractUpstreamRequestId(headers);
  let providerKey: string | undefined = apiProvider;
  if (customModel) {
    const host =
      customModel.baseUrl && URL.canParse(customModel.baseUrl)
        ? new URL(customModel.baseUrl).hostname
        : undefined;
    providerKey = host ? `${provider}_byok:${host}` : `${provider}_byok`;
  }
  reportMissingUpstreamRequestIdHeaderOnce({
    headers,
    upstreamRequestId,
    providerKey,
  });
  return upstreamRequestId;
}

/** What a BYOK usage report says about its request, besides the usage. */
interface CustomModelUsageReport {
  customModel: CustomModel;
  /** The model the request named: the session prices it, the report names it. */
  model: string;
  sessionId: string;
  assistantMessageId: string;
  routerId?: RouterID;
  /** One per provider request, so the backend counts a repeated report once. */
  usageEventID: string;
  reasoningEffort: ReasoningEffort | undefined;
  /** Sent request object that `customModel.extraArgs` merged into. */
  sentFields: unknown;
  effortFields: readonly RequestEffortField[];
}

/**
 * One provider attempt's streaming state, registered by the attempt so
 * {@link withSendMessageRetry} can commit the usage it was billed for even
 * when the attempt throws or is aborted.
 */
interface AttemptUsage {
  state?: ReturnType<typeof createInitialStreamingState>;
  /**
   * The provider ended the stream with an SSE error event. The managed proxy
   * does not bill those streams, but it does bill a stream cut without a
   * terminal event for the usage reported before the cut.
   */
  endedWithProviderErrorEvent: boolean;
  /**
   * Set by an attempt sent to a custom model's own endpoint: the usage
   * committed for it is also reported for BYOK billing.
   */
  customModelReport?: CustomModelUsageReport;
}

function buildProviderResultFromState({
  state,
  wasAborted,
  usedApiProvider,
  ttftMs,
  midConversationToolChangesActive,
  upstreamRequestId,
  streamDiagnostics,
  streamAttemptCount,
}: {
  state: ReturnType<typeof createInitialStreamingState>;
  wasAborted: boolean;
  usedApiProvider?: ApiProvider;
  ttftMs?: number;
  midConversationToolChangesActive?: boolean;
  upstreamRequestId?: string;
  streamDiagnostics?: SendApiProviderMessageResult['streamDiagnostics'];
  streamAttemptCount?: number;
}): SendApiProviderMessageResult {
  return {
    midConversationToolChangesActive,
    finalStreamingContent:
      state.finalStreamingContent || state.streamingContent,
    toolUses: state.toolUses,
    usage: state.usage,
    toolInputBuffers: state.toolInputBuffers,
    openaiMessageId: undefined,
    openaiEncryptedContent: undefined,
    openaiReasoningId: undefined,
    upstreamResponseId: state.upstreamResponseId,
    thinkingContent: state.thinkingContent,
    thinkingSignature: state.thinkingSignature,
    contentBlocks: state.contentBlocks.filter(
      (block): block is StreamingContentBlock => block != null
    ),
    wasAborted,
    usedApiProvider,
    stopReason: state.stopReason,
    stopDetails: state.stopDetails,
    tokenLogprobs: state.tokenLogprobs,
    factoryContextPercent: state.factoryContextPercent,
    openaiMessageStatus: state.openaiMessageStatus,
    openaiResponseStatus: state.openaiResponseStatus,
    ttftMs,
    anthropicStopReason: state.anthropicStopReason,
    upstreamRequestId,
    streamDiagnostics,
    streamAttemptCount,
  };
}

function canonicalizeStreamingOutputText({
  content,
  contentBlocks,
}: {
  content: string;
  contentBlocks: StreamingContentBlock[] | undefined;
}): {
  content: string;
  contentBlocks: StreamingContentBlock[] | undefined;
  failedCount: number;
} {
  const hasTextBlocks =
    contentBlocks?.some(
      (block) => block.type === StreamingContentBlockType.Text && block.content
    ) ?? false;

  if (!contentBlocks || !hasTextBlocks) {
    const contentResult = canonicalizeJsonRenderTags(content);
    return {
      content: contentResult.content,
      contentBlocks,
      failedCount: contentResult.failedCount,
    };
  }

  // Canonicalize each contiguous run of text blocks as one unit so a
  // <json-render> region split across adjacent blocks is repaired (or left
  // byte-identical) consistently, then apply the exact same replacements to
  // `content`. Both output fields derive from one canonical representation,
  // so joining the returned text blocks always matches the returned content.
  const canonicalBlocks = [...contentBlocks];
  const textRuns: number[][] = [];
  let currentRun: number[] = [];
  const indexOrder = canonicalBlocks
    .map((_, arrayIdx) => arrayIdx)
    .sort((a, b) => canonicalBlocks[a]!.index - canonicalBlocks[b]!.index);
  for (const arrayIdx of indexOrder) {
    if (canonicalBlocks[arrayIdx]!.type === StreamingContentBlockType.Text) {
      currentRun.push(arrayIdx);
    } else if (currentRun.length > 0) {
      textRuns.push(currentRun);
      currentRun = [];
    }
  }
  if (currentRun.length > 0) {
    textRuns.push(currentRun);
  }

  let failedCount = 0;
  const replacements: Array<{ original: string; canonical: string }> = [];
  for (const run of textRuns) {
    const joined = run
      .map((arrayIdx) => canonicalBlocks[arrayIdx]!.content)
      .join('');
    const runResult = canonicalizeJsonRenderTags(joined);
    failedCount += runResult.failedCount;
    if (runResult.content === joined) {
      continue;
    }
    replacements.push({ original: joined, canonical: runResult.content });

    // Preserve block structure when no canonicalized region crossed a block
    // boundary: per-block canonicalization then reproduces the run result.
    const perBlock = run.map((arrayIdx) =>
      canonicalizeJsonRenderTags(canonicalBlocks[arrayIdx]!.content)
    );
    const perBlockJoined = perBlock.map((result) => result.content).join('');
    run.forEach((arrayIdx, runPos) => {
      const blockContent =
        perBlockJoined === runResult.content
          ? perBlock[runPos]!.content
          : // A region crossed block boundaries: collapse the run's text into
            // its first block; emptied text blocks are dropped downstream.
            runPos === 0
            ? runResult.content
            : '';
      if (blockContent !== canonicalBlocks[arrayIdx]!.content) {
        canonicalBlocks[arrayIdx] = {
          ...canonicalBlocks[arrayIdx]!,
          content: blockContent,
        };
      }
    });
  }

  let canonicalContent = content;
  if (replacements.length > 0) {
    const parts: string[] = [];
    let cursor = 0;
    let allRunsLocated = true;
    for (const { original, canonical } of replacements) {
      const matchIdx = content.indexOf(original, cursor);
      if (matchIdx === -1) {
        allRunsLocated = false;
        break;
      }
      parts.push(content.slice(cursor, matchIdx), canonical);
      cursor = matchIdx + original.length;
    }
    if (allRunsLocated) {
      parts.push(content.slice(cursor));
      canonicalContent = parts.join('');
    } else {
      // `content` should be the in-order concatenation of the text blocks; if
      // a run's text can't be located, canonicalize `content` directly so a
      // recoverable spec is never persisted raw.
      canonicalContent = canonicalizeJsonRenderTags(content).content;
    }
  }

  const blocksChanged = canonicalBlocks.some(
    (block, arrayIdx) => block !== contentBlocks[arrayIdx]
  );
  return {
    content: canonicalContent,
    contentBlocks: blocksChanged ? canonicalBlocks : contentBlocks,
    failedCount,
  };
}

/**
 * Rewrite <json-render> regions in a finished turn's text to their canonical
 * serialized form before the StreamingResult is shared. Every consumer
 * (conversation state, JSONL persistence, remote publication, follow-up
 * requests) then reuses the same canonical bytes instead of re-running
 * render-time JSON repair heuristics on every read. Unrecoverable regions are
 * left byte-identical; only counts are logged (never spec content, per CMEK
 * policy).
 */
function canonicalizeJsonRenderInStreamingOutput({
  content,
  contentBlocks,
}: {
  content: string;
  contentBlocks: StreamingContentBlock[] | undefined;
}): { content: string; contentBlocks: StreamingContentBlock[] | undefined } {
  const { failedCount, ...output } = canonicalizeStreamingOutputText({
    content,
    contentBlocks,
  });
  if (failedCount > 0) {
    logWarn('[LLM] Unrecoverable json-render spec in assistant response', {
      count: failedCount,
    });
  }
  return output;
}

/**
 * Prototype-preserving spread.
 *
 * Equivalent to `{ ...base, ...overrides }` but keeps `base`'s prototype
 * chain intact, so method dispatch works correctly when `base` is a
 * class instance (e.g. CLI's `SessionService`). Plain object spread
 * silently drops prototype methods, which is a footgun whenever a host
 * passes `deps.session = getSessionService()` and we want to override a
 * single method without losing the rest.
 */
function withOverrides<T extends object>(base: T, overrides: Partial<T>): T {
  return Object.assign(Object.create(base) as T, overrides);
}

/**
 * Resolve the active model ID considering spec mode state.
 *
 * The `hasSpecModeModel()` guard is critical because `getSpecModeModel()`
 * has a fallback chain that returns the global default model when no
 * explicit spec model is set.
 */
function resolveActiveModel(session: SessionLike): string {
  if (session.isSpecMode() && session.hasSpecModeModel()) {
    return session.getSpecModeModel();
  }
  return session.getModel();
}

/**
 * The turn's tool descriptors: the registry's catalog, which the host builds
 * from everything registered, including the connected editor's tools.
 */
async function resolveToolDescriptors(
  deps: SendMessageDeps,
  sessionId?: string | null
): Promise<LLMToolDescriptor[]> {
  return deps.platform.generateToolsFromRegistry({ sessionId });
}

async function resolveTurnTools(
  deps: SendMessageDeps,
  sessionId?: string | null,
  outputFormat?: SendMessageParams['outputFormat'],
  modelId?: string,
  onToolCatalogResolved?: StreamingCallbacks['onToolCatalogResolved'],
  // Daemon addition (deviation row 221): the turn's model serves Anthropic's
  // own API through a leased credential (the Claude plan), so the host builds
  // the deferred-tool catalog for it whatever the global flag says.
  nativeToolChanges = false
): Promise<ResolvedTurnTools> {
  // `getTools` hosts (one-shot completions, headless eval/prompt-tuning deps)
  // bypass turn tool resolution entirely. Running the platform hook here would
  // let a background one-shot turn sharing a live session's id overwrite that
  // session's deferred-tool ToolSearch registry with the override tools
  // (usually `[]`), yielding spurious "Not found: <tool>" ToolSearch errors
  // mid-turn (CLI-1187).
  if (deps.getTools) {
    onToolCatalogResolved?.([]);
    return deps.getTools();
  }
  // A pinned prefix was captured without a structured-output obligation.
  const pinned =
    modelId !== undefined && !outputFormat
      ? deps.getRequestPrefixPin?.(modelId)
      : undefined;
  if (pinned) {
    // The pinned tools are another session's snapshot, not this host's
    // catalog, so nothing here may authorize an MCP call.
    onToolCatalogResolved?.([]);
    return pinned.tools;
  }

  const descriptors = await resolveToolDescriptors(deps, sessionId);
  const resolved = await deps.platform.resolveTurnTools?.({
    tools: descriptors,
    sessionId,
    outputFormat,
    nativeToolChanges,
  });
  onToolCatalogResolved?.(descriptors);

  if (resolved) {
    return {
      tools: resolved.tools as Anthropic.Tool[],
      toolSearchMetrics: resolved.toolSearchMetrics,
      ...(resolved.midConversationToolChanges
        ? {
            midConversationToolChanges: {
              ...resolved.midConversationToolChanges,
              tools: resolved.midConversationToolChanges
                .tools as Anthropic.Tool[],
            },
          }
        : {}),
      nestedToolNames: resolved.nestedToolNames,
    };
  }

  return {
    tools: descriptors.map((descriptor) => descriptor.spec as Anthropic.Tool),
  };
}

function isContentFilterResult(result: {
  wasAborted: boolean;
  stopReason?: LanguageModelFinishReason;
}): boolean {
  return (
    !result.wasAborted &&
    result.stopReason === LanguageModelFinishReason.ContentFilter
  );
}

function recordToolSearchMetrics({
  metadata,
  usage,
  recordCacheHitSample,
  modelCtx,
  usedApiProvider,
  sessionId,
  assistantMessageId,
  midConversationToolChangesActive,
}: {
  metadata?: ToolSearchMetricsMetadata;
  usage: StreamingResult['usage'];
  recordCacheHitSample: boolean;
  modelCtx: ModelContext;
  usedApiProvider?: ApiProvider;
  sessionId?: string | null;
  assistantMessageId?: string;
  midConversationToolChangesActive?: boolean;
}): void {
  if (!metadata) return;

  const labels: MetricLabels = {
    midConversationToolChangesActive: midConversationToolChangesActive ?? false,
    modelId: (modelCtx.config?.id ?? modelCtx.model) as string,
    modelProvider: modelCtx.provider,
    apiProvider: usedApiProvider ?? modelCtx.apiModelProvider,
    isSpecMode: modelCtx.isSpecMode,
    surface: 'factory-cli',
    sessionId: sessionId ?? undefined,
    assistantMessageId,
    mcpToolSearchEnabled: metadata.mcpToolSearchEnabled,
    toolSearchPhase: metadata.toolSearchPhase,
    exposedToolCount: metadata.exposedToolCount,
    hiddenToolCount: metadata.hiddenToolCount,
    loadedDeferredToolCount: metadata.loadedDeferredToolCount,
    deferredReminderTokens: metadata.deferredReminderTokens,
    estimatedNetToolContextTokens: metadata.estimatedNetToolContextTokens,
    estimatedTokensSaved: metadata.estimatedTokensSaved,
  };

  const tokenMetrics = [
    {
      tokenKind: 'baseline_full_tools',
      value: metadata.baselineToolSchemaTokens,
    },
    {
      tokenKind: 'exposed_tools',
      value: metadata.exposedToolSchemaTokens,
    },
    {
      tokenKind: 'deferred_reminder',
      value: metadata.deferredReminderTokens,
    },
    {
      tokenKind: 'estimated_net_tool_context',
      value: metadata.estimatedNetToolContextTokens,
    },
  ];

  for (const metric of tokenMetrics) {
    Metrics.recordHistogram(
      Metric.MCP_TOOL_SEARCH_CONTEXT_TOKENS,
      metric.value,
      {
        ...labels,
        tokenKind: metric.tokenKind,
      }
    );
  }

  Metrics.recordHistogram(
    Metric.MCP_TOOL_SEARCH_ESTIMATED_TOKEN_SAVINGS,
    metadata.estimatedTokensSaved,
    labels
  );

  const cacheDenominator =
    usage.inputTokens +
    usage.cacheCreationInputTokens +
    usage.cacheReadInputTokens;
  if (recordCacheHitSample) {
    Metrics.recordHistogram(
      Metric.MCP_TOOL_SEARCH_CACHE_HIT_RATE,
      cacheDenominator > 0 ? usage.cacheReadInputTokens / cacheDenominator : 0,
      labels
    );
  }
}

/**
 * Build a `SendMessageHostDeps` for headless callers — eval runners,
 * prompt-tuning candidate generators, batch scripts. Use this when
 * there's no interactive session backing the turn; just pre-built
 * provider clients, a model id, and (optionally) a concurrency gate.
 *
 * Use {@link createSendMessageClient} directly with full
 * `SendMessageHostDeps` whenever a real session/UI is involved.
 */
export function buildHeadlessHostDeps(
  opts: HeadlessHostDepsOptions
): SendMessageHostDeps {
  return {
    llmClientsRef: {
      current: {
        ...createLlmClients(),
        anthropic: opts.anthropicClient ?? null,
        openai: opts.openaiClient ?? null,
      },
    },
    abortControllerRef: { current: null },
    getSystemPromptOverride: () => undefined,
    getOutputStylePrompt: () => undefined,
    getPersonalInstructions: async () => undefined,
    session: {
      getModel: () => opts.modelId,
      setModel: () => {},
      getSpecModeModel: () => opts.modelId,
      setSpecModeModel: () => {},
      hasSpecModeModel: () => false,
      getReasoningEffort: () => opts.reasoningEffort,
      getSpecModeReasoningEffort: () => opts.reasoningEffort,
      isSpecMode: () => false,
      getLockedApiProvider: () => opts.apiProvider ?? null,
      addTokenUsage: () => {},
      commitTurnTokenUsage: () => {},
    },
    settings: {
      getModelPolicy: () => ({ allowCustomModels: true }),
      getCustomModels: () => opts.customModels ?? [],
      getModelSource: () => undefined,
      getLlmRequestTimeout: () => 600_000,
    },
    getRetryStrategy: () => RetryStrategy.NonInteractive,
    requestLimiter: opts.requestLimiter,
    getTools: () => ({ tools: opts.tools }),
  };
}

// ---------------------------------------------------------------------------
// Public factory
// ---------------------------------------------------------------------------

function getRequestModelId(
  request: { model?: unknown },
  fallbackModelId: string
): string {
  return typeof request.model === 'string' && request.model.trim()
    ? request.model
    : fallbackModelId;
}

/**
 * Build a provider-agnostic send-message client given a typed dependency
 * bundle. Hosts are responsible for translating their environment into
 * {@link SendMessageDeps} and wiring the resulting handlers into their
 * UI / agent loop.
 */
/**
 * Models that ran during a turn, read off the server-side fallback switch
 * points. Each `fallback` block names the model that declined and the one that
 * took over, so both sides count as attempted.
 */
function collectAttemptedModels(
  contentBlocks: StreamingContentBlock[] | undefined
): string[] {
  const attempted = new Set<string>();
  for (const block of contentBlocks ?? []) {
    if (block?.type !== StreamingContentBlockType.Fallback) continue;
    if (block.fallbackFromModel) attempted.add(block.fallbackFromModel);
    if (block.fallbackToModel) attempted.add(block.fallbackToModel);
  }
  return [...attempted];
}

/**
 * The model as Factory telemetry may name it: a Factory chat, Droid Shield or
 * image model id as it is, a custom model as `custom`, anything else as
 * `unknown`.
 */
function telemetryModelId(modelId: string): string | undefined {
  return isShieldModelId(modelId) || isImageModelId(modelId)
    ? modelId
    : loggableModelRef(modelId);
}

/** The inference boundary consumes one decision, including warn-first rollout. */
function validateInferenceModelAccess({
  requestedModelId,
  customModels,
  policy,
  environment,
  forSend,
  isEnforced,
  operation,
}: Parameters<typeof resolveByokInferenceModel>[0] & {
  forSend: boolean;
  isEnforced: () => boolean;
  operation: () => LLMOperation;
}): ModelAccessDecision {
  if (!forSend || !isByokOnlyPolicy(policy)) return { allowed: true };
  const selected = resolveByokInferenceModel({
    requestedModelId,
    customModels,
    policy,
    environment,
  });
  const enforced = isEnforced();
  if (selected !== undefined) return { allowed: true };
  const reason = getByokOnlyRefusalReason(requestedModelId, customModels);
  if (enforced) {
    return {
      allowed: false,
      reason:
        reason === 'removed custom pin'
          ? MODEL_CONFIGURATION_UNAVAILABLE_MESSAGE
          : MODEL_INFERENCE_POLICY_BLOCKED_MESSAGE,
    };
  }
  const callKind = operation();
  logWarnOnce(
    `byok-only-refuse:${callKind}:${requestedModelId}`,
    '[LLM] BYOK-only policy would refuse a request',
    {
      outcome: 'refuse',
      operation: callKind,
      modelId: telemetryModelId(requestedModelId),
      reason,
    }
  );
  return { allowed: true };
}

export function createSendMessageClient(
  deps: SendMessageDeps
): SendMessageClient {
  let currentAnthropicProvider: ApiProvider | undefined;
  let currentChatCompletionsProvider: ApiProvider | undefined;
  let providerCursorModel: string | undefined;
  let providerCursorSessionId: string | undefined;
  // Flag set when abortStreaming() is called before an AbortController exists.
  // Provider functions check this immediately after creating their controller.
  let pendingAbort = false;
  // Host capability probe: whether ambient AWS credential providers are allowed.
  // The CLI derives this capability from the active agent runtime scope, so it
  // is context-sensitive rather than client-constant. Resolve it when a model
  // initialization begins, not at client construction: a client created
  // outside an agent scope but initialized inside one must use the scoped
  // policy. Each init flow captures the value once and threads it into the
  // ModelInit request, the Bedrock credential cache key, and the proactive
  // failure cache so the three sites can never drift.
  const resolveAllowAmbientAwsCredentialProviders = (): boolean =>
    deps.platform.allowAmbientAwsCredentialProviders?.() ?? true;
  // Normalizing a full request for the monitor costs milliseconds on the main
  // thread, so it runs once the send has settled (bytes already on the wire)
  // and before the attempt's response or error is processed. A rejected send
  // is recorded too: the provider may still have processed that prompt.
  // Promotions, titles, and other one-shots share the session id but not its
  // conversation, so only main agent turns move the session's baseline.
  const recordPromptCacheRequestAfterSend = async <T>(
    send: Promise<T>,
    input: PromptCacheBreakMonitorInput
  ): Promise<T> => {
    try {
      return await send;
    } finally {
      if (deps.platform.sendsMainAgentTurns) {
        promptCacheBreakMonitor.recordOutgoingRequest(input);
      }
    }
  };

  const persistSuccessfulProviderLock = ({
    result,
    customModel,
  }: PersistSuccessfulProviderLockParams): void => {
    const successfulProvider = result.usedApiProvider;
    if (!customModel && !result.wasAborted && successfulProvider) {
      deps.session.updateLockedApiProvider?.(successfulProvider);
    }
  };

  const { llmClientsRef, abortControllerRef } = deps;

  const retryStrategy = deps.getRetryStrategy();
  const createRequestHeaders = async ({
    customModel,
    proxy,
    customHeaders,
  }: {
    customModel: CustomModel | null;
    proxy: Parameters<SendMessagePlatform['createProxyHeaders']>[0];
    customHeaders: Record<string, string>;
  }): Promise<Record<string, string>> => {
    if (!customModel) return await deps.platform.createProxyHeaders(proxy);

    return {
      ...customHeaders,
      'User-Agent': deps.platform.userAgent(),
      ...getByokProviderHeaders({
        customModel,
        sessionId: proxy.sessionId,
        customHeaders,
      }),
    };
  };

  let activeModelInit:
    | {
        key: string;
        entry: AbortableInFlight<void>;
      }
    | undefined;

  const cliChunkProcessingOptions = {
    // No chunk processor floors what an endpoint reports, and a negative or
    // non-finite count would shrink the session's context snapshot.
    onTokenUsage: (usage, isStreaming) =>
      deps.session.addTokenUsage(floorTokenCounts(usage), isStreaming),
  } satisfies Partial<ChunkProcessingOptions>;

  /**
   * Floors the counts a custom model's own endpoint reported. No chunk
   * processor does, so a gateway returning a negative or non-finite count
   * would otherwise bill as negative credits and reach the session's totals.
   */
  const sanitizeCustomModelUsage = (
    { model, sessionId }: CustomModelUsageReport,
    reported: SendApiProviderMessageResult['usage']
  ): SendApiProviderMessageResult['usage'] => {
    const { usage, invalidFields, invalidValues } =
      sanitizeTokenUsage(reported);
    if (invalidFields.length > 0) {
      logError(
        '[LLM] Custom model reported invalid token usage, clamping to 0',
        {
          modelId: model,
          sessionId,
          reason: invalidFields.join(','),
          before: invalidValues,
        }
      );
    }
    return { ...reported, ...usage };
  };

  /**
   * Reports the sanitized usage a custom model's own endpoint billed, for
   * BYOK billing. `sendGeminiNativeMessage` has nothing to report: it only
   * ever calls the managed proxy, which bills the request itself. A Gemini
   * model on the user's own key is sent as generic chat completions and
   * reported from there.
   */
  const recordCustomModelUsage = (
    {
      customModel,
      model,
      sessionId,
      assistantMessageId,
      routerId,
      usageEventID,
      reasoningEffort,
      sentFields,
      effortFields,
    }: CustomModelUsageReport,
    billedUsage: SendApiProviderMessageResult['usage']
  ): void => {
    // BYOK pricing does not depend on cache TTL, so the report omits the split.
    const { cacheCreationOneHourInputTokens: _oneHour, ...usage } = billedUsage;
    void deps.platform.recordCustomModelUsage({
      usageEventID,
      model,
      baseUrl: getCustomModelUsageBaseUrl(customModel),
      usage: toBYOKTokenUsage(usage),
      sessionId,
      messageId: assistantMessageId,
      ...(routerId && { routerId }),
      reasoningEffort: getReportedReasoningEffort({
        reasoningEffort,
        extraArgs: customModel.extraArgs,
        sentFields,
        effortFields,
      }),
    });
  };

  const createLlmRetryHandlers = ({
    model,
    customModel,
    getApiProvider,
    recordProviderAttempt,
    wireProvider,
    sessionId,
    assistantMessageId,
    setApiProvider,
    hasProviderRotation,
    onProviderRotate,
    getStreamDiagnostics,
    getUpstreamRequestId,
    recordUpstreamRequestId,
    getErrorContext,
    takeTransportSwitchProviderLock,
  }: {
    model: string;
    customModel: CustomModel | null;
    getApiProvider: () => ApiProvider | undefined;
    recordProviderAttempt: ProviderMessageParams['recordProviderAttempt'];
    wireProvider: HandleLlmErrorRequest['provider'];
    sessionId: string;
    assistantMessageId: string;
    setApiProvider?: (provider: ApiProvider) => void;
    hasProviderRotation?: () => boolean;
    onProviderRotate?: StreamingCallbacks['onProviderRotate'];
    getStreamDiagnostics?: () => HandleLlmErrorRequest['streamDiagnostics'];
    getUpstreamRequestId?: () => string | undefined;
    recordUpstreamRequestId: ProviderMessageParams['recordUpstreamRequestId'];
    getErrorContext?: () => Pick<
      HandleLlmErrorRequest,
      'connectionId' | 'upstreamResponseId'
    >;
    /**
     * The provider to keep when the failed attempt only switches the retry's
     * transport. That attempt failed on the transport, not the provider, so
     * it neither rotates the provider nor counts as the provider's failure
     * when the retry fails. Reading it clears it.
     */
    takeTransportSwitchProviderLock?: () => ApiProvider | undefined;
  }) => {
    let lastRetryAttempt = 0;
    let retriedAttemptProvider: ApiProvider | undefined;
    let lastFailedProvider: ApiProvider | undefined;
    let consecutiveServerFailures = 0;
    let hasRotatedProvider = false;
    const logAttemptError = ({
      error,
      attempt,
    }: Pick<HandleLlmErrorRequest, 'error' | 'attempt'>): void => {
      const upstreamRequestId =
        getUpstreamRequestId?.() ?? extractUpstreamRequestIdFromError(error);
      recordUpstreamRequestId(upstreamRequestId);
      deps.platform.handleLlmError({
        error,
        attempt,
        model,
        apiProvider: getApiProvider(),
        provider: wireProvider,
        sessionId,
        assistantMessageId,
        upstreamRequestId,
        streamDiagnostics: getStreamDiagnostics?.(),
        ...getErrorContext?.(),
      });
    };
    return {
      getApiProvider,
      recordProviderAttempt,
      onAllError: async (error: unknown) => {
        if (isAbortError(error)) {
          return ABORTED_RESULT;
        }
        // Deterministic WebSocket rejections bypass the retry callback, but
        // still need the same content-free correlation as retryable errors.
        if (getErrorContext?.().connectionId && !isRetryableLLMError(error)) {
          logAttemptError({ error, attempt: lastRetryAttempt + 1 });
        }
        recordUpstreamRequestId(
          getUpstreamRequestId?.() ?? extractUpstreamRequestIdFromError(error)
        );
        markDroidCoreLlmRequestError(error);
        throw error;
      },
      onRetry: (error: unknown, attempt: number) => {
        lastRetryAttempt = attempt;
        // Read before `onBeforeRetry` may choose the retry's provider.
        retriedAttemptProvider = getApiProvider();
        logAttemptError({ error, attempt });
      },
      onBeforeRetry: (error: unknown) => {
        const provider = getApiProvider();
        const repeatedProviderFailure = provider === lastFailedProvider;
        const status = extractHttpStatus(error);
        const isNetworkFailure = extractErrorName(error) === 'LLMNetworkError';
        const immediateProviderFailure =
          !isNetworkFailure &&
          ((status === 504 &&
            extractErrorHeaders(error)?.get(LLM_PROXY_UPSTREAM_ERROR_HEADER) ===
              '1') ||
            isProviderCreditsExhaustedError(error, model));
        // Network mapping owns intermediary failures even when the cause
        // retains a 5xx for diagnostics: no provider saw that request.
        const isServerFailure =
          !isNetworkFailure &&
          !immediateProviderFailure &&
          status !== undefined &&
          status >= 500 &&
          status < 600;
        consecutiveServerFailures = isServerFailure
          ? (repeatedProviderFailure ? consecutiveServerFailures : 0) + 1
          : 0;
        const transportSwitchProviderLock = takeTransportSwitchProviderLock?.();
        // A host-limit cut is not the provider's failure either, so a short
        // cut after it still gets the provider's first-failure retry.
        if (
          !transportSwitchProviderLock &&
          !(error instanceof LLMHostDurationLimitError)
        )
          lastFailedProvider = provider;
        if (setApiProvider) {
          const nextProvider = deps.platform.getNextProvider({
            model,
            sessionId,
            currentProvider: provider,
            rotateIfValid: hasProviderRotation?.() ?? false,
            onRotate: onProviderRotate,
            lockedProvider:
              transportSwitchProviderLock ??
              getRetryProviderLock({
                error,
                currentProvider: provider,
                repeatedProviderFailure,
                consecutiveServerFailures,
                immediateProviderFailure,
                hasRotatedProvider,
              }),
          });
          hasRotatedProvider ||= nextProvider !== provider;
          setApiProvider(nextProvider);
        }
      },
      onRetryScheduled: (error: unknown, attempt: number, waitMs: number) => {
        deps.platform.onLlmRetryScheduled?.({
          sessionId,
          attempt,
          error,
          waitMs,
          modelId: telemetryModelId(customModel?.id ?? model),
          apiProvider: retriedAttemptProvider,
          assistantMessageId,
        });
      },
    };
  };

  /**
   * Return the Anthropic client, re-creating it if the ref was nulled
   * (e.g. by a React re-render between retry attempts).
   */
  let lastAnthropicBaseURL: string | null = null;
  let lastAnthropicCredential: string | null = null;
  let lastAnthropicAuthMode: CustomModelAuthMode | null = null;
  let lastAnthropicSource: ModelContext['modelSource'];

  // A customer-hosted Prem pins managed traffic to managedFetch and runs as a
  // Node server, without the Factory-hosted proxy's function duration limit.
  const managedProxyHasHostDurationLimit = !deps.platform.managedFetch;

  // Only Factory-hosted HTTP routes refuse large bodies: not BYOK, not Prem
  // (pinned managedFetch), not the Responses WebSocket.
  const limitHostedHttpMedia = <T extends FactoryDroidMessage>(
    history: T[],
    customModel: unknown
  ): T[] =>
    customModel || deps.platform.managedFetch
      ? history
      : (limitConversationPDFs(
          limitConversationImages(
            history,
            undefined,
            MANAGED_INLINE_MEDIA_BYTES_BUDGET
          ),
          undefined,
          MANAGED_INLINE_MEDIA_BYTES_BUDGET
        ) as T[]);

  const prepareClaudeRequestHistory = (
    history: FactoryDroidMessageWithCaching[],
    modelId: string,
    config: ModelContext['config']
  ): FactoryDroidMessageWithCaching[] => {
    const isClaude = config
      ? config.provider === ModelProvider.ANTHROPIC
      : /(?:^|[./:])claude[-_.]/i.test(modelId);
    return isClaude ? insertTurnBoundaries(history) : history;
  };

  const ensureAnthropicClient = (
    customModel?: HttpCustomModel | null
  ): Anthropic => {
    const source = customModel
      ? deps.settings.getModelSource(customModel.id)
      : undefined;
    // The credential and auth mode are baked into the SDK client, so both are
    // part of the rebuild fingerprint alongside the base URL.
    const {
      baseURL: targetBaseURL,
      credential: targetCredential,
      authMode: targetAuthMode,
    } = resolveSdkClientTarget(
      customModel,
      deps.platform.llmProxyUrls.anthropicMessagesBaseUrl
    );

    const clients = llmClientsRef.current;
    if (
      !customModel &&
      !deps.platform.managedFetch &&
      clients.anthropic &&
      lastAnthropicBaseURL === null
    ) {
      lastAnthropicBaseURL = targetBaseURL;
      lastAnthropicCredential = targetCredential;
      lastAnthropicAuthMode = targetAuthMode;
      return clients.anthropic;
    }
    if (
      !clients.anthropic ||
      lastAnthropicBaseURL !== targetBaseURL ||
      lastAnthropicCredential !== targetCredential ||
      lastAnthropicAuthMode !== targetAuthMode ||
      lastAnthropicSource !== source
    ) {
      let baseConfig: NonNullable<ConstructorParameters<typeof Anthropic>[0]>;
      if (!customModel) {
        baseConfig = {
          apiKey: PROXY_API_KEY_PLACEHOLDER,
          baseURL: targetBaseURL,
          defaultHeaders: PROXY_UNREAD_SDK_HEADERS,
        };
      } else if (!targetCredential) {
        baseConfig = {
          // Without a key the SDK resolves ~/.config/anthropic profiles and
          // workload-identity env vars. The null headers below keep the
          // placeholder off the wire.
          apiKey: PROXY_API_KEY_PLACEHOLDER,
          authToken: null,
          baseURL: customModel.baseUrl,
          defaultHeaders: {
            'X-Api-Key': null,
            Authorization: null,
          },
        };
      } else if (targetAuthMode === CustomModelAuthMode.Bearer) {
        baseConfig = {
          apiKey: null,
          authToken: targetCredential,
          baseURL: customModel.baseUrl,
        };
      } else {
        baseConfig = {
          apiKey: targetCredential,
          authToken: null,
          baseURL: customModel.baseUrl,
        };
      }
      // Set an explicit timeout so the Anthropic SDK skips its
      // calculateNonstreamingTimeout check that throws "Streaming is required
      // for operations that may take longer than 10 minutes" when
      // max_tokens exceeds ~21 333 on non-streaming requests.
      clients.anthropic = new ExplicitHeadersAnthropic({
        ...baseConfig,
        timeout: deps.settings.getLlmRequestTimeout(),
        // withSendMessageRetry is the single retry authority; the SDK default
        // (2) would stack multiplicatively on the app-level retry loop.
        maxRetries: 0,
        fetch: selectSdkFetch(
          ApiProvider.ANTHROPIC,
          customModel,
          deps.platform.managedFetch,
          source
        ),
      });
      lastAnthropicBaseURL = targetBaseURL;
      lastAnthropicCredential = targetCredential;
      lastAnthropicAuthMode = targetAuthMode;
      lastAnthropicSource = source;
    }
    return clients.anthropic;
  };

  /**
   * Re-creates when the ref is nulled or the base URL changes.
   * First call adopts a host-pre-injected `openai` client as-is —
   * otherwise headless callers' real SDK gets replaced with a
   * placeholder-keyed proxy client.
   */
  let lastOpenAIBaseURL: string | null = null;
  let lastOpenAIApiKey: string | null = null;
  let lastOpenAISource: ModelContext['modelSource'];
  let lastOpenAIUsesCredentialFetch = false;
  let standaloneResponsesWsScope: string | undefined;

  const acquireResponsesWsSession = async ({
    sessionId,
    modelId,
    apiProvider,
    customWs,
    signal,
  }: {
    sessionId: string;
    modelId: string;
    apiProvider: ResponsesWebSocketApiProvider;
    customWs: ReturnType<typeof getCustomOpenAIResponsesWsConfig>;
    signal: AbortSignal;
  }): Promise<OpenAIResponsesWsSession | null> => {
    signal.throwIfAborted();
    const clients = llmClientsRef.current;
    const getSession = deps.session.getResponsesWsSession?.bind(deps.session);
    const config: ResponsesWsSessionDeps & {
      apiProvider: ResponsesWebSocketApiProvider;
    } = {
      apiProvider,
      authorizeConnection: customWs
        ? undefined
        : deps.platform.authorizeManagedWebSocket,
      apiBaseUrl: deps.platform.apiBaseUrl(),
      createConnectionHeaders: (id: string) =>
        deps.platform.createProxyHeaders({
          sessionId,
          proxyApiProvider: apiProvider,
          modelId: id,
        }),
      ...customWs,
      getProcessEnvironment: deps.platform.getProcessEnvironment,
      getTrustedCertificates: deps.platform.getTrustedCertificates,
      getIdleTimeoutMs: () => deps.settings.getLlmRequestTimeout(),
    };
    const scope = JSON.stringify([
      sessionId,
      modelId,
      apiProvider,
      config.apiBaseUrl,
      config.directOpenAI?.credentialScope,
    ]);
    if (
      !getSession &&
      standaloneResponsesWsScope !== undefined &&
      standaloneResponsesWsScope !== scope
    ) {
      clients.openaiResponsesWs?.close();
      clients.openaiResponsesWs = null;
    }
    standaloneResponsesWsScope = scope;
    if (getSession || !clients.openaiResponsesWs) {
      const transport = getSession
        ? ((await waitForAbortableInFlight(
            startAbortableInFlight((acquisitionSignal) =>
              getSession({
                ...config,
                sessionId,
                modelId,
                signal: acquisitionSignal,
              })
            ),
            signal
          )) ?? null)
        : new OpenAIResponsesWsSession(config);
      signal.throwIfAborted();
      clients.openaiResponsesWs = transport;
    }
    return clients.openaiResponsesWs;
  };

  const ensureOpenAIClient = (
    customModel: HttpCustomModel | null,
    managedBaseUrl: string
  ): OpenAI => {
    const source = customModel
      ? deps.settings.getModelSource(customModel.id)
      : undefined;
    const { baseURL: targetBaseURL, credential: targetApiKey } =
      resolveSdkClientTarget(customModel, managedBaseUrl);
    const targetFetch = customModel
      ? getModelCredentialFetch(customModel)
      : undefined;

    const clients = llmClientsRef.current;

    if (
      !customModel &&
      !deps.platform.managedFetch &&
      clients.openai &&
      lastOpenAIBaseURL === null
    ) {
      lastOpenAIBaseURL = targetBaseURL;
      lastOpenAIApiKey = targetApiKey;
      return clients.openai;
    }

    if (
      !clients.openai ||
      lastOpenAIBaseURL !== targetBaseURL ||
      lastOpenAIApiKey !== targetApiKey ||
      lastOpenAISource !== source ||
      lastOpenAIUsesCredentialFetch !== Boolean(targetFetch)
    ) {
      // maxRetries: 0 keeps withSendMessageRetry as the single retry authority;
      // the SDK default (2) would stack multiplicatively on the app-level retry
      // loop and fan one logical send into many backend requests.
      clients.openai = new ExplicitHeadersOpenAI({
        // The OpenAI SDK constructor rejects a missing or empty key even for
        // auth-free endpoints. Its auth header is explicitly removed when no
        // key is configured, so the placeholder is never sent.
        apiKey: targetApiKey ?? PROXY_API_KEY_PLACEHOLDER,
        baseURL: targetBaseURL,
        defaultHeaders: customModel
          ? targetApiKey === null
            ? { Authorization: null }
            : undefined
          : PROXY_UNREAD_SDK_HEADERS,
        timeout: deps.settings.getLlmRequestTimeout(),
        maxRetries: 0,
        fetch:
          targetFetch ??
          selectSdkFetch(
            ApiProvider.OPENAI,
            customModel,
            deps.platform.managedFetch,
            source
          ),
      });
      lastOpenAIBaseURL = targetBaseURL;
      lastOpenAIApiKey = targetApiKey;
      lastOpenAISource = source;
      lastOpenAIUsesCredentialFetch = Boolean(targetFetch);
    }
    return clients.openai;
  };

  const ensureBedrockClient = createEnsureBedrockClient({
    resolveConfig: resolveBedrockClientConfig,
    getCachedClient: () => llmClientsRef.current.bedrock,
    setCachedClient: (client) => {
      llmClientsRef.current.bedrock = client;
    },
    constructClient: (config) =>
      constructBedrockClient(
        config,
        deps.platform.customFetch,
        deps.settings.getLlmRequestTimeout()
      ),
    getEnvironment: deps.platform.getProcessEnvironment,
    getWorkingDirectory: deps.platform.getWorkingDirectory,
    resolveScopedAwsCredentials: deps.platform.resolveScopedAwsCredentials,
    allowAmbientAwsCredentialProviders:
      deps.platform.allowAmbientAwsCredentialProviders,
    fetchImpl: deps.platform.customFetch,
  });

  const ensureConverseClient = createEnsureBedrockClient({
    resolveConfig: resolveConverseClientConfig,
    getCachedClient: () => llmClientsRef.current.bedrockConverse,
    setCachedClient: (client) => {
      llmClientsRef.current.bedrockConverse = client;
    },
    constructClient: (config) =>
      constructConverseClient(
        config,
        deps.settings.getLlmRequestTimeout(),
        deps.platform.customFetch,
        deps.platform.userAgent()
      ),
    getEnvironment: deps.platform.getProcessEnvironment,
    getWorkingDirectory: deps.platform.getWorkingDirectory,
    resolveScopedAwsCredentials: deps.platform.resolveScopedAwsCredentials,
    allowAmbientAwsCredentialProviders:
      deps.platform.allowAmbientAwsCredentialProviders,
    fetchImpl: deps.platform.customFetch,
  });

  const ensureBedrockOpenAIClient = createEnsureBedrockClient({
    resolveConfig: resolveBedrockOpenAIClientConfig,
    getCachedClient: () => llmClientsRef.current.bedrockOpenAI,
    setCachedClient: (client) => {
      llmClientsRef.current.bedrockOpenAI = client;
    },
    constructClient: (config) =>
      constructBedrockOpenAIClient({
        config,
        fetchImpl: deps.platform.customFetch,
        timeoutMs: deps.settings.getLlmRequestTimeout(),
        userAgent: deps.platform.userAgent(),
      }),
    getEnvironment: deps.platform.getProcessEnvironment,
    getWorkingDirectory: deps.platform.getWorkingDirectory,
    resolveScopedAwsCredentials: deps.platform.resolveScopedAwsCredentials,
    allowAmbientAwsCredentialProviders:
      deps.platform.allowAmbientAwsCredentialProviders,
    fetchImpl: deps.platform.customFetch,
  });

  const abortStreaming = () => {
    activeModelInit?.entry.controller.abort();
    activeModelInit = undefined;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    } else {
      // No active controller yet — the LLM request hasn't started.
      // Set a flag so the next provider call aborts immediately.
      pendingAbort = true;
    }
  };

  const applyPendingAbort = (controller: AbortController): void => {
    if (pendingAbort) {
      pendingAbort = false;
      controller.abort();
    }
  };

  function setupAbortAndNotify(callbacks: StreamingCallbacks): AbortController {
    const controller = new AbortController();
    abortControllerRef.current = controller;
    applyPendingAbort(controller);
    callbacks.onRequestStream();
    return controller;
  }

  function prepareMessagesWithCaching<
    TOptions extends PrepareMessagesWithCachingOptions | undefined = undefined,
  >(conversationHistory: FactoryDroidMessage[], options?: TOptions) {
    // Resolve the current model provider for filtering cross-provider thinking blocks.
    // Each provider uses incompatible signature formats, so we drop thinking blocks
    // whose signatureProvider doesn't match the current provider.
    //
    // IMPORTANT: The streaming chunk processor stamps `signatureProvider` on
    // new thinking blocks using the interop-remapped provider returned by
    // `resolveChatCompletionsInteropProvider` (see `sendOpenAIChatMessage`).
    // For example, a BYOK custom model named `gemini-*` with
    // `provider: GENERIC_CHAT_COMPLETION_API` is remapped to `GOOGLE` before
    // chunks are processed, so persisted thinking blocks carry
    // `signatureProvider: "google"`. If this downgrade check used the raw
    // TUI config provider (`GENERIC_CHAT_COMPLETION_API`), those blocks
    // would wrongly be flagged as cross-provider on every subsequent turn
    // and rewritten into literal `<thinking>\n...\n</thinking>` text,
    // reproducing the FAC-19104 compounding pattern for BYOK Gemini. Compare
    // against the same interop-remapped provider the stamp was built from.
    const activeModel = options?.modelId ?? resolveActiveModel(deps.session);
    const rawProvider =
      deps.platform.getTuiModelConfig(activeModel).modelProvider;
    const customModels =
      deps.settings.getModelCredentials?.() ?? deps.settings.getCustomModels();
    const customModel = findCustomModel(activeModel, customModels) ?? null;
    const modelForInterop = customModel ? customModel.model : activeModel;
    const currentProvider = resolveChatCompletionsInteropProvider(
      modelForInterop,
      rawProvider,
      customModel
    );

    // For Factory models using Anthropic wire format (e.g., MiniMax via Fireworks),
    // accept ANTHROPIC-signed thinking blocks even though currentProvider is FACTORY.
    // Uses `rawProvider` because Fireworks-Anthropic-compat is defined on stock
    // FACTORY models (via registry lookup) and is not affected by the interop
    // remap above (remap only fires for GENERIC_CHAT_COMPLETION_API → GOOGLE).
    const acceptsAnthropicSignatures = isFireworksAnthropicCompatModel(
      activeModel,
      rawProvider
    );
    const acceptsUnsignedThinkingSignatures =
      currentProvider === ModelProvider.BEDROCK_CONVERSE &&
      !isConverseThinkingSignatureEnforcedModel(
        customModel?.baseModelId ?? modelForInterop
      );

    // Which proxy route the next request will target. Resolved with the same
    // inputs the send paths use, so it matches the route that will actually
    // receive this history. BYOK custom models bypass proxy routing entirely.
    const currentApiProvider = customModel
      ? undefined
      : deps.platform.getNextProvider({
          model: activeModel,
          sessionId: options?.sessionId,
          lockedProvider: deps.session.getLockedApiProvider(),
          rotateIfValid: false,
        });

    return prepareMessagesWithCachingCore(
      conversationHistory,
      {
        currentProvider,
        currentApiProvider,
        acceptsAnthropicSignatures,
        acceptsUnsignedThinkingSignatures,
        supportsImages: modelAcceptsImages(activeModel, customModel),
        ...resolveReasoningReplayContext(activeModel, customModel),
      },
      options
    );
  }

  const resolveModelContext = (overrides?: {
    allowCustomModelFallback?: boolean;
    modelId?: string;
    isSpecMode?: boolean;
    reasoningEffort?: ReasoningEffort;
    apiProvider?: ApiProvider;
    minimizeReasoning?: boolean;
    forSend?: boolean;
  }): ModelContext => {
    const isSpecMode = overrides?.isSpecMode ?? deps.session.isSpecMode();
    const resolveSessionModelId = (): string =>
      resolveActiveModel(
        withOverrides(deps.session, { isSpecMode: () => isSpecMode })
      );
    const requestedModelId = overrides?.modelId ?? resolveSessionModelId();
    const customModels =
      deps.settings.getModelCredentials?.() ?? deps.settings.getCustomModels();
    const policy = deps.settings.getModelPolicy();
    // The single check that keeps BYOK-only content off Factory-managed
    // inference: the destination is resolved here, before any request. It runs
    // for send attempts only, so a refusal reaches the chat outcome recorder
    // and prompt preparation does not log a second warning for the turn. While
    // the rollout flag is off the decision is only logged, once per call kind
    // and model, and the request proceeds unchanged.
    const access = validateInferenceModelAccess({
      requestedModelId,
      customModels,
      policy,
      environment: deps.platform.getProcessEnvironment(),
      forSend: overrides?.forSend === true,
      isEnforced: () =>
        getFlag(FactoryFeatureFlags.ByokOnlyInferenceEnforcement),
      operation: () =>
        getByokOnlyCallKind(
          requestedModelId,
          deps.platform.messageCallType,
          resolveSessionModelId
        ),
    });
    if (!access.allowed) {
      const metadata = { modelId: loggableModelRef(requestedModelId) };
      const notices: Record<string, () => string> = {
        [MODEL_INFERENCE_POLICY_BLOCKED_MESSAGE]: () =>
          deps.platform.translate(
            'common:appMessages.byokOnlyNoCompatibleModel'
          ),
        [MODEL_CONFIGURATION_UNAVAILABLE_MESSAGE]: () =>
          resolveUnavailableCustomModelFallback(requestedModelId, {
            translate: deps.platform.translate,
            candidateModelIds: [],
          }).message,
      };
      throw LLMError.withLocalDiagnosticMessage(
        new MetaError(access.reason, metadata),
        notices[access.reason]?.() ?? access.reason
      );
    }
    const selectedModelId = requestedModelId;
    const reasoningEffort =
      overrides?.reasoningEffort ??
      (isSpecMode && deps.session.hasSpecModeModel()
        ? deps.session.getSpecModeReasoningEffort()
        : deps.session.getReasoningEffort());

    let activeModelId = selectedModelId;
    let customModel = findCustomModel(activeModelId, customModels) ?? null;
    let modelFallback: ModelContext['modelFallback'];
    const deprecatedModelResolution = customModel
      ? null
      : resolveHardDeprecatedModelFallback(activeModelId, {
          translate: deps.platform.translate,
          ...(deps.platform.getAvailableModelIds
            ? { getCandidateModelIds: deps.platform.getAvailableModelIds }
            : {}),
        });
    if (deprecatedModelResolution) {
      if (!deprecatedModelResolution.fallbackModelId) {
        throw new MetaError(deprecatedModelResolution.message, {
          modelId: deprecatedModelResolution.previousModelId,
        });
      }

      modelFallback = deprecatedModelResolution;
      activeModelId = deprecatedModelResolution.fallbackModelId;
      customModel = findCustomModel(activeModelId, customModels) ?? null;
    }

    // Send time is the only point where the settings scope is guaranteed to
    // match the cwd the process actually runs in, so a dangling custom id is
    // repaired here rather than at session load or cwd change.
    if (!customModel && isCustomModelID(activeModelId)) {
      const customModelResolution = resolveUnavailableCustomModelFallback(
        activeModelId,
        {
          translate: deps.platform.translate,
          candidateModelIds:
            overrides?.allowCustomModelFallback === false
              ? []
              : (deps.platform.getAvailableModelIds?.() ?? []),
        }
      );
      if (!customModelResolution.fallbackModelId) {
        throw LLMError.withLocalDiagnosticMessage(
          new MetaError('Custom model configuration is unavailable', {
            modelId: loggableModelRef(activeModelId),
          }),
          customModelResolution.message
        );
      }
      modelFallback = customModelResolution;
      activeModelId = customModelResolution.fallbackModelId;
    }

    // Determine the actual model string to send to API
    const model = customModel ? customModel.model : activeModelId;
    const modelSource = deps.settings.getModelSource(activeModelId);

    // Custom endpoints declare their own provider; built-ins use catalog routing.
    const provider =
      customModel?.provider ??
      deps.platform.getTuiModelConfig(activeModelId).modelProvider;

    // Shield classifiers live outside the chat registry, which supplies the
    // wire format and effort for every other built-in model.
    const shieldModel =
      !customModel && isShieldModelId(activeModelId)
        ? getShieldModel(activeModelId)
        : undefined;

    // Get registry config — for custom models, try fuzzy match to find similar built-in
    let config: ReturnType<typeof getLLMConfig> | undefined;
    const registryModelId = customModel
      ? resolveCredentialModelRegistryId(customModel)
      : (activeModelId as ModelID);
    if (registryModelId && !shieldModel && !isImageModelId(registryModelId)) {
      try {
        config = getLLMConfig({ modelId: registryModelId });
      } catch (error) {
        // No matching model in registry — expected for unknown BYOK
        // custom models, but surface as a warn so genuine resolver
        // failures stay observable.
        logWarn('[LLM] No registry config for model, skipping', {
          modelId: registryModelId,
          cause: error,
        });
      }
    }

    const resolvedReasoningEffort =
      modelFallback &&
      config &&
      !config.reasoningEffort.supported.includes(reasoningEffort)
        ? config.reasoningEffort.default
        : reasoningEffort;

    // This is the single place where an explicit effort override beats
    // `minimizeReasoning`.
    const flooredReasoningEffort = resolveEffortFloor({
      minimizeReasoning: overrides?.minimizeReasoning,
      hasExplicitEffort: overrides?.reasoningEffort !== undefined,
      supportedEfforts: shieldModel
        ? [shieldModel.reasoningEffort]
        : config?.reasoningEffort.supported,
      fallbackEffort: resolvedReasoningEffort,
    });
    // No request leaves with a level the organization disabled for a Factory
    // model, whatever its caller resolved. Off is never disabled.
    const disabledReasoningEfforts =
      !customModel && !shieldModel && config
        ? getEffectiveDisabledReasoningEfforts(policy, activeModelId)
        : [];
    // Routes whose wire depends on the provider check again per attempt.
    const allowedReasoningEffort = config
      ? resolveSendableReasoningEffort({
          modelId: activeModelId,
          support: config.reasoningEffort,
          effort: flooredReasoningEffort,
          disabled: disabledReasoningEfforts,
          apiProvider: undefined,
        })
      : flooredReasoningEffort;

    return {
      activeModelId,
      model,
      provider,
      apiModelProvider: shieldModel
        ? shieldModel.apiModelProvider
        : config?.apiModelProvider,
      config,
      registryModelId,
      customModel,
      capabilities: resolveModelCapabilities({ config, customModel }),
      modelSource,
      isSpecMode,
      reasoningEffort: allowedReasoningEffort,
      disabledReasoningEfforts,
      modelFallback,
    };
  };

  // -------------------------------------------------------------------------
  // Provider implementations
  // -------------------------------------------------------------------------

  const commitTokenUsage = (
    usage: SendApiProviderMessageResult['usage'],
    modelId: string,
    viaFactoryProxy: boolean
  ): void => {
    deps.session.commitTurnTokenUsage(
      {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheCreationTokens: usage.cacheCreationInputTokens,
        cacheCreationOneHourTokens: usage.cacheCreationOneHourInputTokens,
        cacheReadTokens: usage.cacheReadInputTokens,
        thinkingTokens: usage.thinkingTokens,
        ...(usage.factoryCredits !== undefined && {
          factoryCredits: usage.factoryCredits,
        }),
      },
      modelId,
      { viaFactoryProxy }
    );
  };

  /**
   * Commits one attempt's usage the way it is billed. The managed proxy bills
   * a completed attempt always, and a retried, cut, resampled or aborted one
   * once its stream reported prompt tokens or proxy credits, unless the
   * provider ended it with an SSE error event. The proxy zeroes the counts it
   * withholds and sends credits only with the terminal usage, so a withheld
   * attempt cut before then is not committed. Host-limit cuts are skipped by
   * the caller, matching the proxy's `StreamDeadlineGuard.shouldBook` (a host
   * also kills an older proxy before it records usage); a watchdog cut
   * surfaces as a network error and is billed. A custom model's own endpoint
   * keeps the only record of what it billed, so every count it reported is
   * committed, priced as the model the attempt sent, and reported for BYOK
   * billing under that model: once per attempt, however the attempt ended.
   */
  const commitAttemptUsage = (
    attempt: AttemptUsage,
    result: SendApiProviderMessageResult | undefined,
    managedModelId: string,
    viaFactoryProxy: boolean
  ): void => {
    const reported = result?.usage ?? attempt.state?.usage;
    if (!reported) return;
    const completed = result !== undefined && !result.wasAborted;
    const report = attempt.customModelReport;
    if (!report) {
      const promptTokens =
        reported.inputTokens +
        reported.cacheReadInputTokens +
        reported.cacheCreationInputTokens;
      // A non-finite sum is not positive, so it stays out of the totals.
      if (
        completed ||
        (!attempt.endedWithProviderErrorEvent &&
          (promptTokens > 0 || (reported.factoryCredits ?? 0) > 0))
      ) {
        commitTokenUsage(reported, managedModelId, viaFactoryProxy);
      }
      return;
    }
    const sanitized = sanitizeCustomModelUsage(report, reported);
    // Until the endpoint reports its thinking count, the count is an estimate
    // made here from the thinking streamed, which the endpoint did not bill a
    // cut attempt for. A completed attempt keeps it, as the only count there
    // is of an endpoint that reports none.
    const usage =
      completed || attempt.state?.thinkingTokensReported
        ? sanitized
        : { ...sanitized, thinkingTokens: 0 };
    const reportedTokens =
      usage.inputTokens +
      usage.outputTokens +
      usage.cacheReadInputTokens +
      usage.cacheCreationInputTokens +
      usage.thinkingTokens;
    if (!completed && reportedTokens === 0) return;
    commitTokenUsage(usage, report.model, viaFactoryProxy);
    recordCustomModelUsage(report, usage);
  };

  async function withSendMessageRetry(
    attemptStream: (
      beginRequest: () => DroidTraceContextCarrier | undefined,
      attemptCallbacks: StreamingCallbacks,
      attemptUsage: AttemptUsage
    ) => Promise<SendApiProviderMessageResult>,
    streamCallbacks: StreamingCallbacks,
    abortSignal: AbortSignal,
    retryHandlers: ReturnType<typeof createLlmRetryHandlers>,
    retryOverrides: {
      isRetryableError?: (error: unknown) => boolean;
      usesFailoverRetryPolicy: () => boolean;
      /**
       * The request goes to a Factory LLM proxy rather than a custom model's
       * own endpoint. Only then can a 5xx missing the proxy's forwarded-error
       * marker be attributed to a network hop instead of the provider.
       */
      viaFactoryProxy?: boolean;
      onRequestAttempt?: () => DroidTraceContextCarrier | undefined;
      onRequestAttemptComplete?: (error?: unknown) => void;
      retries?: number;
      /**
       * Model whose pricing applies to the usage of every attempt the managed
       * proxy bills.
       */
      usageModelId: string;
      /** Whether the attempts' usage is billed by a Factory LLM proxy. */
      usageViaFactoryProxy: boolean;
    }
  ): Promise<SendApiProviderMessageResult> {
    const {
      usageModelId,
      usageViaFactoryProxy,
      usesFailoverRetryPolicy,
      viaFactoryProxy,
      onRequestAttempt,
      onRequestAttemptComplete,
      ...retryOptionOverrides
    } = retryOverrides;
    const { getApiProvider, recordProviderAttempt, ...retryCallbacks } =
      retryHandlers;
    // A proxy that predates the forwarded-error marker sends provider errors
    // without it, so only the first unmarked 5xx of a request is trusted as a
    // network blip; a repeat gets capacity handling and can still fail over.
    let canRetryIntermediaryOnLock = viaFactoryProxy === true;
    const trackedAttempt = async () => {
      let attemptError: unknown;
      let requestStarted = false;
      let attemptResult: SendApiProviderMessageResult | undefined;
      const attemptUsage: AttemptUsage = { endedWithProviderErrorEvent: false };
      try {
        attemptResult = await attemptStream(
          () => {
            requestStarted = true;
            const traceHeaders = onRequestAttempt?.();
            recordProviderAttempt(getApiProvider());
            return traceHeaders;
          },
          guardCallbacksAgainstOutputDegeneration(streamCallbacks),
          attemptUsage
        );
        return attemptResult;
      } catch (error) {
        // No provider saw a request an intermediary answered, so retrying it
        // as a network failure keeps the provider lock and its warm prompt
        // cache instead of rotating as if the provider were out of capacity.
        const fromIntermediary =
          canRetryIntermediaryOnLock && isNetworkIntermediaryError(error);
        if (fromIntermediary) canRetryIntermediaryOnLock = false;
        attemptError = fromIntermediary
          ? new LLMNetworkError({ cause: error })
          : error;
        throw attemptError;
      } finally {
        if (!(attemptError instanceof LLMHostDurationLimitError)) {
          commitAttemptUsage(
            attemptUsage,
            attemptResult,
            usageModelId,
            usageViaFactoryProxy
          );
        }
        if (requestStarted) {
          onRequestAttemptComplete?.(attemptError);
        }
      }
    };
    let didRotateProvider = false;
    try {
      const retryConfig = {
        ...deps.platform.getRetryConfig({
          strategy: retryStrategy,
          hasProviderRotation: usesFailoverRetryPolicy(),
        }),
        ...retryOptionOverrides,
      };
      return await retry(trackedAttempt, {
        ...retryConfig,
        // A leased-credential provider's refusal is not fixed by resending;
        // the leased-credential path surfaces it.
        isRetryableError: (error: unknown) =>
          !isLeasedCredentialRefusal(error) &&
          retryConfig.isRetryableError(error),
        signal: abortSignal,
        ...retryCallbacks,
        onBeforeRetry: (error) => {
          const previousProvider = getApiProvider();
          retryCallbacks.onBeforeRetry?.(error);
          didRotateProvider = getApiProvider() !== previousProvider;
        },
        getDelay: (error, attempt, baseDelay) =>
          retryConfig.getDelay(error, attempt, baseDelay, {
            ignorePreviousProviderHeaders: didRotateProvider,
          }),
      })();
    } catch (error) {
      if (isAbortError(error)) return ABORTED_RESULT;
      throw error;
    }
  }

  /**
   * Native AWS Bedrock Converse BYOK send path. Parallel to
   * {@link sendAnthropicMessage} but speaks the independent Converse
   * schema: no `convertDroidMessagesToAnthropic`, no
   * `configureAnthropicRequest`, no proxy headers, no provider rotation.
   * Reuses the shared TTFT / abort / empty-turn / usage plumbing.
   */
  const sendBedrockConverseMessage = async (
    {
      conversationHistory,
      systemMessage,
      callbacks,
      sessionId,
      assistantMessageId,
      routerId,
      recordProviderAttempt,
      recordUpstreamRequestId,
      recordRequestDiagnostics,
      maxTokensOverride,
      expectsText,
      expectsProgress,
      model,
      provider,
      config,
      customModel,
      capabilities,
      modelSource,
      reasoningEffort,
      isSpecMode,
    }: ProviderMessageParams,
    turnTools: ResolvedTurnTools
  ): Promise<SendApiProviderMessageResult> => {
    if (
      !customModel ||
      !isConverseBedrockCustomModel(customModel) ||
      !customModel.bedrock
    ) {
      throw new MetaError(
        'sendBedrockConverseMessage requires a bedrock-converse custom model',
        { modelId: model }
      );
    }
    const bedrock = customModel.bedrock;

    const localAbortController = setupAbortAndNotify(callbacks);

    const streamStartTime = Date.now();
    let firstTokenMs: number | undefined;
    const recordTimeToFirstToken = createTimeToFirstTokenRecorder({
      model,
      provider,
      isSpecMode,
      messageCallType: deps.platform.messageCallType,
      modelSource,
      streamStartTime,
      onRecord: (ttftMs) => {
        firstTokenMs = ttftMs;
      },
      getApiProvider: () => ApiProvider.BEDROCK_CONVERSE,
      getBaseUrl: () => getCustomModelTelemetryEndpoint(customModel),
    });

    const { tools: resolvedTools } = turnTools;
    const tools = convertAnthropicToConverseTools(
      sanitizeAnthropicTools(resolvedTools)
    );

    if (callbacks.onMessageStart) {
      callbacks.onMessageStart();
    }

    let cachedResolvedModelId: string | undefined;
    let cachedConverseInput:
      | ReturnType<typeof buildConverseRequest>
      | undefined;
    const emptyResponseRetryState = createEmptyResponseRetryState();
    let upstreamRequestId: string | undefined;

    const attemptStream = async (
      beginRequest: () => DroidTraceContextCarrier | undefined,
      attemptCallbacks: StreamingCallbacks,
      attemptUsage: AttemptUsage
    ): Promise<SendApiProviderMessageResult> => {
      const usageEventID = randomUUID();
      upstreamRequestId = undefined;
      const state = createInitialStreamingState(provider);
      attemptUsage.state = state;

      const { client, resolvedModelId } = await ensureConverseClient({
        modelSource,
        modelId: customModel.model,
        bedrock,
        signal: localAbortController.signal,
      });

      if (!cachedConverseInput || cachedResolvedModelId !== resolvedModelId) {
        cachedResolvedModelId = resolvedModelId;
        const requestHistory = prepareClaudeRequestHistory(
          conversationHistory,
          customModel.baseModelId ?? resolvedModelId,
          config
        );
        cachedConverseInput = buildConverseRequest({
          modelId: resolvedModelId,
          messages: requestHistory,
          systemMessage,
          tools,
          customModel,
          outputTokenCeiling: capabilities.maxOutputTokens(reasoningEffort),
          reasoningEffort,
          maxTokensOverride,
        });
      }
      if (cachedConverseInput.inferenceConfig) {
        cachedConverseInput.inferenceConfig.maxTokens =
          applyEmptyResponseBudgetEscalation({
            retryState: emptyResponseRetryState,
            currentMaxTokens: cachedConverseInput.inferenceConfig.maxTokens,
            ceiling: boundOutputCeilingByCustomWindow(
              capabilities.maxOutputTokens(reasoningEffort),
              customModel
            ),
          }) ?? cachedConverseInput.inferenceConfig.maxTokens;
      }
      attemptUsage.customModelReport = {
        customModel,
        model,
        sessionId,
        assistantMessageId,
        routerId,
        usageEventID,
        reasoningEffort,
        sentFields: cachedConverseInput.additionalModelRequestFields,
        effortFields: ['reasoning_effort', 'output_config'],
      };

      beginRequest();
      recordRequestDiagnostics(() => ({
        transport: 'http',
        ...getRequestMediaDiagnostics(
          cachedConverseInput,
          ProviderRoute.BedrockConverse
        ),
      }));
      const response = await recordPromptCacheRequestAfterSend(
        client.send(new ConverseStreamCommand(cachedConverseInput), {
          abortSignal: localAbortController.signal,
        }),
        {
          sessionId,
          assistantMessageId,
          providerPath: 'bedrock_converse',
          modelId: resolvedModelId,
          apiProvider: ApiProvider.BEDROCK_CONVERSE,
          request: cachedConverseInput,
        }
      );
      upstreamRequestId = response.$metadata.requestId;

      try {
        if (response.stream) {
          for await (const event of response.stream) {
            if (localAbortController.signal.aborted) break;
            if (event.contentBlockStart || event.contentBlockDelta) {
              recordTimeToFirstToken();
            }
            processConverseChunk(event, state, attemptCallbacks, {
              ...cliChunkProcessingOptions,
              assistantMessageId,
            });
          }
        }
      } catch (streamError) {
        if (isAbortError(streamError) || localAbortController.signal.aborted) {
          throw streamError;
        }
        throw mapConverseReaderError(streamError);
      }

      if (localAbortController.signal.aborted) {
        throw new DOMException('The operation was aborted', 'AbortError');
      }

      logProviderResponseDiagnostics({
        state,
        model,
        providerName: provider,
        wasAborted: localAbortController.signal.aborted,
      });

      assertNonEmptyLLMResponse({
        state,
        wasAborted: localAbortController.signal.aborted,
        expectsText,
        expectsProgress,
        retryStrategy,
        customModel,
        modelId: model,
        providerName: provider,
        retryState: emptyResponseRetryState,
      });

      return buildProviderResultFromState({
        state,
        wasAborted: localAbortController.signal.aborted,
        usedApiProvider: ApiProvider.BEDROCK_CONVERSE,
        ttftMs: firstTokenMs,
        upstreamRequestId,
      });
    };

    return withSendMessageRetry(
      attemptStream,
      callbacks,
      localAbortController.signal,
      createLlmRetryHandlers({
        model,
        customModel,
        getApiProvider: () => ApiProvider.BEDROCK_CONVERSE,
        recordProviderAttempt,
        wireProvider: 'anthropic',
        sessionId,
        assistantMessageId,
        getUpstreamRequestId: () => upstreamRequestId,
        recordUpstreamRequestId,
      }),
      {
        onRequestAttempt: callbacks.beginProviderRequestAttempt,
        onRequestAttemptComplete: callbacks.onProviderRequestAttemptComplete,
        usageModelId: model,
        usageViaFactoryProxy: !customModel,
        // Converse sends always target the user's own Bedrock endpoint, so
        // there is no provider to rotate to on capacity errors.
        usesFailoverRetryPolicy: () => false,
      }
    );
  };

  const sendAnthropicMessage = async (
    {
      conversationHistory,
      systemMessage,
      callbacks,
      sessionId,
      assistantMessageId,
      routerId,
      recordProviderAttempt,
      recordUpstreamRequestId,
      recordRequestDiagnostics,
      maxTokensOverride,
      expectsText,
      expectsProgress,
      model,
      provider,
      config,
      customModel,
      capabilities,
      modelSource,
      reasoningEffort: requestedReasoningEffort,
      isSpecMode,
      persistProviderLock,
      forcedToolName,
      fallbackCreditToken,
    }: ProviderMessageParams,
    turnTools: ResolvedTurnTools
  ): Promise<SendApiProviderMessageResult> => {
    // Anthropic rejects a forced tool_choice combined with extended thinking,
    // so a forced tool always runs the turn with reasoning off.
    const reasoningEffort =
      forcedToolName !== undefined
        ? ReasoningEffort.Off
        : requestedReasoningEffort;
    const bedrockEnabled = isBedrockCustomModel(customModel);
    const httpCustomModel = getRequiredHttpCustomModel(customModel);
    if (!bedrockEnabled) {
      ensureAnthropicClient(httpCustomModel);
    }

    const localAbortController = setupAbortAndNotify(callbacks);
    const streamStartTime = Date.now();
    let firstTokenMs: number | undefined;
    const recordTimeToFirstToken = createTimeToFirstTokenRecorder({
      model,
      provider,
      isSpecMode,
      messageCallType: deps.platform.messageCallType,
      modelSource,
      streamStartTime,
      onRecord: (ttftMs) => {
        firstTokenMs = ttftMs;
      },
      getApiProvider: () => currentAnthropicProvider,
      getBaseUrl: () => getCustomModelTelemetryEndpoint(customModel),
    });

    const { tools: resolvedTools, midConversationToolChanges } = turnTools;
    const tools = sanitizeAnthropicTools(resolvedTools);
    const requestHistory = prepareClaudeRequestHistory(
      limitHostedHttpMedia(conversationHistory, customModel),
      customModel?.baseModelId ?? model,
      config
    );
    const anthropicMessages =
      deps.platform.convertDroidMessagesToAnthropic(requestHistory);
    // Daemon addition (deviation row 221): a custom model whose leased
    // credential serves Anthropic's own API (the Claude plan) gets the
    // managed-model plans below, judged against that API.
    const nativeApiProvider = customModel
      ? getLeasedCredentialProvider(customModel)?.nativeApiProvider
      : undefined;
    const usesNativePlans = !customModel || nativeApiProvider !== undefined;
    // Mid-conversation tool changes: when the host supplies a deferred-tool
    // catalog and the model supports the beta, start with a placeholder, then
    // replace it with loaded schemas while replacing ToolSearch load text with
    // schema references. Actual usage is decided per attempt because
    // retries can rotate to a provider without the beta.
    const midConversationPlan =
      usesNativePlans &&
      forcedToolName === undefined &&
      midConversationToolChanges &&
      config?.supportsMidConversationToolChanges
        ? buildMidConversationToolChangesPlan({
            catalogTools: midConversationToolChanges.tools,
            deferredToolNames: midConversationToolChanges.deferredToolNames,
            loadedToolNames: midConversationToolChanges.loadedToolNames,
            messages: anthropicMessages,
          })
        : undefined;
    // Harness-authored reminder rows as mid-conversation system messages, for
    // each message list an attempt can send. Used per attempt because retries
    // can rotate to a provider or model without the role.
    const systemReminderPlacements = new Map<
      Anthropic.MessageParam[],
      Anthropic.MessageParam[]
    >();
    const withSystemReminders = (
      messages: Anthropic.MessageParam[]
    ): Anthropic.MessageParam[] => {
      let placed = systemReminderPlacements.get(messages);
      if (placed === undefined) {
        placed = placeHarnessRemindersAsSystemMessages(
          requestHistory,
          messages
        );
        systemReminderPlacements.set(messages, placed);
      }
      return placed;
    };
    // Prepare immutable turn inputs. Each retry builds a fresh request from
    // these values so provider-specific fields cannot leak across rotations.
    const maxOutputTokens = capabilities.maxOutputTokens(reasoningEffort);
    const defaultMaxTokens =
      capabilities.defaultMaxOutputTokens(reasoningEffort) ??
      CLAUDE_MAX_OUTPUT_TOKENS;
    const preparedModelParams: Anthropic.MessageCreateParams = {
      model,
      max_tokens: maxTokensOverride ?? defaultMaxTokens,
      messages: anthropicMessages,
      tools,
      system: systemMessage,
      ...(forcedToolName !== undefined
        ? { tool_choice: { type: 'tool' as const, name: forcedToolName } }
        : {}),
      ...(customModel?.extraArgs ?? {}),
    };
    preparedModelParams.max_tokens = Math.min(
      typeof preparedModelParams.max_tokens === 'number'
        ? preparedModelParams.max_tokens
        : defaultMaxTokens,
      maxOutputTokens ?? Number.POSITIVE_INFINITY
    );
    // Custom-model `extraArgs` can replace `tools`, so recovery eligibility
    // follows the tools actually sent rather than the turn's registered tools.
    const anthropicChunkProcessingOptions: ChunkProcessingOptions = {
      ...cliChunkProcessingOptions,
      allowedNativeToolCallNames: new Set(
        (preparedModelParams.tools ?? []).flatMap((tool) =>
          'name' in tool ? [tool.name] : []
        )
      ),
      assistantMessageId,
      viaFactoryProxy: !customModel,
    };

    const lockedApiProvider = customModel
      ? null
      : (deps.session.getLockedApiProvider() ?? null);
    const hasProviderRotation = () =>
      deps.platform.canRotateProvider({
        model,
        currentProvider: currentAnthropicProvider,
        sessionId,
        customModel,
      });

    // Custom models bypass the Factory proxy. Do not resolve a proxy
    // ApiProvider for them, because unknown custom model names can fall back
    // to the registry default and inherit stale locks (FAC-18429).
    // Bedrock-routed custom models pin to ApiProvider.BEDROCK_ANTHROPIC so
    // the metric pipeline can distinguish Bedrock turns from generic BYOK.
    // Azure AI Foundry models pin to AZURE_ANTHROPIC for the same reason and
    // for Foundry's preserved-thinking handling.
    currentAnthropicProvider = bedrockEnabled
      ? ApiProvider.BEDROCK_ANTHROPIC
      : customModel?.azure
        ? ApiProvider.AZURE_ANTHROPIC
        : customModel
          ? undefined
          : deps.platform.getNextProvider({
              model,
              sessionId,
              currentProvider: currentAnthropicProvider,
              lockedProvider: lockedApiProvider,
              rotateIfValid: false, // validate/resolve only — onBeforeRetry rotates after retry admission
            });

    // Notify streaming state manager (only once across retries)
    if (callbacks.onMessageStart) {
      callbacks.onMessageStart();
    }

    const emptyResponseRetryState = createEmptyResponseRetryState();
    const streamTruncationRetryState = createStreamTruncationRetryState();
    const thinkingDisplayFallback = createThinkingDisplayFallback({
      // BYOK endpoints are gateways; like Claude Code, never ask them for updates.
      sessionThinkingDisplay: customModel
        ? undefined
        : deps.session.getThinkingDisplay?.(),
      model,
      sessionId,
    });
    const thinkingBlockBindingFallback = createThinkingBlockBindingFallback({
      customModel,
      model,
      bedrockEnabled,
      sessionId,
    });
    let retryMaxTokens = preparedModelParams.max_tokens;
    let streamAttemptCount = 0;
    let lastStreamDiagnostics:
      | SendApiProviderMessageResult['streamDiagnostics']
      | undefined;

    // Single-attempt streaming helper
    const attemptStream = async (
      beginRequest: () => DroidTraceContextCarrier | undefined,
      attemptCallbacks: StreamingCallbacks,
      attemptUsage: AttemptUsage
    ): Promise<SendApiProviderMessageResult> => {
      const usageEventID = randomUUID();
      const attemptStartedAt = Date.now();
      streamAttemptCount += 1;
      retryMaxTokens =
        applyEmptyResponseBudgetEscalation({
          retryState: emptyResponseRetryState,
          currentMaxTokens: retryMaxTokens,
          ceiling: boundOutputCeilingByCustomWindow(
            maxOutputTokens,
            customModel
          ),
        }) ?? retryMaxTokens;
      // Whether this attempt's provider accepts mid-conversation tool
      // changes. Recomputed per attempt because retries can rotate
      // `currentAnthropicProvider` to a provider without the beta, in which
      // case the attempt falls back to the legacy exposed tool subset (a
      // rotation already lands on that provider's separate cache).
      const planApiProvider = currentAnthropicProvider ?? nativeApiProvider;
      const midConversationToolChangesActive =
        midConversationPlan !== undefined &&
        supportsMidConversationToolChanges(planApiProvider, config);
      const attemptTools = midConversationToolChangesActive
        ? midConversationPlan.tools
        : tools;
      const toolChangeMessages = midConversationToolChangesActive
        ? midConversationPlan.messages
        : anthropicMessages;
      const attemptMessages = supportsMidConversationSystemMessages(
        currentAnthropicProvider,
        config,
        { isCustomModel: !!customModel }
      )
        ? withSystemReminders(toolChangeMessages)
        : toolChangeMessages;
      // Recompute per attempt because retries can rotate providers.
      // Custom models retain ownership of their streaming opt-ins.
      const eagerInputStreamingEligible =
        usesNativePlans && attemptTools.length > 0;
      const eagerInputStreamingToolFieldEnabled =
        eagerInputStreamingEligible &&
        supportsEagerInputStreaming(planApiProvider, {
          model,
          capability: EagerInputStreamingCapability.ToolField,
        });
      const eagerInputStreamingBetaEnabled =
        eagerInputStreamingEligible &&
        supportsEagerInputStreaming(planApiProvider, {
          model,
          capability: EagerInputStreamingCapability.BetaHeader,
        });
      // Custom models keep the tools and messages from preparedModelParams:
      // customModel.extraArgs may override them. Managed requests derive both
      // from the current provider's supported feature set.
      const attemptModelParams: Anthropic.MessageCreateParams = {
        ...preparedModelParams,
        max_tokens: retryMaxTokens,
        ...(usesNativePlans
          ? {
              tools: eagerInputStreamingToolFieldEnabled
                ? applyEagerInputStreaming(attemptTools)
                : attemptTools,
              messages: attemptMessages,
            }
          : {}),
      };
      let responseHeaders: Headers | undefined;
      const state = createInitialStreamingState(provider);
      attemptUsage.state = state;
      if (customModel) {
        attemptUsage.customModelReport = {
          customModel,
          // Bedrock names its model in the request URL, so an
          // `extraArgs.model` never reaches it.
          model: bedrockEnabled
            ? model
            : getRequestModelId(attemptModelParams, model),
          sessionId,
          assistantMessageId,
          routerId,
          usageEventID,
          reasoningEffort,
          sentFields: attemptModelParams,
          effortFields: ['output_config'],
        };
      }
      const getStreamCompletion = (): ManagedStreamCompletion => ({
        sawTerminalEvent:
          lastStreamDiagnostics?.streamSawTerminalEvent === true,
        isCustomModel: Boolean(customModel),
        hostDeadlineMs: resolveHostDeadlineMs(
          managedProxyHasHostDurationLimit,
          responseHeaders
        ),
        wasAborted: localAbortController.signal.aborted,
        message: 'Anthropic stream ended before a terminal event',
        state,
        modelId: model,
        modelProvider: provider,
        apiProvider: currentAnthropicProvider,
        attemptStartedAt,
        retryState: streamTruncationRetryState,
      });
      const baseHeaders = await createRequestHeaders({
        customModel,
        proxy: {
          sessionId,
          assistantMessageId,
          routerId,
          proxyApiProvider: currentAnthropicProvider!,
          modelId: model,
        },
        customHeaders: {
          ...buildBedrockRequestMetadataHeaders(
            customModel?.bedrock?.requestMetadata
          ),
          ...(customModel?.extraHeaders ?? {}),
        },
      });
      const isReasoningEnabledEffort =
        reasoningEffort !== ReasoningEffort.None &&
        reasoningEffort !== ReasoningEffort.Off;
      const customModelSupportedEfforts = customModel
        ? getCustomModelSupportedEfforts({
            reasoningEffort: customModel.reasoningEffort,
            model: customModel.model,
            baseModelId: customModel.baseModelId,
          })
        : [];
      const shouldApplyCustomThinking = Boolean(
        forcedToolName === undefined &&
        customModel &&
        (customModel.enableThinking === true ||
          (isReasoningEnabledEffort &&
            customModelSupportedEfforts.includes(reasoningEffort)))
      );

      // Configure Anthropic request with thinking/effort and guards.
      // This also strips thinking blocks from messages when guards disable thinking.
      const { headers: requestHeaders } = configureAnthropicRequest({
        model: config,
        reasoningEffort,
        apiProvider: currentAnthropicProvider,
        customThinkingConfig:
          customModel && shouldApplyCustomThinking
            ? {
                enableThinking: true,
                thinkingMaxTokens: customModel.thinkingMaxTokens,
                maxOutputTokens: customModel.maxOutputTokens,
              }
            : undefined,
        conversationHistory,
        availableModelIds: deps.platform.getAvailableModelIds?.() ?? [],
        thinkingDisplay: thinkingDisplayFallback.displayFor(
          currentAnthropicProvider
        ),
        directAnthropicEndpoint:
          thinkingBlockBindingFallback.isDirectAnthropicEndpoint(),
        forceThinkingBlockBinding:
          thinkingBlockBindingFallback.shouldForceBinding(),
        baseParams: attemptModelParams as unknown as Record<string, unknown>,
        baseHeaders,
        extraBetaFlags: [
          ...(eagerInputStreamingBetaEnabled
            ? [EAGER_INPUT_STREAMING_BETA_FLAG]
            : []),
          ...(midConversationToolChangesActive
            ? [MID_CONVERSATION_TOOL_CHANGES_BETA_FLAG]
            : []),
        ],
        fallbackCreditToken,
      });
      state.thinkingDisplayUpdates = thinkingDisplayFallback.recordAttempt(
        attemptModelParams.thinking as { display?: string } | undefined,
        currentAnthropicProvider
      );
      thinkingBlockBindingFallback.recordAttempt(
        attemptModelParams.thinking as
          | { type?: string; block_binding?: unknown }
          | undefined
      );
      // Passthrough thinking must obey the same ceiling as generated config.
      if (
        attemptModelParams.thinking?.type === 'enabled' &&
        typeof attemptModelParams.thinking.budget_tokens === 'number'
      ) {
        const { budgetTokens, maxTokens } = clampMaxTokensAboveThinkingBudget({
          budgetTokens: attemptModelParams.thinking.budget_tokens,
          requestedMaxTokens: attemptModelParams.max_tokens,
          ceiling: maxOutputTokens,
        });
        attemptModelParams.thinking = {
          ...attemptModelParams.thinking,
          budget_tokens: budgetTokens,
        };
        attemptModelParams.max_tokens = maxTokens;
      }
      retryMaxTokens = attemptModelParams.max_tokens;

      let stream: AsyncIterable<Anthropic.MessageStreamEvent>;
      let usingBedrockClient = false;
      const streamTracker = createStreamAttemptTracker({
        model,
        provider,
        attempt: streamAttemptCount,
        sessionId,
        assistantMessageId,
        getApiProvider: () => currentAnthropicProvider,
      });
      const attemptAbortController = new AbortController();
      const streamActivity = createAnthropicStreamActivityMonitor();
      let thinkingBlockOpen = false;
      const abortAttempt = () => {
        attemptAbortController.abort(localAbortController.signal.reason);
      };
      if (localAbortController.signal.aborted) abortAttempt();
      else
        localAbortController.signal.addEventListener('abort', abortAttempt, {
          once: true,
        });
      try {
        let response: {
          data: AsyncIterable<Anthropic.MessageStreamEvent>;
          response: Response;
        };
        if (bedrockEnabled) {
          // `bedrockEnabled` is true iff `customModel?.bedrock` is set, so the
          // `!` here is safe — we just can't express that narrowing through a
          // boolean.
          const { client: bedrockClient, resolvedModelId } =
            await ensureBedrockClient({
              modelSource,
              modelId: customModel!.model,
              bedrock: customModel!.bedrock!,
              signal: attemptAbortController.signal,
            });
          usingBedrockClient = true;
          // The SDK strips `model`/`stream` and rewrites the URL to
          // /model/{id}/invoke-with-response-stream automatically.
          // It also injects `anthropic_version: bedrock-2023-05-31` and
          // hoists the `anthropic-beta` header into the body for us.
          const anthropicRequestParams = {
            ...attemptModelParams,
            model: resolvedModelId,
            stream: true,
          };
          beginRequest();
          recordRequestDiagnostics(() => ({
            transport: 'http',
            ...getRequestMediaDiagnostics(
              anthropicRequestParams,
              ProviderRoute.Anthropic
            ),
          }));
          response = await recordPromptCacheRequestAfterSend(
            bedrockClient.messages
              .create(
                anthropicRequestParams as Anthropic.MessageCreateParamsStreaming,
                {
                  signal: attemptAbortController.signal,
                  headers: requestHeaders,
                  middleware: [streamActivity.middleware],
                }
              )
              .withResponse(),
            {
              sessionId,
              assistantMessageId,
              providerPath: 'anthropic',
              modelId: getRequestModelId(
                anthropicRequestParams,
                resolvedModelId
              ),
              apiProvider: currentAnthropicProvider,
              request: anthropicRequestParams,
            }
          );
        } else {
          const anthropicClient = ensureAnthropicClient(httpCustomModel);

          // Use raw streaming (messages.create with stream:true) instead of
          // messages.stream() to avoid the SDK's MessageStream event order
          // validation. Third-party BYOK proxies can send malformed SSE streams
          // (e.g. duplicate message_start without message_stop) which crash the
          // SDK's accumulator. Our processAnthropicChunk handles each event
          // independently and is resilient to protocol violations.
          const anthropicRequestParams = {
            ...attemptModelParams,
            stream: true,
          };
          const traceHeaders = beginRequest();
          recordRequestDiagnostics(() => ({
            transport: 'http',
            ...getRequestMediaDiagnostics(
              anthropicRequestParams,
              ProviderRoute.Anthropic
            ),
          }));
          response = await recordPromptCacheRequestAfterSend(
            anthropicClient.messages
              .create(
                anthropicRequestParams as Anthropic.MessageCreateParamsStreaming,
                {
                  signal: attemptAbortController.signal,
                  headers: {
                    ...requestHeaders,
                    ...(httpCustomModel ? undefined : traceHeaders),
                  },
                  middleware: [streamActivity.middleware],
                }
              )
              .withResponse(),
            {
              sessionId,
              assistantMessageId,
              providerPath: 'anthropic',
              modelId: getRequestModelId(anthropicRequestParams, model),
              apiProvider: currentAnthropicProvider,
              request: anthropicRequestParams,
            }
          );
        }
        stream = response.data;
        responseHeaders = response.response.headers;
        streamTracker.setUpstreamRequestId(
          captureUpstreamRequestIdFromHeaders({
            headers: response.response.headers,
            apiProvider: currentAnthropicProvider,
            customModel: httpCustomModel,
            provider,
          })
        );

        const idleMonitoredStream = withStreamIdleTimeout(stream, {
          idleTimeoutMs: customModel
            ? deps.settings.getLlmRequestTimeout()
            : () =>
                thinkingBlockOpen
                  ? MANAGED_ANTHROPIC_THINKING_IDLE_TIMEOUT_MS
                  : MANAGED_ANTHROPIC_STREAM_IDLE_TIMEOUT_MS,
          getLastActivityAt: streamActivity.getLastActivityAt,
          onTimeout: () => {
            attemptAbortController.abort();
          },
        });
        const monitoredStream = withStreamCompletionGrace(idleMonitoredStream, {
          completionGraceMs: ANTHROPIC_STREAM_COMPLETION_GRACE_MS,
          isTerminalEvent: isAnthropicTerminalEvent,
          onCompletionGraceExpired: () => {
            logWarn(
              '[LLM] Completed stream transport exceeded close grace period',
              {
                ...streamTracker.finish(),
                modelId: model,
                modelProvider: provider,
                apiProvider: currentAnthropicProvider,
                attempt: streamAttemptCount,
                sessionId,
                assistantMessageId,
                reason: 'completion_grace_expired',
              }
            );
            attemptAbortController.abort();
          },
          onPostCompletionError: (error) => {
            const metadata = {
              ...streamTracker.finish(),
              modelId: model,
              modelProvider: provider,
              apiProvider: currentAnthropicProvider,
              attempt: streamAttemptCount,
              sessionId,
              assistantMessageId,
              reason: 'post_completion_transport_error',
            };
            const message =
              '[LLM] Ignored transport error after semantic completion';
            if (deps.platform.omitErrorDetailFromLogs) {
              logWarn(message, {
                ...metadata,
                errorName: error instanceof Error ? error.name : undefined,
              });
            } else {
              logException(error, message, metadata);
            }
          },
        });
        for await (const event of monitoredStream) {
          if (localAbortController.signal.aborted) {
            break;
          }
          // Record TTFT on first content block (any type: text, tool_use, thinking)
          if (
            event.type === 'content_block_start' ||
            event.type === 'content_block_delta'
          ) {
            recordTimeToFirstToken();
          }
          if (event.type === 'content_block_start') {
            thinkingBlockOpen =
              event.content_block.type === 'thinking' ||
              event.content_block.type === 'redacted_thinking';
          } else if (event.type === 'content_block_stop') {
            thinkingBlockOpen = false;
          }
          const isTerminalEvent = isAnthropicTerminalEvent(event);
          streamTracker.recordEvent(event.type, {
            deliveredContent:
              event.type === 'content_block_start' ||
              event.type === 'content_block_delta',
            terminal: isTerminalEvent,
          });
          processAnthropicChunk(
            event,
            state,
            attemptCallbacks,
            anthropicChunkProcessingOptions
          );
        }
      } catch (streamError) {
        lastStreamDiagnostics = streamTracker.finish();
        // Request errors from `messages.create()` (e.g. a hard 404 for a
        // model the provider cannot serve) take the same mapping as
        // mid-stream errors so raw upstream bodies never surface verbatim.
        // Let abort errors propagate cleanly without Anthropic error
        // mapping — otherwise undici errors like TypeError("terminated")
        // get classified as LLMNetworkError, which prevents the
        // onAllError isAbortError() short-circuit and can turn a
        // user-cancel into retries or a misleading network-error message.
        if (isAbortError(streamError) || localAbortController.signal.aborted) {
          throw streamError;
        }
        attemptUsage.endedWithProviderErrorEvent =
          isAnthropicStreamErrorEvent(streamError);
        const mappedError = usingBedrockClient
          ? mapBedrockReaderError(streamError)
          : mapAnthropicReaderError(streamError);
        throw classifyStreamErrorAtHostLimit(
          mappedError,
          getStreamCompletion()
        );
      } finally {
        localAbortController.signal.removeEventListener('abort', abortAttempt);
      }
      lastStreamDiagnostics = streamTracker.finish();

      // The raw create({stream:true}) iterator exits cleanly on abort
      // instead of throwing like the SDK's MessageStream. Throw an
      // AbortError so the retry wrapper returns ABORTED_RESULT and
      // the agent loop treats this as a cancellation, not a successful
      // empty completion.
      if (localAbortController.signal.aborted) {
        throw new DOMException('The operation was aborted', 'AbortError');
      }

      // Streams that ended without a terminal event never ran
      // finalizeAnthropicStream; release any withheld AskUser text.
      finalizeAnthropicStreamContent(
        state,
        attemptCallbacks,
        anthropicChunkProcessingOptions
      );

      logProviderResponseDiagnostics({
        state,
        model,
        providerName: provider,
        wasAborted: localAbortController.signal.aborted,
      });

      // The raw SDK iterator also ends cleanly on an HTTP EOF mid-block, which
      // would return a truncated tool call as complete. BYOK endpoints are not
      // held to the managed proxy's contract and may omit terminal events.
      const streamCompletion = getStreamCompletion();
      assertManagedStreamWithinHostLimit(streamCompletion);

      assertNonEmptyLLMResponse({
        state,
        wasAborted: localAbortController.signal.aborted,
        expectsText,
        expectsProgress,
        retryStrategy,
        responseHeaders,
        customModel,
        modelId: model,
        providerName: provider,
        retryState: emptyResponseRetryState,
      });

      assertManagedStreamTerminated(streamCompletion);

      return buildProviderResultFromState({
        state,
        wasAborted: localAbortController.signal.aborted,
        usedApiProvider: currentAnthropicProvider,
        ttftMs: firstTokenMs,
        midConversationToolChangesActive,
        upstreamRequestId: lastStreamDiagnostics?.upstreamRequestId,
        streamDiagnostics: lastStreamDiagnostics,
        streamAttemptCount,
      });
    };

    const sendWithRetry = () =>
      withSendMessageRetry(
        attemptStream,
        callbacks,
        localAbortController.signal,
        createLlmRetryHandlers({
          model,
          customModel,
          getApiProvider: () => currentAnthropicProvider,
          recordProviderAttempt,
          wireProvider: 'anthropic',
          sessionId,
          assistantMessageId,
          getUpstreamRequestId: () => lastStreamDiagnostics?.upstreamRequestId,
          recordUpstreamRequestId,
          getStreamDiagnostics: () => lastStreamDiagnostics,
          hasProviderRotation,
          setApiProvider: customModel
            ? undefined
            : (apiProvider: ApiProvider) => {
                currentAnthropicProvider = apiProvider;
              },
          onProviderRotate: callbacks.onProviderRotate,
        }),
        {
          // Keep failover retry counts and backoff across same-turn continuations.
          usesFailoverRetryPolicy: () =>
            deps.platform.usesFailoverRetryPolicy({
              model,
              currentProvider: currentAnthropicProvider,
              sessionId,
              customModel,
            }),
          viaFactoryProxy: !customModel,
          onRequestAttempt: callbacks.beginProviderRequestAttempt,
          onRequestAttemptComplete: callbacks.onProviderRequestAttemptComplete,
          usageModelId: model,
          usageViaFactoryProxy: !customModel,
          // Provider-specific hard failures are non-retryable on the same
          // endpoint but recoverable via rotation when an alternate exists.
          isRetryableError: (error: unknown) =>
            isRetryableLLMError(error) ||
            (hasProviderRotation() &&
              isRetryableOnAnotherProvider(error, currentAnthropicProvider)),
        }
      );

    const result = await (customModel
      ? thinkingBlockBindingFallback.send(
          sendWithRetry,
          localAbortController.signal
        )
      : thinkingDisplayFallback.send(
          sendWithRetry,
          localAbortController.signal
        ));

    // Persist on every successful turn, not only after a rotation. The backend
    // reassigns the provider ordering on every feature-flags fetch, so the
    // ordering this turn resolved from can change under a later turn of the
    // same conversation; pinning the provider that just succeeded is what stops
    // the next turn from moving and losing the provider-side prompt cache.
    if (persistProviderLock !== false) {
      persistSuccessfulProviderLock({ result, customModel });
    }

    return result;
  };

  /**
   * OpenAI image generation via the Images API. GPT Image models
   * (gpt-image-2 etc.) are not valid `model` values for the Responses API, so
   * image-generation models on the OpenAI provider route here instead of
   * {@link sendOpenAIMessage}. A turn that carries reference images goes to
   * the edits operation (`/v1/images/edits`) so the model changes them; a
   * prompt-only turn goes to generations (`/v1/images/generations`). Neither
   * takes a system prompt, tools, or streaming; both answer with base64 image
   * payloads plus token usage.
   */
  const sendOpenAIImageMessage = async ({
    conversationHistory,
    callbacks,
    sessionId,
    assistantMessageId,
    recordProviderAttempt,
    recordUpstreamRequestId,
    recordRequestDiagnostics,
    expectsText,
    expectsProgress,
    model,
    provider,
    customModel,
    imageControls,
  }: ProviderMessageParams): Promise<SendApiProviderMessageResult> => {
    const httpCustomModel = getRequiredHttpCustomModel(customModel);
    if (customModel && !httpCustomModel) {
      throw new MetaError(
        'Custom image generation is unavailable for this transport'
      );
    }
    const inputImages = extractImageApiInputImages(conversationHistory);
    const inlineImageEdits = resolveInlineImageEdits(
      customModel,
      inputImages.length
    );
    // A custom model carries its own endpoint, so it goes straight to the
    // OpenAI client. Managed traffic reuses the same OpenAI client (the
    // Images routes share the base URL with Responses on hosted and Prem
    // deployments).
    const openaiClient = ensureOpenAIClient(
      httpCustomModel,
      deps.platform.llmProxyUrls.openAIResponsesBaseUrl
    );
    const localAbortController = setupAbortAndNotify(callbacks);
    callbacks.onMessageStart?.();

    const rawRequest =
      inputImages.length > 0
        ? buildImageEditParams(model, conversationHistory, imageControls)
        : buildImageGenerateParams(model, conversationHistory, imageControls);
    const emptyResponseRetryState = createEmptyResponseRetryState();

    const attemptRequest = async (
      beginRequest: () => DroidTraceContextCarrier | undefined,
      _attemptCallbacks: StreamingCallbacks,
      attemptUsage: AttemptUsage
    ): Promise<SendApiProviderMessageResult> => {
      if (!customModel) {
        deps.platform.getNextProvider({
          model,
          sessionId,
          currentProvider: ApiProvider.OPENAI,
          lockedProvider: ApiProvider.OPENAI,
          rotateIfValid: false,
        });
      }
      const headers = await createRequestHeaders({
        customModel,
        proxy: {
          sessionId,
          assistantMessageId,
          proxyApiProvider: ApiProvider.OPENAI,
          modelId: model,
        },
        customHeaders: {
          ...(customModel?.extraHeaders ?? {}),
          ...getOpenAIPlatformHeadersForCustomModel(customModel),
        },
      });
      // `input_images` is only on the edits body, so it discriminates which
      // Images operation this turn runs.
      const traceHeaders = beginRequest();
      const response = await sendImagesApiRequest({
        client: openaiClient,
        request: rawRequest,
        inlineImageEdits,
        onRequestBody: (body) =>
          recordRequestDiagnostics(() => ({
            transport: 'http',
            ...getRequestMediaDiagnostics(body, ProviderRoute.OpenAIImage),
          })),
        options: {
          signal: localAbortController.signal,
          headers: { ...headers, ...(customModel ? {} : traceHeaders) },
        },
      });

      const state = createInitialStreamingState(provider);
      attemptUsage.state = state;
      if (customModel) {
        attemptUsage.customModelReport = {
          customModel,
          model,
          sessionId,
          assistantMessageId,
          usageEventID: randomUUID(),
          reasoningEffort: undefined,
          sentFields: rawRequest,
          effortFields: [],
        };
      }
      const mediaType = getImagesApiOutputMediaType(response.output_format);
      (response.data ?? []).forEach((imageData, index) => {
        if (!imageData.b64_json) return;
        const image: GeneratedImage = { data: imageData.b64_json, mediaType };
        const imageBlock: StreamingContentBlock = {
          type: StreamingContentBlockType.Image,
          index,
          content: '',
          imageData: image.data,
          imageMediaType: image.mediaType,
          isComplete: true,
        };
        state.contentBlocks[index] = imageBlock;
        callbacks.onImageBlock?.(index, image);
        callbacks.onContentBlockComplete?.(index, imageBlock);
      });
      state.usage.inputTokens = response.usage?.input_tokens ?? 0;
      state.usage.outputTokens = response.usage?.output_tokens ?? 0;
      readFactoryProxyUsage(response.usage, state, {
        assistantMessageId,
        viaFactoryProxy: !customModel,
      });
      state.stopReason = LanguageModelFinishReason.Stop;

      // Direct Images calls bypass proxy settlement. Attribute the author to
      // the requested model, never a provider-supplied response model. The
      // author's usage is no part of the attempt's own, which the session
      // commits, so it is reported here.
      if (
        customModel &&
        'svg' in rawRequest &&
        rawRequest.svg &&
        response.svg_usage
      ) {
        const authorState = createInitialStreamingState(provider);
        applyOpenAIResponseUsage(response.svg_usage, authorState);
        const authorReport: CustomModelUsageReport = {
          customModel,
          model: rawRequest.svg.model,
          sessionId,
          assistantMessageId,
          usageEventID: randomUUID(),
          reasoningEffort: undefined,
          sentFields: rawRequest,
          effortFields: [],
        };
        recordCustomModelUsage(
          authorReport,
          sanitizeCustomModelUsage(authorReport, authorState.usage)
        );
      }

      callbacks.onMessageComplete?.();

      logProviderResponseDiagnostics({
        state,
        model,
        providerName: provider,
        wasAborted: localAbortController.signal.aborted,
      });

      assertNonEmptyLLMResponse({
        state,
        wasAborted: localAbortController.signal.aborted,
        expectsText,
        expectsProgress,
        retryStrategy,
        customModel,
        modelId: model,
        providerName: provider,
        retryState: emptyResponseRetryState,
      });

      return buildProviderResultFromState({
        state,
        wasAborted: localAbortController.signal.aborted,
        usedApiProvider: ApiProvider.OPENAI,
      });
    };

    return await withSendMessageRetry(
      attemptRequest,
      callbacks,
      localAbortController.signal,
      createLlmRetryHandlers({
        model,
        customModel,
        getApiProvider: () => ApiProvider.OPENAI,
        recordProviderAttempt,
        wireProvider: 'openai',
        sessionId,
        assistantMessageId,
        recordUpstreamRequestId,
      }),
      // Single upstream (OpenAI direct) — no provider rotation on retry.
      {
        usesFailoverRetryPolicy: () => false,
        onRequestAttempt: callbacks.beginProviderRequestAttempt,
        onRequestAttemptComplete: callbacks.onProviderRequestAttemptComplete,
        usageModelId: model,
        usageViaFactoryProxy: !customModel,
      }
    );
  };

  const sendOpenAIMessage = async (
    {
      conversationHistory,
      systemMessage,
      callbacks,
      sessionId,
      assistantMessageId,
      routerId,
      recordProviderAttempt,
      recordUpstreamRequestId,
      recordRequestDiagnostics,
      maxTokensOverride,
      expectsText,
      expectsProgress,
      model,
      provider,
      config,
      customModel,
      capabilities,
      modelSource,
      reasoningEffort,
      disabledReasoningEfforts,
      isSpecMode,
      persistProviderLock,
      promptCacheKey,
    }: ProviderMessageParams,
    turnTools: ResolvedTurnTools
  ): Promise<SendApiProviderMessageResult> => {
    const bedrockOpenAIEnabled = isOpenAIBedrockCustomModel(customModel);
    const httpCustomModel = getRequiredHttpCustomModel(customModel);
    const customWs = customModel
      ? getCustomOpenAIResponsesWsConfig(customModel, deps.platform.userAgent())
      : undefined;
    if (!bedrockOpenAIEnabled) {
      ensureOpenAIClient(
        httpCustomModel,
        deps.platform.llmProxyUrls.openAIResponsesBaseUrl
      );
    }

    let currentResponsesProvider: ApiProvider | undefined = bedrockOpenAIEnabled
      ? ApiProvider.BEDROCK_OPENAI
      : customWs
        ? ApiProvider.OPENAI
        : undefined;
    const hasProviderRotation = () =>
      deps.platform.canRotateProvider({
        model,
        currentProvider: currentResponsesProvider,
        sessionId,
        customModel,
      });
    // The session API-provider lock is sticky, not hard: capacity/server-error
    // signals (e.g. a Bedrock `server_error`) mean the locked proxy provider is
    // unhealthy, so retries bypass the lock and rotate (mirrors the Anthropic
    // path). Custom models route directly and never rotate.
    const lockedResponsesProvider = customModel
      ? null
      : (deps.session.getLockedApiProvider() ?? null);
    if (!customModel) {
      currentResponsesProvider = deps.platform.getNextProvider({
        model,
        sessionId,
        currentProvider: currentResponsesProvider,
        lockedProvider: lockedResponsesProvider,
        rotateIfValid: false, // validate/resolve only — onBeforeRetry rotates after retry admission
      });
      if (
        lockedResponsesProvider !== null &&
        currentResponsesProvider !== lockedResponsesProvider
      ) {
        logWarn('[LLM] Corrected API provider lock for send (responses path)', {
          sessionId,
          assistantMessageId,
          modelId: model,
          apiProvider: lockedResponsesProvider,
          reason:
            'lock is registry/region-ineligible or superseded by the turn roster',
          modelProvider: provider,
          correctedApiProvider: currentResponsesProvider,
          path: 'responses',
        });
      }
    }
    const localAbortController = setupAbortAndNotify(callbacks);
    const streamStartTime = Date.now();
    let firstTokenMs: number | undefined;
    const recordTimeToFirstToken = createTimeToFirstTokenRecorder({
      model,
      provider,
      isSpecMode,
      messageCallType: deps.platform.messageCallType,
      modelSource,
      streamStartTime,
      onRecord: (ttftMs) => {
        firstTokenMs = ttftMs;
      },
      getApiProvider: () => currentResponsesProvider,
      getBaseUrl: () => getCustomModelTelemetryEndpoint(customModel),
    });

    const { tools: allTools, midConversationToolChanges: fullToolCatalog } =
      turnTools;
    const resolveStandardClientToolSearchCatalog =
      createOpenAIClientToolSearchCatalogResolver({
        enabled:
          !bedrockOpenAIEnabled &&
          supportsOpenAIClientToolSearch(
            ApiProvider.OPENAI,
            config,
            customModel
              ? (customModel.baseModelId ?? customModel.model)
              : undefined,
            customModel
          ),
        catalog: fullToolCatalog,
        convertTools: (tools) =>
          convertAnthropicToOpenAITools(tools, {
            currentProvider: provider,
            apiProvider: currentResponsesProvider,
            isCustomModel: !!customModel,
          }),
      });
    const resolveBedrockClientToolSearchCatalog =
      createOpenAIClientToolSearchCatalogResolver({
        enabled:
          (!customModel || bedrockOpenAIEnabled) &&
          supportsOpenAIClientToolSearch(
            ApiProvider.BEDROCK_OPENAI,
            config,
            bedrockOpenAIEnabled && customModel
              ? (customModel.baseModelId ?? customModel.model)
              : undefined
          ),
        catalog: fullToolCatalog,
        convertTools: (tools) =>
          convertAnthropicToOpenAITools(tools, {
            currentProvider: provider,
            apiProvider: ApiProvider.BEDROCK_OPENAI,
            isCustomModel: !!customModel,
          }),
      });

    // Whether an attempt sends it is decided per attempt because retries can
    // rotate to a provider without `configuration_update`.
    const midConversationEffortPlan =
      !customModel && config?.supportsMidConversationEffortChanges
        ? planMidConversationEffort({
            sourceMessages: conversationHistory,
            modelId: config.id,
            currentReasoningEffort: reasoningEffort,
            // OpenAI having a value for an effort is not enough: gpt-6-astra
            // rejects `none` at both levels, so the model must also list it.
            // A disabled historical level ends the replay, so it can never
            // come back as the base or an in-band marker.
            isSupportedEffort: (effort): effort is ReasoningEffort =>
              isOpenAIEffort(effort) &&
              config.reasoningEffort.supported.includes(effort) &&
              !disabledReasoningEfforts?.includes(effort),
            // A top-level `none` accepts later in-band raises but ignores
            // them, so the base is the first turn with reasoning on.
            isSupportedBaseEffort: (effort) => effort !== ReasoningEffort.None,
          })
        : undefined;

    // Notify streaming state manager (only once across retries)
    if (callbacks.onMessageStart) {
      callbacks.onMessageStart();
    }

    const emptyResponseRetryState = createEmptyResponseRetryState();
    const streamTruncationRetryState = createStreamTruncationRetryState();
    // Empty-response budget escalation persists across retries even though the
    // provider-dependent request shaping below is rebuilt per attempt so a
    // mid-flight provider rotation actually takes effect.
    let escalatedMaxOutputTokens: number | undefined;
    let requestMode: 'http' | 'ws_full' | 'ws_chained' = 'http';
    let attemptedWebSocket = false;
    let webSocketFallbackActive = false;
    // Hosts in the WebSocket path can close a socket at a fixed per-response
    // limit (observed at 300s through Prem), so retrying over WebSocket
    // repeats the cut and then rotates providers. HTTP has its own, longer
    // limit, so this request's remaining attempts use it instead. The proxy's
    // connection-scoped closes (deadline, idle, draining) are exempt: a fresh
    // socket does not repeat them.
    let retryOverHttpAfterWebSocketClose = false;
    let transportSwitchProviderLock: ApiProvider | undefined;
    let upstreamRequestId: string | undefined;
    let webSocketConnectionId: string | undefined;
    let lastResponsesState:
      | ReturnType<typeof createInitialStreamingState>
      | undefined;
    /**
     * Moves this request's remaining attempts to HTTP on the same provider
     * when the WebSocket closed after the turn was sent, whether before its
     * first event or mid-response.
     */
    const switchToHttpAfterWebSocketClose = (
      error: unknown,
      progress: ReturnType<typeof getStreamProgressLogMetadata>
    ): void => {
      if (
        !(error instanceof ResponsesWsTransportError) ||
        error.transportReason !== 'socket_closed' ||
        (error.closeReason !== undefined &&
          RESPONSES_WS_CONNECTION_SCOPED_CLOSE_REASONS.has(error.closeReason))
      ) {
        return;
      }
      retryOverHttpAfterWebSocketClose = true;
      transportSwitchProviderLock = currentResponsesProvider;
      logWarn(
        '[LLM] Responses WebSocket closed after the turn was sent; remaining attempts for this request use HTTP',
        {
          modelId: model,
          apiProvider: currentResponsesProvider,
          connectionId: webSocketConnectionId,
          code: error.closeCode,
          ...progress,
        }
      );
    };

    const responsesChunkProcessingOptions = {
      ...cliChunkProcessingOptions,
      viaFactoryProxy: !customModel,
    } satisfies Partial<ChunkProcessingOptions>;

    // Resolved once per send, so retries keep the key. Main-agent turns
    // describe their prompt so the host can hand a fresh session the key of a
    // finished session that cached the same prefix; every other client only
    // reads the session's key.
    const promptCacheSessionId =
      await deps.session.resolvePromptCacheSessionId?.(
        sessionId,
        deps.platform.sendsMainAgentTurns
          ? {
              isFirstTurn: !conversationHistory.some(
                (message) => message.role === MessageRole.Assistant
              ),
              promptPrefix: [
                currentResponsesProvider,
                model,
                systemMessage,
                allTools,
              ],
            }
          : undefined
      );

    /**
     * WebSocket transport for managed and official OpenAI BYOK Responses turns
     * by default. Lazily constructed and cached across turns so chained
     * requests reuse OpenAI's connection-local response cache. Ineligible
     * turns (other custom endpoints/providers) and sessions the
     * transport disabled after repeated failures use the HTTP transport.
     */
    const resolveResponsesWsSession =
      async (): Promise<OpenAIResponsesWsSession | null> => {
        const wsApiProvider = currentResponsesProvider;
        if (
          (customModel && !customWs) ||
          bedrockOpenAIEnabled ||
          !supportsProviderResponsesWebSocket(wsApiProvider) ||
          deps.platform.useOpenAIResponsesWebSocket?.() === false ||
          retryOverHttpAfterWebSocketClose
        ) {
          return null;
        }
        localAbortController.signal.throwIfAborted();
        const transport = await acquireResponsesWsSession({
          sessionId,
          modelId: model,
          apiProvider: wsApiProvider,
          customWs,
          signal: localAbortController.signal,
        });
        if (!transport) return null;
        if (!transport.isUsable()) {
          webSocketFallbackActive = true;
          return null;
        }
        return transport;
      };

    const createResponsesHeaders = async (
      wsSession: OpenAIResponsesWsSession | null
    ) => {
      if (wsSession) return undefined;
      return await createRequestHeaders({
        customModel,
        proxy: {
          sessionId,
          assistantMessageId,
          routerId,
          proxyApiProvider: currentResponsesProvider,
          modelId: model,
        },
        customHeaders: {
          // The affinity header carries the key the request sends as
          // `prompt_cache_key`. A model's own header of that name wins.
          ...mergeHeaders(
            getLeasedCredentialProvider(customModel)?.sessionAffinityHeaders(
              promptCacheSessionId ?? sessionId ?? ''
            ),
            customModel?.extraHeaders
          ),
          ...(!bedrockOpenAIEnabled
            ? getOpenAIPlatformHeadersForCustomModel(customModel)
            : {}),
        },
      });
    };

    // Single-attempt streaming helper
    const attemptStream = async (
      beginRequest: () => DroidTraceContextCarrier | undefined,
      attemptCallbacks: StreamingCallbacks,
      attemptUsage: AttemptUsage
    ): Promise<SendApiProviderMessageResult> => {
      const usageEventID = randomUUID();
      let attemptStartedAt = Date.now();
      upstreamRequestId = undefined;
      webSocketConnectionId = undefined;
      lastResponsesState = undefined;
      const attemptEffortPlan =
        midConversationEffortPlan &&
        supportsMidConversationEffortChanges(currentResponsesProvider, config)
          ? midConversationEffortPlan
          : undefined;
      const openAIResponsesConversionOptions = {
        currentProvider: provider,
        apiProvider: currentResponsesProvider,
        isCustomModel: !!customModel,
        developerRoleSystemReminders: supportsDeveloperRoleSystemReminders(
          currentResponsesProvider,
          config,
          { isCustomModel: !!customModel }
        ),
      };

      // Proxy requests use the session API-provider lock. Custom models route
      // directly and only use currentResponsesProvider for telemetry/request
      // shaping.
      const usageAttribution = {
        ...deps.platform.getUsageAttribution(),
        ...(routerId && { router_id: routerId }),
      };
      let wsSession = await resolveResponsesWsSession();
      if (wsSession) {
        requestMode = 'ws_full';
        attemptedWebSocket = true;
      } else {
        requestMode = 'http';
      }
      let headers = await createResponsesHeaders(wsSession);

      // Get OpenAI request config from centralized provider utility
      const openaiRequestConfig = configureOpenAIRequest({
        modelId: model,
        reasoningEffort:
          attemptEffortPlan?.baseReasoningEffort ?? reasoningEffort,
        effectiveModelId: config?.id,
        baseModelId: customModel?.baseModelId,
        sessionId: sessionId ?? '',
        promptCacheKey,
        promptCacheSessionId,
        apiProvider: currentResponsesProvider ?? ApiProvider.OPENAI,
        maxOutputTokens:
          maxTokensOverride ??
          capabilities.defaultMaxOutputTokens(reasoningEffort) ??
          CLAUDE_MAX_OUTPUT_TOKENS,
        // Pass model provider for custom models not in registry
        modelProvider: provider,
        // BYOK custom endpoints (often Azure OpenAI) must not receive
        // OpenAI-direct-only request params like extended cache retention.
        isCustomModel: !!customModel,
      });
      const configuredMaxOutput = customModel?.maxOutputTokens;
      if (
        maxTokensOverride !== undefined ||
        configuredMaxOutput !== undefined
      ) {
        openaiRequestConfig.requestParams.max_output_tokens =
          maxTokensOverride ?? configuredMaxOutput;
      }
      escalatedMaxOutputTokens =
        applyEmptyResponseBudgetEscalation({
          retryState: emptyResponseRetryState,
          currentMaxTokens:
            escalatedMaxOutputTokens ??
            openaiRequestConfig.requestParams.max_output_tokens,
          // The caller's cap is the starting budget, not the ceiling: a
          // length-stopped retry must be able to grow past it.
          ceiling: boundOutputCeilingByCustomWindow(
            capabilities.defaultMaxOutputTokens(reasoningEffort),
            customModel
          ),
        }) ??
        escalatedMaxOutputTokens ??
        openaiRequestConfig.requestParams.max_output_tokens;
      openaiRequestConfig.requestParams.max_output_tokens =
        escalatedMaxOutputTokens;
      const clientToolSearchCatalog =
        currentResponsesProvider === ApiProvider.BEDROCK_OPENAI
          ? resolveBedrockClientToolSearchCatalog()
          : customModel ||
              currentResponsesProvider === ApiProvider.OPENAI ||
              currentResponsesProvider === ApiProvider.AZURE_OPENAI
            ? resolveStandardClientToolSearchCatalog()
            : undefined;
      let httpConversationHistory: typeof conversationHistory | undefined;
      const getHttpConversationHistory = () => {
        httpConversationHistory ??= limitHostedHttpMedia(
          conversationHistory,
          customModel
        );
        return httpConversationHistory;
      };
      const inputConversationHistory = wsSession
        ? conversationHistory
        : getHttpConversationHistory();
      const systemText = systemMessage.map((block) => block.text).join('\n\n');
      // `extraArgs` merge into the request verbatim. Custom `extraArgs` that
      // set `input` or `instructions` were written against the system prompt
      // in top-level `instructions`, so they keep that shape: an `input`
      // override would drop a developer message, and `extraArgs.instructions`
      // replaces the prompt there.
      const promptInInstructions = ['input', 'instructions'].some(
        (key) =>
          customModel?.extraArgs !== undefined &&
          Object.hasOwn(customModel.extraArgs, key)
      );
      const systemInput: OpenAI.Responses.ResponseInputItem[] =
        systemText && !promptInInstructions
          ? [
              {
                role: 'developer',
                content: [{ type: 'input_text', text: systemText }],
              },
            ]
          : [];
      const buildResponsesInput = async (
        history: typeof conversationHistory
      ) => [
        ...systemInput,
        ...(await convertDroidToOpenAIMessages(
          customModel
            ? history
            : history.map((message) =>
                stripOpenAIReasoningForForeignRoutes(message, {
                  currentProvider: provider,
                  currentApiProvider: currentResponsesProvider,
                })
              ),
          {
            ...openAIResponsesConversionOptions,
            effortChanges: attemptEffortPlan?.changes,
            ...(clientToolSearchCatalog && fullToolCatalog
              ? {
                  clientToolSearch: {
                    deferredToolsByName:
                      clientToolSearchCatalog.deferredToolsByName,
                    loadedToolNames: fullToolCatalog.loadedToolNames,
                  },
                }
              : {}),
          }
        )),
      ];
      const input = await buildResponsesInput(inputConversationHistory);
      const responsesTools =
        clientToolSearchCatalog?.tools ??
        convertAnthropicToOpenAITools(
          allTools,
          openAIResponsesConversionOptions
        );
      const baseResponsesRequest: Record<string, unknown> = {
        model,
        input,
        store: false,
        tools: responsesTools,
        // GPT-6.2+ appends `instructions` after `input` and never caches it,
        // so the system prompt leads `input` as a developer message instead.
        // The Factory proxy requires `instructions` to start with the Droid
        // prompt; custom models call their provider directly and need none.
        ...(customModel
          ? promptInInstructions && { instructions: systemText }
          : { instructions: YOU_ARE_DROID_SYSTEM_PROMPT }),
        stream: true,
        ...openaiRequestConfig.requestParams,
      };
      let requestModel = model;
      let openaiClient: OpenAI;
      if (bedrockOpenAIEnabled) {
        const resolved = await ensureBedrockOpenAIClient({
          modelSource,
          modelId: customModel!.model,
          bedrock: customModel!.bedrock!,
          signal: localAbortController.signal,
        });
        openaiClient = resolved.client;
        requestModel = resolved.resolvedModelId;
      } else {
        openaiClient = ensureOpenAIClient(
          httpCustomModel,
          deps.platform.llmProxyUrls.openAIResponsesBaseUrl
        );
      }
      const mergedResponsesRequestParams = {
        ...baseResponsesRequest,
        model: requestModel,
        ...(customModel?.extraArgs ?? {}),
      } as OpenAI.Responses.ResponseCreateParamsStreaming;
      const requestedMaxOutputTokens =
        mergedResponsesRequestParams.max_output_tokens ?? configuredMaxOutput;
      if (typeof requestedMaxOutputTokens === 'number') {
        mergedResponsesRequestParams.max_output_tokens = Math.min(
          requestedMaxOutputTokens,
          capabilities.maxOutputTokens(reasoningEffort) ??
            Number.POSITIVE_INFINITY
        );
      }
      const responsesRequestParams =
        getLeasedCredentialProvider(customModel)?.shapeResponsesParams(
          mergedResponsesRequestParams
        ) ?? mergedResponsesRequestParams;
      if (typeof responsesRequestParams.prompt_cache_key === 'string') {
        callbacks.onPromptCacheSessionIdResolved?.(
          responsesRequestParams.prompt_cache_key
        );
      }

      const promptCacheRequest: PromptCacheBreakMonitorInput = {
        sessionId,
        assistantMessageId,
        providerPath: 'openai_responses',
        modelId: getRequestModelId(responsesRequestParams, requestModel),
        apiProvider: currentResponsesProvider,
        request: responsesRequestParams,
      };

      // Pass the active provider so Responses reasoning blocks stamp
      // signatureProvider as OPENAI or XAI (not hardcoded OPENAI). Without
      // this, XAI/Grok thinking is treated as cross-provider and rewritten
      // into literal `<thinking>` tags on subsequent turns.
      let responseHeaders: Headers | undefined;
      const state = createInitialStreamingState(provider);
      attemptUsage.state = state;
      if (customModel) {
        const sentModel = getRequestModelId(responsesRequestParams, model);
        attemptUsage.customModelReport = {
          customModel,
          // A Bedrock request names the id `model` resolved to.
          model: sentModel === requestModel ? model : sentModel,
          sessionId,
          assistantMessageId,
          routerId,
          usageEventID,
          reasoningEffort,
          sentFields: responsesRequestParams,
          effortFields: ['reasoning'],
        };
      }
      const getStreamCompletion = (): ManagedStreamCompletion => ({
        sawTerminalEvent: state.stopReason !== undefined,
        isCustomModel: Boolean(customModel),
        // A WebSocket turn has no time-based limit: the proxy names every
        // deadline it closes a turn at.
        hostDeadlineMs: resolveHostDeadlineMs(
          managedProxyHasHostDurationLimit && requestMode === 'http',
          responseHeaders
        ),
        wasAborted: localAbortController.signal.aborted,
        message: 'Responses stream ended before a terminal event',
        state,
        modelId: model,
        modelProvider: provider,
        apiProvider: currentResponsesProvider,
        attemptStartedAt,
        retryState: streamTruncationRetryState,
      });
      lastResponsesState = state;
      const toolCalls: Record<number, ToolCallInfo | undefined> = {};
      // Both transports reject failed requests at this `await` (the WS
      // transport resolves only after the turn's first stream event), so
      // request-time errors reach the retry handlers identically.
      let stream: AsyncIterable<OpenAI.Responses.ResponseStreamEvent>;
      // Transport failures can disable the session, and another caller in
      // this session can start a turn on the shared socket, while this attempt
      // builds its request. Checking synchronously before runTurn keeps either
      // race from surfacing as a transport error that waits out a retry
      // backoff; the busy socket keeps its chain for the next idle turn.
      if (wsSession && (!wsSession.isUsable() || wsSession.isTurnActive())) {
        wsSession = null;
        requestMode = 'http';
        headers = await createResponsesHeaders(null);
      }
      const traceHeaders = beginRequest();
      const createHttpStream = async (
        httpHeaders: Record<string, string> | undefined
      ): Promise<AsyncIterable<OpenAI.Responses.ResponseStreamEvent>> => {
        const httpHistory = getHttpConversationHistory();
        const httpRequestParams =
          inputConversationHistory === httpHistory
            ? responsesRequestParams
            : ({
                ...responsesRequestParams,
                input: await buildResponsesInput(httpHistory),
              } as OpenAI.Responses.ResponseCreateParamsStreaming);
        recordRequestDiagnostics(() => ({
          transport: 'http',
          ...getRequestMediaDiagnostics(
            httpRequestParams,
            ProviderRoute.OpenAIResponses
          ),
        }));
        const response = await recordPromptCacheRequestAfterSend(
          openaiClient.responses
            .create(httpRequestParams, {
              signal: localAbortController.signal,
              headers: {
                ...(httpHeaders ?? {}),
                ...(customModel ? {} : traceHeaders),
              },
            })
            .withResponse(),
          { ...promptCacheRequest, request: httpRequestParams }
        );
        responseHeaders = response.response.headers;
        upstreamRequestId = captureUpstreamRequestIdFromHeaders({
          headers: response.response.headers,
          apiProvider: currentResponsesProvider,
          customModel: httpCustomModel,
          provider,
        });
        return response.data;
      };
      if (wsSession) {
        try {
          stream = await recordPromptCacheRequestAfterSend(
            wsSession.runTurn(responsesRequestParams, {
              signal: localAbortController.signal,
              assistantMessageId,
              traceContext: traceHeaders,
              usageAttribution,
              onRequestMode: (mode, connectionId) => {
                requestMode = mode;
                webSocketConnectionId = connectionId;
              },
              onRequestBody: (body) =>
                recordRequestDiagnostics(() => ({
                  transport: 'websocket',
                  ...getRequestMediaDiagnostics(
                    body,
                    ProviderRoute.OpenAIResponses
                  ),
                })),
            }),
            promptCacheRequest
          );
        } catch (error) {
          if (localAbortController.signal.aborted) throw error;
          const handshakeUnavailable =
            error instanceof ResponsesWsTransportError &&
            (error.transportReason === 'connect_failed' ||
              error.transportReason === 'connect_pending');
          const turnRequiresHttpFallback =
            error instanceof ResponsesWsHttpFallbackError;
          if (!handshakeUnavailable && !turnRequiresHttpFallback) {
            switchToHttpAfterWebSocketClose(
              error,
              getStreamProgressLogMetadata(state, attemptStartedAt)
            );
            throw classifyStreamErrorAtHostLimit(error, getStreamCompletion());
          }
          // A failed or still-pending handshake sends no frame.
          // Provider-registry fallback errors also reject before streaming and
          // are explicitly safe to replay over HTTP for compatibility with
          // older Factory proxies.
          logWarn(
            '[LLM] Responses WebSocket unavailable; sending this attempt over HTTP',
            { modelId: model, cause: error }
          );
          if (turnRequiresHttpFallback) wsSession.close();
          requestMode = 'http';
          webSocketConnectionId = undefined;
          // The host limit applies to the HTTP request alone.
          attemptStartedAt = Date.now();
          stream = await createHttpStream(await createResponsesHeaders(null));
        }
      } else {
        stream = await createHttpStream(headers);
      }

      try {
        for await (const chunk of stream) {
          if (localAbortController.signal.aborted) {
            break;
          }
          // Record TTFT on first meaningful content (text, tool call, or reasoning)
          if (
            chunk.type === 'response.output_item.added' ||
            chunk.type === 'response.output_text.delta' ||
            chunk.type === 'response.reasoning_summary_text.delta' ||
            chunk.type === 'response.reasoning_text.delta' ||
            chunk.type === 'response.function_call_arguments.delta'
          ) {
            recordTimeToFirstToken();
          }

          processOpenAIChunk(chunk, state, toolCalls, attemptCallbacks, {
            ...responsesChunkProcessingOptions,
            assistantMessageId,
          });
        }
      } catch (streamError) {
        if (isAbortError(streamError) || localAbortController.signal.aborted) {
          throw streamError;
        }
        switchToHttpAfterWebSocketClose(
          streamError,
          getStreamProgressLogMetadata(state, attemptStartedAt)
        );
        throw classifyStreamErrorAtHostLimit(
          bedrockOpenAIEnabled
            ? mapBedrockOpenAIReaderError(streamError)
            : mapOpenAIReaderError(streamError),
          getStreamCompletion()
        );
      }

      logProviderResponseDiagnostics({
        state,
        model,
        providerName: provider,
        wasAborted: localAbortController.signal.aborted,
      });

      // The SDK also accepts a clean HTTP EOF after partial output, so a
      // managed stream without response.completed/incomplete is truncated.
      // BYOK endpoints are not held to the managed proxy's contract and may
      // omit terminal events.
      const streamCompletion = getStreamCompletion();
      assertManagedStreamWithinHostLimit(streamCompletion);

      assertNonEmptyLLMResponse({
        state,
        wasAborted: localAbortController.signal.aborted,
        expectsText,
        expectsProgress,
        retryStrategy,
        responseHeaders,
        customModel,
        modelId: model,
        providerName: provider,
        retryState: emptyResponseRetryState,
      });

      assertManagedStreamTerminated(streamCompletion);

      return {
        ...buildProviderResultFromState({
          state,
          wasAborted: localAbortController.signal.aborted,
          usedApiProvider: currentResponsesProvider,
          ttftMs: firstTokenMs,
          upstreamRequestId,
        }),
        requestTransport: requestMode === 'http' ? 'http' : 'websocket',
        requestMode,
        usedTransportFallback:
          requestMode === 'http' &&
          (attemptedWebSocket || webSocketFallbackActive),
        openaiMessageId: state.openaiMessageId,
        openaiPhase: state.openaiPhase,
        openaiEncryptedContent: state.openaiEncryptedContent,
        openaiReasoningId: state.openaiReasoningId,
        openaiReasoningSummary: state.openaiReasoningSummary,
        midConversationToolChangesActive: clientToolSearchCatalog !== undefined,
      };
    };
    const result = await withSendMessageRetry(
      attemptStream,
      callbacks,
      localAbortController.signal,
      createLlmRetryHandlers({
        model,
        customModel,
        getApiProvider: () => currentResponsesProvider,
        recordProviderAttempt,
        wireProvider: 'openai',
        sessionId,
        assistantMessageId,
        getUpstreamRequestId: () => upstreamRequestId,
        recordUpstreamRequestId,
        getErrorContext: () => ({
          connectionId: webSocketConnectionId,
          upstreamResponseId: lastResponsesState?.upstreamResponseId,
        }),
        takeTransportSwitchProviderLock: () => {
          const lock = transportSwitchProviderLock;
          transportSwitchProviderLock = undefined;
          return lock;
        },
        hasProviderRotation,
        setApiProvider: customModel
          ? undefined
          : (apiProvider: ApiProvider) => {
              currentResponsesProvider = apiProvider;
            },
        onProviderRotate: callbacks.onProviderRotate,
      }),
      {
        usesFailoverRetryPolicy: () =>
          deps.platform.usesFailoverRetryPolicy({
            model,
            currentProvider: currentResponsesProvider,
            sessionId,
            customModel,
          }),
        isRetryableError: (error) =>
          isRetryableLLMError(error) ||
          (hasProviderRotation() &&
            isRetryableOnAnotherProvider(error, currentResponsesProvider)),
        viaFactoryProxy: !customModel,
        onRequestAttempt: callbacks.beginProviderRequestAttempt,
        onRequestAttemptComplete: callbacks.onProviderRequestAttemptComplete,
        usageModelId: model,
        usageViaFactoryProxy: !customModel,
      }
    );

    if (persistProviderLock !== false) {
      persistSuccessfulProviderLock({ result, customModel });
    }

    return result;
  };

  const sendOpenAIChatMessage = async (
    {
      conversationHistory,
      systemMessage,
      callbacks,
      sessionId,
      assistantMessageId,
      routerId,
      recordProviderAttempt,
      recordUpstreamRequestId,
      recordRequestDiagnostics,
      maxTokensOverride,
      expectsText,
      expectsProgress,
      model,
      provider,
      config,
      customModel,
      capabilities,
      modelSource,
      reasoningEffort,
      disabledReasoningEfforts,
      isSpecMode,
      persistProviderLock,
      extraRequestParams,
    }: ProviderMessageParams,
    turnTools: ResolvedTurnTools
  ): Promise<SendApiProviderMessageResult> => {
    const existingChatLock = deps.session.getLockedApiProvider() ?? undefined;
    const hasProviderRotation = () =>
      deps.platform.canRotateProvider({
        model,
        currentProvider: currentChatCompletionsProvider,
        sessionId,
        customModel,
      });
    let chatCompletionsApiProvider = customModel
      ? undefined
      : deps.platform.getNextProvider({
          model,
          sessionId,
          currentProvider: currentChatCompletionsProvider,
          lockedProvider: existingChatLock,
          rotateIfValid: false,
        });

    if (!customModel) {
      currentChatCompletionsProvider = chatCompletionsApiProvider;
    }

    const httpCustomModel = getRequiredHttpCustomModel(customModel);
    const isMistralCustomEndpoint =
      httpCustomModel !== null && isMistralApiEndpoint(httpCustomModel.baseUrl);
    ensureOpenAIClient(
      httpCustomModel,
      deps.platform.llmProxyUrls.openAIChatCompletionsBaseUrl
    );

    const localAbortController = setupAbortAndNotify(callbacks);
    const streamStartTime = Date.now();
    let firstTokenMs: number | undefined;
    const recordTimeToFirstToken = createTimeToFirstTokenRecorder({
      model,
      provider,
      isSpecMode,
      messageCallType: deps.platform.messageCallType,
      modelSource,
      streamStartTime,
      onRecord: (ttftMs) => {
        firstTokenMs = ttftMs;
      },
      getApiProvider: () =>
        customModel ? undefined : chatCompletionsApiProvider,
      getBaseUrl: () => getCustomModelTelemetryEndpoint(customModel),
    });

    // Convert Anthropic messages to OpenAI Chat Completions format.
    // The converter internally resolves whether reasoning fields should be
    // included based on the model registry + custom-model enableThinking flag.
    const chatCompletionsInteropProvider =
      resolveChatCompletionsInteropProvider(model, provider, customModel);

    const { tools: allToolsForChat } = turnTools;
    const chatChunkProcessingOptions: ChunkProcessingOptions = {
      ...cliChunkProcessingOptions,
      allowedNativeToolCallNames: new Set([
        ...allToolsForChat.map((tool) => tool.name),
        ...(turnTools.nestedToolNames ?? []),
      ]),
      nativeToolCallInputSchemas: allToolsForChat.map((tool) => ({
        name: tool.name,
        inputSchema: tool.input_schema,
      })),
      assistantMessageId,
      viaFactoryProxy: !customModel,
    };

    const byokProfile = customModel
      ? resolveByokModelProfile(customModel.model, customModel.baseModelId)
      : undefined;
    const requestSource = { modelConfig: config, byokProfile };
    const requestConfigFor = (apiProvider?: ApiProvider) =>
      resolveChatCompletionsRequestConfig({ apiProvider, ...requestSource });
    const messages = convertDroidToOpenAiChatMessages(
      limitHostedHttpMedia(conversationHistory, customModel),
      // Replay rules (reasoning fields, tool-message names) follow the mapped
      // built-in model; an opaque deployment name would match none of them.
      (customModel && resolveCustomModelCapabilityId(customModel)) ?? model,
      chatCompletionsInteropProvider,
      {
        requestConfig: requestConfigFor(),
        enableThinking: customModel?.enableThinking,
        capabilities,
      }
    );

    // Add system message at the beginning
    const systemContent = systemMessage.map((block) => block.text).join('\n\n');
    const user = messages.find((message) => message.role === 'user');
    if (byokProfile?.chatCompletionRequest.systemAsUser && user) {
      const first =
        typeof user.content === 'string' ? undefined : user.content[0];
      if (first?.type === 'text')
        first.text = `${systemContent}\n\n${first.text}`;
      else
        user.content =
          typeof user.content === 'string'
            ? `${systemContent}\n\n${user.content}`
            : [{ type: 'text', text: systemContent }, ...user.content];
    } else
      messages.unshift({
        role: 'system',
        content: systemContent,
      });

    const chatTools = convertAnthropicToOpenAIChatTools(
      allToolsForChat,
      requestConfigFor()
    );
    const maxOutputTokensCeiling =
      capabilities.defaultMaxOutputTokens(reasoningEffort) ??
      (!customModel && isShieldModelId(model)
        ? getShieldModel(model).maxOutputTokens
        : undefined);

    const baseCreateParams: Record<string, unknown> = {
      model,
      tools: chatTools,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens:
        maxTokensOverride ?? maxOutputTokensCeiling ?? CLAUDE_MAX_OUTPUT_TOKENS,
      ...(customModel ? {} : { temperature: 1.0 }),
      // Caller-supplied per-call overrides (e.g. temperature, response_format,
      // logprobs). Keys here override the engine defaults above.
      ...extraRequestParams,
    };

    let activeReasoningEffort = reasoningEffort;
    const buildCreateParams = (): Record<string, unknown> => {
      const requestApiProvider = isMistralCustomEndpoint
        ? ApiProvider.MISTRAL
        : chatCompletionsApiProvider;
      // The provider can change between attempts, and with it the level the
      // proxy reads for this effort.
      const sendableReasoningEffort =
        config && !customModel
          ? resolveSendableReasoningEffort({
              modelId: model,
              support: config.reasoningEffort,
              effort: reasoningEffort,
              disabled: disabledReasoningEfforts ?? [],
              apiProvider: requestApiProvider,
            })
          : resolveCustomModelRequestEffort(customModel, reasoningEffort);
      const requestReasoningEffort =
        resolveChatCompletionsProviderReasoningEffort({
          apiProvider: requestApiProvider,
          config,
          reasoningEffort: sendableReasoningEffort,
        });

      if (requestReasoningEffort !== activeReasoningEffort) {
        callbacks.onReasoningEffortChange?.(
          activeReasoningEffort,
          requestReasoningEffort
        );
        activeReasoningEffort = requestReasoningEffort;
      }

      const reasoningRequestConfig =
        resolveChatCompletionsReasoningRequestConfig({
          apiProvider: requestApiProvider,
          customModel,
          customModelSupportedEfforts: customModel
            ? getCustomModelSupportedEfforts({
                reasoningEffort: customModel.reasoningEffort,
                model: customModel.model,
                baseModelId: customModel.baseModelId,
              })
            : undefined,
          config,
          reasoningEffort: requestReasoningEffort,
          model,
        });

      const requestConfig = requestConfigFor(requestApiProvider);
      const preservedThinkingParams = httpCustomModel
        ? getCustomModelPreservedThinkingParams({
            baseUrl: httpCustomModel.baseUrl,
            requestConfig,
            reasoningEnabled:
              customModel?.enableThinking === true ||
              hasReasoningEnabled(requestReasoningEffort),
          })
        : {};
      const params: Record<string, unknown> = {
        messages: prepareChatCompletionsMessages({
          messages,
          apiProvider: requestApiProvider,
          requestConfig,
        }),
        ...baseCreateParams,
        ...withPreservedThinkingParams(
          reasoningRequestConfig,
          preservedThinkingParams
        ),
        ...(chatCompletionsProviderParams({
          apiProvider: requestApiProvider,
          customModelThinkingEnabled: customModel?.enableThinking,
          supportsThinkingToggle:
            config?.reasoningEffort.supported.some(hasReasoningEnabled),
          reasoningEffort: requestReasoningEffort,
          modelConfig: config,
        }) ?? {}),
        ...(customModel?.extraArgs ?? {}),
      };
      applyExtraArgsToPreservedThinkingParams({
        params,
        preservedThinkingParams,
        extraArgs: customModel?.extraArgs,
      });
      // A provider that cannot disable thinking sends a disabled effort as an
      // enabled one (Baseten: Off -> Low). The cap was resolved for the
      // caller's effort without reasoning headroom, so the reasoning would
      // consume it before the answer; add the headroom the sent effort needs.
      const isCustomModel = Boolean(customModel);
      if (
        maxTokensOverride !== undefined &&
        typeof params.max_tokens === 'number' &&
        needsReasoningHeadroom({
          expectsText,
          reasoningEffort: requestReasoningEffort,
          isCustomModel,
        }) &&
        !needsReasoningHeadroom({ expectsText, reasoningEffort, isCustomModel })
      ) {
        params.max_tokens += REASONING_HEADROOM_TOKENS;
      }
      configureChatCompletionsOutputBudget({
        params,
        ceiling: capabilities.maxOutputTokens(requestReasoningEffort),
        configuredMaxOutput: customModel?.maxOutputTokens,
        // Azure deployment names are user-chosen, so an unmatched one counts
        // as OpenAI; other registry families keep max_tokens.
        completionTokensOnly:
          !!customModel?.azure &&
          (!config || config.provider === ModelProvider.OPENAI),
      });

      // Strict OpenAI-compatible providers (e.g. NVIDIA vLLM) reject an empty
      // `tools: []` with `400 'tools' must not be an empty array`. Tools-less
      // calls (e.g. the compaction summarization sub-request) must omit the
      // field entirely; also drop an orphaned `tool_choice`, which is invalid
      // without `tools`.
      if (Array.isArray(params.tools) && params.tools.length === 0) {
        delete params.tools;
        delete params.tool_choice;
      }

      return params;
    };

    // Notify streaming state manager (only once across retries)
    if (callbacks.onMessageStart) {
      callbacks.onMessageStart();
    }

    const emptyResponseRetryState = createEmptyResponseRetryState();
    const streamTruncationRetryState = createStreamTruncationRetryState();
    let upstreamRequestId: string | undefined;

    // Single-attempt streaming helper
    const attemptStream = async (
      beginRequest: () => DroidTraceContextCarrier | undefined,
      attemptCallbacks: StreamingCallbacks,
      attemptUsage: AttemptUsage
    ): Promise<SendApiProviderMessageResult> => {
      const usageEventID = randomUUID();
      const attemptStartedAt = Date.now();
      upstreamRequestId = undefined;
      baseCreateParams.max_tokens =
        applyEmptyResponseBudgetEscalation({
          retryState: emptyResponseRetryState,
          currentMaxTokens: baseCreateParams.max_tokens,
          ceiling: boundOutputCeilingByCustomWindow(
            maxOutputTokensCeiling,
            customModel
          ),
        }) ?? baseCreateParams.max_tokens;
      const openaiClient = ensureOpenAIClient(
        httpCustomModel,
        deps.platform.llmProxyUrls.openAIChatCompletionsBaseUrl
      );

      const state = createInitialStreamingState(chatCompletionsInteropProvider);
      attemptUsage.state = state;
      const toolCalls: Record<number, ToolCallInfo | undefined> = {};
      const attemptChunkProcessingOptions: ChunkProcessingOptions = {
        ...chatChunkProcessingOptions,
        parseMistralStructuredContent:
          chatCompletionsApiProvider === ApiProvider.MISTRAL ||
          isMistralCustomEndpoint,
      };
      const headers = await createRequestHeaders({
        customModel,
        proxy: {
          sessionId,
          assistantMessageId,
          routerId,
          proxyApiProvider: chatCompletionsApiProvider,
          modelId: model,
        },
        customHeaders: {
          ...(customModel?.extraHeaders ?? {}),
          ...getOpenAIPlatformHeadersForCustomModel(customModel),
        },
      });
      const createParams = buildCreateParams();
      if (customModel) {
        attemptUsage.customModelReport = {
          customModel,
          model: getRequestModelId(createParams, model),
          sessionId,
          assistantMessageId,
          routerId,
          usageEventID,
          reasoningEffort: activeReasoningEffort,
          sentFields: createParams,
          effortFields: getChatCompletionsEffortFields(customModel?.extraArgs),
        };
      }
      let requestDispatched = false;
      let attemptCompleted = false;
      try {
        const traceHeaders = beginRequest();
        requestDispatched = true;
        recordRequestDiagnostics(() => ({
          transport: 'http',
          ...getRequestMediaDiagnostics(createParams, ProviderRoute.OpenAIChat),
        }));
        const guard = guardChatStream(deps, customModel);
        const { data: stream, response } =
          await recordPromptCacheRequestAfterSend(
            openaiClient.chat.completions
              .create(
                createParams as unknown as OpenAI.Chat.ChatCompletionCreateParamsStreaming,
                {
                  signal: localAbortController.signal,
                  headers: { ...headers, ...(customModel ? {} : traceHeaders) },
                }
              )
              .withResponse(),
            {
              sessionId,
              assistantMessageId,
              providerPath: 'openai_chat',
              modelId: getRequestModelId(createParams, model),
              apiProvider: customModel ? undefined : chatCompletionsApiProvider,
              request: createParams,
            }
          ).then(guard.attach);
        // The header is the only count the user's own Fireworks endpoint leaves
        // for a stream cut before its usage chunk. The managed proxy bills
        // nothing for such a stream.
        if (customModel) {
          state.usage.cacheReadInputTokens = fireworksCachedPromptTokens(
            response.headers
          );
        }
        const getStreamCompletion = (): ManagedStreamCompletion => ({
          isCustomModel: Boolean(customModel),
          hostDeadlineMs: resolveHostDeadlineMs(
            managedProxyHasHostDurationLimit,
            response.headers
          ),
          wasAborted: localAbortController.signal.aborted,
          state,
          modelId: model,
          modelProvider: provider,
          apiProvider: chatCompletionsApiProvider,
          attemptStartedAt,
          retryState: streamTruncationRetryState,
          ...guard.completion(),
        });
        upstreamRequestId = captureUpstreamRequestIdFromHeaders({
          headers: response.headers,
          apiProvider: chatCompletionsApiProvider,
          customModel: httpCustomModel,
          provider,
        });

        try {
          for await (const chunk of guard.watch(stream, getStreamCompletion)) {
            if (localAbortController.signal.aborted) {
              break;
            }
            // Record TTFT on first content (text, tool calls, or reasoning)
            if (chunk.choices) {
              for (const choice of chunk.choices) {
                if (hasOpenAIChatTimeToFirstTokenDelta(choice)) {
                  recordTimeToFirstToken();
                  break;
                }
              }
            }

            processOpenAIChatChunk(
              chunk,
              state,
              toolCalls,
              attemptCallbacks,
              response.headers,
              attemptChunkProcessingOptions
            );
          }
        } catch (streamError) {
          if (
            isAbortError(streamError) ||
            localAbortController.signal.aborted
          ) {
            throw streamError;
          }
          throw classifyStreamErrorAtHostLimit(
            mapOpenAIReaderError(streamError),
            getStreamCompletion()
          );
        }

        if (localAbortController.signal.aborted) {
          throw new DOMException('The operation was aborted', 'AbortError');
        }

        // Defensive: recover any native tool-call envelope still withheld as
        // text for a stream that ended without a `finish_reason`. Idempotent —
        // a `finish_reason` chunk already flushed it during the loop (CL-564).
        finalizeOpenAIChatStream(
          state,
          toolCalls,
          attemptCallbacks,
          chatChunkProcessingOptions
        );

        logProviderResponseDiagnostics({
          state,
          model,
          providerName: provider,
          wasAborted: localAbortController.signal.aborted,
        });

        // A managed stream that omitted its terminal marker is a truncated
        // transport response. Empty no-finish streams below the host limit keep
        // the shared empty-response policy.
        const streamCompletion = getStreamCompletion();
        assertManagedStreamWithinHostLimit(streamCompletion);

        assertNonEmptyLLMResponse({
          state,
          wasAborted: localAbortController.signal.aborted,
          expectsText,
          expectsProgress,
          retryStrategy,
          responseHeaders: response.headers,
          customModel,
          modelId: model,
          providerName: provider,
          retryState: emptyResponseRetryState,
        });

        assertManagedStreamTerminated(streamCompletion);

        const baseResult = buildProviderResultFromState({
          state,
          wasAborted: localAbortController.signal.aborted,
          usedApiProvider: customModel ? undefined : chatCompletionsApiProvider,
          ttftMs: firstTokenMs,
          upstreamRequestId,
        });
        attemptCompleted =
          !baseResult.wasAborted && !isContentFilterResult(baseResult);

        return {
          ...baseResult,
          chatCacheSampleEligible:
            attemptCompleted && state.chatUsageObservation === 'comparable',
          openaiMessageId: state.openaiMessageId,
          openaiPhase: state.openaiPhase,
          openaiEncryptedContent: undefined,
          openaiReasoningId: undefined,
          toolCallSignatures: state.toolCallSignatures,
          chatCompletionReasoningField: state.chatCompletionReasoningField,
          chatCompletionReasoningContent: state.chatCompletionReasoningContent,
        };
      } finally {
        if (requestDispatched && turnTools.toolSearchMetrics) {
          logInfo('[LLM] Chat Completions usage observation', {
            state: attemptCompleted ? 'completed' : 'incomplete',
            reason: state.chatUsageObservation ?? 'usage_unreported',
          });
        }
      }
    };

    const result = await withSendMessageRetry(
      attemptStream,
      callbacks,
      localAbortController.signal,
      createLlmRetryHandlers({
        model,
        customModel,
        getApiProvider: () =>
          customModel ? undefined : chatCompletionsApiProvider,
        recordProviderAttempt,
        wireProvider: 'generic_chat_completion',
        sessionId,
        assistantMessageId,
        getUpstreamRequestId: () => upstreamRequestId,
        recordUpstreamRequestId,
        hasProviderRotation,
        setApiProvider: customModel
          ? undefined
          : (apiProvider: ApiProvider) => {
              currentChatCompletionsProvider = apiProvider;
              chatCompletionsApiProvider = apiProvider;
            },
        onProviderRotate: callbacks.onProviderRotate,
      }),
      {
        usesFailoverRetryPolicy: () =>
          deps.platform.usesFailoverRetryPolicy({
            model,
            currentProvider: currentChatCompletionsProvider,
            sessionId,
            customModel,
          }),
        isRetryableError: (error) =>
          isRetryableLLMError(error) ||
          (hasProviderRotation() &&
            isRetryableOnAnotherProvider(error, chatCompletionsApiProvider)),
        viaFactoryProxy: !customModel,
        onRequestAttempt: callbacks.beginProviderRequestAttempt,
        onRequestAttemptComplete: callbacks.onProviderRequestAttemptComplete,
        usageModelId: model,
        usageViaFactoryProxy: !customModel,
      }
    );

    if (persistProviderLock !== false) {
      persistSuccessfulProviderLock({ result, customModel });
    }

    return result;
  };

  // Gemini Native message sender
  const sendGeminiNativeMessage = async (
    {
      conversationHistory,
      systemMessage,
      callbacks,
      sessionId,
      assistantMessageId,
      routerId,
      recordProviderAttempt,
      recordUpstreamRequestId,
      recordRequestDiagnostics,
      expectsText,
      expectsProgress,
      model,
      provider,
      customModel,
      modelSource,
      reasoningEffort,
      isSpecMode,
    }: ProviderMessageParams,
    turnTools: ResolvedTurnTools
  ): Promise<SendApiProviderMessageResult> => {
    const validateManagedRoute = () => {
      if (!customModel) {
        deps.platform.getNextProvider({
          model,
          sessionId,
          currentProvider: ApiProvider.GOOGLE,
          lockedProvider: ApiProvider.GOOGLE,
          rotateIfValid: false,
        });
      }
    };
    validateManagedRoute();
    const localAbortController = setupAbortAndNotify(callbacks);
    const streamStartTime = Date.now();
    let firstTokenMs: number | undefined;
    const recordTimeToFirstToken = createTimeToFirstTokenRecorder({
      model,
      provider,
      isSpecMode,
      messageCallType: deps.platform.messageCallType,
      modelSource,
      streamStartTime,
      onRecord: (ttftMs) => {
        firstTokenMs = ttftMs;
      },
      getApiProvider: () => ApiProvider.GOOGLE,
    });

    // Convert messages and tools using shared converters
    const { tools: allTools } = turnTools;
    const geminiTools = convertAnthropicToolsToGemini(allTools);

    // Convert and curate conversation history
    const geminiConfig = configureGeminiRequest({
      modelId: model,
      reasoningEffort,
    });
    const rawContents = convertDroidToGeminiContents(
      limitHostedHttpMedia(conversationHistory, customModel),
      {
        modelId: model,
        preserveNativeContent: geminiConfig.preserveNativeContent,
      }
    );
    const contents = geminiConfig.preserveNativeContent
      ? rawContents
      : ensureGeminiThoughtSignatures(extractCuratedGeminiHistory(rawContents));
    const geminiChunkProcessingOptions: ChunkProcessingOptions = {
      ...cliChunkProcessingOptions,
      assistantMessageId,
      preserveNativeGeminiContent: geminiConfig.preserveNativeContent,
      viaFactoryProxy: !customModel,
    };

    // Build request body
    const systemContent = systemMessage.map((block) => block.text).join('\n\n');

    // Image-generation models get IMAGE output modality and no thinking
    // config; non-image models pass through unchanged (see helper JSDoc).
    const generationConfig = buildImageAwareGenerationConfig(
      model,
      geminiConfig.generationConfig
    );
    // Image-generation models do not support function calling; sending any
    // declarations makes Vertex reject the request with INVALID_ARGUMENT.
    const supportsTools = !isImageModelId(model);
    const requestBody = {
      model,
      contents,
      systemInstruction: systemContent
        ? { parts: [{ text: systemContent }] }
        : undefined,
      tools:
        supportsTools && geminiTools.length > 0
          ? [{ functionDeclarations: geminiTools }]
          : undefined,
      generationConfig,
    };

    callbacks.onMessageStart?.();

    const emptyResponseRetryState = createEmptyResponseRetryState();
    const streamTruncationRetryState = createStreamTruncationRetryState();
    let upstreamRequestId: string | undefined;

    const attemptStream = async (
      beginRequest: () => DroidTraceContextCarrier | undefined,
      attemptCallbacks: StreamingCallbacks,
      attemptUsage: AttemptUsage
    ): Promise<SendApiProviderMessageResult> => {
      validateManagedRoute();
      const attemptStartedAt = Date.now();
      upstreamRequestId = undefined;
      // The native Gemini request has no adjustable output cap, so an empty
      // retry cannot grow its budget the way the other providers do. Drop any
      // escalation the empty-response guard armed rather than carry it unused.
      emptyResponseRetryState.outputBudgetEscalationFactor = undefined;

      const state = createInitialStreamingState();
      attemptUsage.state = state;
      let response: Response;
      const getStreamCompletion = (): ManagedStreamCompletion => ({
        sawTerminalEvent: state.stopReason !== undefined,
        isCustomModel: Boolean(customModel),
        hostDeadlineMs: resolveHostDeadlineMs(
          managedProxyHasHostDurationLimit,
          response.headers
        ),
        wasAborted: localAbortController.signal.aborted,
        message: 'Managed Gemini stream ended without a finish reason',
        state,
        modelId: model,
        modelProvider: provider,
        apiProvider: ApiProvider.GOOGLE,
        attemptStartedAt,
        retryState: streamTruncationRetryState,
      });

      const headers = await deps.platform.createProxyHeaders({
        sessionId,
        assistantMessageId,
        routerId,
        proxyApiProvider: ApiProvider.GOOGLE,
        modelId: model,
      });

      try {
        const traceHeaders = beginRequest();
        recordRequestDiagnostics(() => ({
          transport: 'http',
          ...getRequestMediaDiagnostics(requestBody, ProviderRoute.Gemini),
        }));
        // Gemini sends no bytes until its first chunk, so a slow first chunk
        // leaves the socket silent. Bun's default idle timeout (about six
        // minutes) would end such a request before the proxy's own stream
        // deadline does. Bun reads `timeout`; other runtimes ignore it.
        const idleTimeoutMs = customModel
          ? undefined
          : resolveHostDeadlineMs(managedProxyHasHostDurationLimit, undefined);
        const requestInit: RequestInit & { timeout?: number } = {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...headers,
            ...traceHeaders,
          },
          body: JSON.stringify(requestBody),
          signal: localAbortController.signal,
          ...(idleTimeoutMs !== undefined && { timeout: idleTimeoutMs }),
        };
        response = await recordPromptCacheRequestAfterSend(
          (
            deps.platform.managedFetch ??
            withManagedRequestGzip(deps.platform.customFetch)
          )(deps.platform.llmProxyUrls.geminiGenerateUrl, requestInit),
          {
            sessionId,
            assistantMessageId,
            providerPath: 'gemini',
            modelId: getRequestModelId(requestBody, model),
            apiProvider: ApiProvider.GOOGLE,
            request: requestBody,
          }
        );
      } catch (fetchError) {
        // customFetch throws FetchError for non-OK responses.
        if (fetchError instanceof FetchError) {
          const mappedError = await mapGoogleHttpError(
            fetchError,
            !customModel
          );
          markDroidCoreLlmRequestError(mappedError);
          throw mappedError;
        }
        throw fetchError;
      }
      if (deps.platform.managedFetch && !response.ok) {
        const error = await mapGoogleHttpError(response, !customModel);
        markDroidCoreLlmRequestError(error);
        throw error;
      }
      upstreamRequestId = captureUpstreamRequestIdFromHeaders({
        headers: response.headers,
        apiProvider: ApiProvider.GOOGLE,
        customModel: null,
        provider,
      });

      const reader = response.body?.getReader();
      if (!reader) {
        throw new MetaError('No response body from Gemini proxy');
      }

      const decoder = new TextDecoder();
      let buffer = '';
      let readerFinished = false;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            readerFinished = true;
            break;
          }
          if (localAbortController.signal.aborted) break;

          // Scan only the new text for a line break: rescanning the buffered
          // prefix on every read is quadratic in one long line, and inline
          // image events are multi-megabyte single lines.
          const decoded = decoder.decode(value, { stream: true });
          const lineEnd = decoded.lastIndexOf('\n');
          if (lineEnd === -1) {
            buffer += decoded;
            continue;
          }
          const lines = (buffer + decoded.slice(0, lineEnd)).split('\n');
          buffer = decoded.slice(lineEnd + 1);

          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') continue;

            let chunk: GenerateContentResponse;
            try {
              chunk = JSON.parse(data);
            } catch (parseError) {
              if (geminiConfig.preserveNativeContent) {
                throw new MetaError('Malformed native Gemini response', {
                  errorName:
                    parseError instanceof Error
                      ? parseError.name
                      : 'UnknownError',
                });
              }
              // Skip malformed SSE events — providers occasionally emit
              // partial JSON during reconnects. Log once at warn so the
              // pattern is visible without flooding.
              logWarn('[LLM] Skipping malformed Gemini SSE chunk', {
                cause: parseError,
              });
              continue;
            }
            // Gemini reports some failures inside an otherwise-200 stream.
            // Route them through the same mapper as HTTP failures so the
            // retry loop classifies both identically.
            if (isGeminiErrorEnvelope(chunk)) {
              attemptUsage.endedWithProviderErrorEvent = true;
              const mappedError = mapGoogleError(chunk, {
                viaFactoryProxy: !customModel,
              });
              markDroidCoreLlmRequestError(mappedError);
              throw mappedError;
            }
            if (chunk.candidates?.[0]?.content) {
              recordTimeToFirstToken();
            }
            processGeminiSSEChunk(
              chunk,
              state,
              attemptCallbacks,
              geminiChunkProcessingOptions
            );
          }
        }
      } catch (streamError) {
        if (isAbortError(streamError) || localAbortController.signal.aborted) {
          throw streamError;
        }
        throw classifyStreamErrorAtHostLimit(
          mapStreamReaderError(streamError),
          getStreamCompletion()
        );
      } finally {
        if (!readerFinished) {
          try {
            await reader.cancel();
          } catch (cancelError) {
            logWarn('[LLM] Failed to cancel Gemini stream reader', {
              cause: cancelError,
            });
          }
        }
        reader.releaseLock();
      }

      logProviderResponseDiagnostics({
        state,
        model,
        providerName: provider,
        wasAborted: localAbortController.signal.aborted,
      });

      // Managed streams without a Gemini finish reason are truncated, even
      // when the HTTP body reaches EOF cleanly. Custom endpoints are not held
      // to the managed proxy's terminal-state contract.
      const streamCompletion = getStreamCompletion();
      assertManagedStreamWithinHostLimit(streamCompletion);

      assertNonEmptyLLMResponse({
        state,
        wasAborted: localAbortController.signal.aborted,
        expectsText,
        expectsProgress,
        retryStrategy,
        responseHeaders: response.headers,
        customModel,
        modelId: model,
        providerName: provider,
        retryState: emptyResponseRetryState,
      });

      assertManagedStreamTerminated(streamCompletion);

      attemptCallbacks.onMessageComplete?.();

      return {
        ...buildProviderResultFromState({
          state,
          wasAborted: localAbortController.signal.aborted,
          usedApiProvider: ApiProvider.GOOGLE,
          ttftMs: firstTokenMs,
          upstreamRequestId,
        }),
        openaiMessageId: undefined,
        openaiEncryptedContent: undefined,
        openaiReasoningId: undefined,
        toolCallSignatures: state.toolCallSignatures,
        geminiNativeContent: state.geminiOriginalContent
          ? JSON.stringify(state.geminiOriginalContent)
          : undefined,
        chatCompletionReasoningField: state.thinkingContent
          ? ChatCompletionReasoningField.Reasoning
          : undefined,
        chatCompletionReasoningContent: state.thinkingContent,
      };
    };

    return withSendMessageRetry(
      attemptStream,
      callbacks,
      localAbortController.signal,
      createLlmRetryHandlers({
        model,
        customModel,
        getApiProvider: () => ApiProvider.GOOGLE,
        recordProviderAttempt,
        wireProvider: 'gemini',
        sessionId,
        assistantMessageId,
        getUpstreamRequestId: () => upstreamRequestId,
        recordUpstreamRequestId,
      }),
      // The Gemini path has no rotation handler; every retry hits the same
      // endpoint, so capacity errors should back off rather than fast-retry.
      {
        usesFailoverRetryPolicy: () => false,
        onRequestAttempt: callbacks.beginProviderRequestAttempt,
        onRequestAttemptComplete: callbacks.onProviderRequestAttemptComplete,
        usageModelId: model,
        usageViaFactoryProxy: !customModel,
      }
    );
  };

  interface ProviderInitOptions {
    modelCtx: ModelContext;
    signal: AbortSignal;
    proactive: boolean;
    allowAmbientAwsCredentialProviders: boolean;
  }

  interface ProviderExecution {
    init(options: ProviderInitOptions): Promise<void>;
    send(
      request: ProviderMessageParams,
      turnTools: ResolvedTurnTools
    ): Promise<SendApiProviderMessageResult>;
  }

  // Every credential-bearing custom model joins its shared resolution here,
  // before any await in the init chain. Hosts hand a process-level warmup
  // over by releasing their waiter right after calling initModel; a Bedrock
  // join deferred until after region resolution would leave that warmup
  // waiterless, abort it, and re-run the credential hooks.
  const initCustomModel = async ({
    modelCtx,
    signal,
    proactive,
    allowAmbientAwsCredentialProviders,
  }: ProviderInitOptions): Promise<CustomModel | null> =>
    await ModelInit.prepare(
      modelCtx.customModel,
      {
        modelSource: modelCtx.modelSource,
        orgAllowedBaseUrls:
          deps.settings.getOrgSettings?.().general?.modelPolicy
            ?.allowedBaseUrls,
        environment: deps.platform.getProcessEnvironment(),
        cwd: deps.platform.getWorkingDirectory?.(),
        allowAmbientAwsCredentialProviders,
        resolveScopedAwsCredentials: deps.platform.resolveScopedAwsCredentials,
        signal,
        fetchImpl: deps.platform.customFetch,
        leasedCredentials: deps.platform.leasedCredentials,
      },
      proactive
    );

  const providerExecutions = {
    [ProviderRoute.E2EMock]: {
      init: () => Promise.resolve(),
      send: async (request) => {
        const sendE2EMockMessage = deps.platform.sendE2EMockMessage;
        if (!sendE2EMockMessage) {
          throw new MetaError('E2E mock route requires a mock sender');
        }
        const controller = setupAbortAndNotify(request.callbacks);
        try {
          const result = await sendE2EMockMessage({
            ...request,
            signal: controller.signal,
          });
          // This route bypasses `withSendMessageRetry`, which commits usage
          // for every other route.
          if (!result.wasAborted && result.usage) {
            commitTokenUsage(
              result.usage,
              request.model,
              request.customModel === null
            );
          }
          return result;
        } catch (error) {
          if (isAbortError(error) || controller.signal.aborted) {
            return ABORTED_RESULT;
          }
          throw error;
        }
      },
    },
    [ProviderRoute.BedrockConverse]: {
      async init(options) {
        const { signal } = options;
        const customModel = await initCustomModel(options);
        if (!customModel?.bedrock) {
          throw new MetaError(
            'Bedrock Converse requires a Bedrock custom model'
          );
        }
        await ensureConverseClient({
          modelSource: deps.settings.getModelSource(customModel.id),
          modelId: customModel.model,
          bedrock: customModel.bedrock,
          signal,
        });
      },
      send: sendBedrockConverseMessage,
    },
    [ProviderRoute.Anthropic]: {
      async init(options) {
        const { signal } = options;
        const customModel = await initCustomModel(options);
        if (customModel && isBedrockCustomModel(customModel)) {
          if (!customModel.bedrock) {
            throw new MetaError(
              'Anthropic Bedrock requires a Bedrock custom model'
            );
          }
          await ensureBedrockClient({
            modelSource: deps.settings.getModelSource(customModel.id),
            modelId: customModel.model,
            bedrock: customModel.bedrock,
            signal,
          });
          return;
        }
        ensureAnthropicClient(getRequiredHttpCustomModel(customModel));
      },
      send: sendAnthropicMessage,
    },
    [ProviderRoute.OpenAIResponses]: {
      async init(options) {
        const { signal } = options;
        const customModel = await initCustomModel(options);
        if (customModel && isOpenAIBedrockCustomModel(customModel)) {
          if (!customModel.bedrock) {
            throw new MetaError(
              'OpenAI Bedrock requires a Bedrock custom model'
            );
          }
          await ensureBedrockOpenAIClient({
            modelSource: deps.settings.getModelSource(customModel.id),
            modelId: customModel.model,
            bedrock: customModel.bedrock,
            signal,
          });
          return;
        }
        ensureOpenAIClient(
          getRequiredHttpCustomModel(customModel),
          deps.platform.llmProxyUrls.openAIResponsesBaseUrl
        );
      },
      send: sendOpenAIMessage,
    },
    [ProviderRoute.OpenAIChat]: {
      async init(options) {
        ensureOpenAIClient(
          getRequiredHttpCustomModel(await initCustomModel(options)),
          deps.platform.llmProxyUrls.openAIChatCompletionsBaseUrl
        );
      },
      send: sendOpenAIChatMessage,
    },
    [ProviderRoute.OpenAIImage]: {
      async init(options) {
        const customModel = await initCustomModel(options);
        if (!customModel) {
          ensureOpenAIClient(
            null,
            deps.platform.llmProxyUrls.openAIResponsesBaseUrl
          );
          return;
        }
        const httpCustomModel = getRequiredHttpCustomModel(customModel);
        if (!httpCustomModel) {
          throw new MetaError(
            'Custom image generation is unavailable for this transport'
          );
        }
        ensureOpenAIClient(
          httpCustomModel,
          deps.platform.llmProxyUrls.openAIResponsesBaseUrl
        );
      },
      send: sendOpenAIImageMessage,
    },
    [ProviderRoute.Gemini]: {
      init: () => Promise.resolve(),
      send: sendGeminiNativeMessage,
    },
    // `Record` makes a new ProviderRoute a compile error until this registry
    // defines both its initialization and send behavior.
  } satisfies Record<ProviderRoute, ProviderExecution>;

  const getProviderExecution = (
    modelCtx: ModelContext
  ): { route: ProviderRoute; execution: ProviderExecution } => {
    const route = resolveProviderRoute({
      modelProvider: modelCtx.provider,
      apiModelProvider: modelCtx.apiModelProvider,
      apiEndpoint: modelCtx.config?.apiEndpoint,
      modelId: modelCtx.customModel
        ? (modelCtx.registryModelId ??
          findClosestImageModelId(modelCtx.customModel.model) ??
          modelCtx.model)
        : modelCtx.model,
      e2eMockEnabled:
        deps.platform.isE2EMockEnabled() &&
        deps.platform.sendE2EMockMessage !== undefined,
    });
    return { route, execution: providerExecutions[route] };
  };

  const getModelInitKey = (
    route: ProviderRoute,
    modelCtx: ModelContext,
    allowAmbientAwsCredentialProviders: boolean
  ): string => {
    const bedrock = modelCtx.customModel?.bedrock;
    const environment = deps.platform.getProcessEnvironment();
    return JSON.stringify([
      route,
      modelCtx.model,
      modelCtx.customModel ?? null,
      bedrock
        ? getBedrockCredentialCacheKey(
            bedrock,
            environment,
            deps.platform.getWorkingDirectory?.(),
            allowAmbientAwsCredentialProviders
          )
        : modelCtx.customModel?.apiKeyHelper
          ? getApiKeyHelperExecutionKey({
              cacheKey: getApiKeyHelperCacheKey(modelCtx.customModel),
              command: modelCtx.customModel.apiKeyHelper,
              ttlMs: resolveApiKeyHelperTtlMs({
                apiKeyHelperTtlMs: modelCtx.customModel.apiKeyHelperTtlMs,
                environment,
              }),
              environment,
            })
          : null,
    ]);
  };

  const startProactiveModelInit = (
    modelCtx: ModelContext,
    route: ProviderRoute,
    execution: ProviderExecution
  ): { key: string; entry: AbortableInFlight<void> } => {
    const allowAmbientAwsCredentialProviders =
      resolveAllowAmbientAwsCredentialProviders();
    const key = getModelInitKey(
      route,
      modelCtx,
      allowAmbientAwsCredentialProviders
    );
    if (
      activeModelInit?.key === key &&
      !activeModelInit.entry.controller.signal.aborted
    ) {
      return activeModelInit;
    }

    activeModelInit?.entry.controller.abort();
    const bedrock =
      modelCtx.customModel && isBedrockCustomModel(modelCtx.customModel)
        ? modelCtx.customModel.bedrock
        : undefined;
    const environment = { ...deps.platform.getProcessEnvironment() };
    const cwd = deps.platform.getWorkingDirectory?.() ?? process.cwd();
    const bedrockFailureAlreadyCached =
      !!bedrock &&
      hasBedrockCredentialFailure(
        bedrock,
        environment,
        cwd,
        allowAmbientAwsCredentialProviders
      );
    const entry = startAbortableInFlight(async (signal) => {
      try {
        await execution.init({
          modelCtx,
          signal,
          proactive: true,
          allowAmbientAwsCredentialProviders,
        });
      } catch (error) {
        // apiKeyHelper initialization does not cache proactive failures.
        // Bedrock retains its existing cleanup so the foreground can retry.
        if (bedrock && !bedrockFailureAlreadyCached) {
          invalidateBedrockCredentialFailure(
            bedrock,
            environment,
            cwd,
            allowAmbientAwsCredentialProviders
          );
        }
        throw error;
      }
    });
    const state = { key, entry };
    activeModelInit = state;
    const clear = (): void => {
      if (activeModelInit === state) activeModelInit = undefined;
    };
    entry.promise.then(clear, clear);
    return state;
  };

  const initModel: SendMessageClient['initModel'] = async (params) => {
    const modelCtx = resolveModelContext({
      modelId: params?.modelId,
      isSpecMode: params?.isSpecMode,
      reasoningEffort: params?.reasoningEffort,
    });
    const { route, execution } = getProviderExecution(modelCtx);
    await waitForAbortableInFlight(
      startProactiveModelInit(modelCtx, route, execution).entry,
      params?.signal
    );
  };

  const initModelForSend = async (
    modelCtx: ModelContext,
    route: ProviderRoute,
    execution: ProviderExecution,
    signal: AbortSignal
  ): Promise<void> => {
    signal.throwIfAborted();
    const allowAmbientAwsCredentialProviders =
      resolveAllowAmbientAwsCredentialProviders();
    const key = getModelInitKey(
      route,
      modelCtx,
      allowAmbientAwsCredentialProviders
    );
    const existing = activeModelInit;
    if (existing?.key === key && !existing.entry.controller.signal.aborted) {
      try {
        await waitForAbortableInFlight(existing.entry, signal);
        signal.throwIfAborted();
        return;
      } catch (error) {
        if (
          isAbortError(error) ||
          (isApiKeyHelperTimeout(error, modelCtx.customModel) &&
            key ===
              getModelInitKey(
                route,
                modelCtx,
                allowAmbientAwsCredentialProviders
              ))
        ) {
          throw error;
        }
        if (activeModelInit === existing) activeModelInit = undefined;
        logWarn('[LLM] Proactive model initialization failed; retrying', {
          modelId: modelCtx.model,
          providerType: route,
        });
      }
    } else if (existing) {
      existing.entry.controller.abort();
      if (activeModelInit === existing) activeModelInit = undefined;
    }

    await execution.init({
      modelCtx,
      signal,
      proactive: false,
      allowAmbientAwsCredentialProviders,
    });
    signal.throwIfAborted();
  };

  /**
   * Runs one turn with a host-leased credential. The leased access token is
   * sent as the model's `apiKey`; on a 401 it is force-refreshed once and the
   * turn retried. A provider refusal is not retried, since a new token cannot
   * fix it, though the provider may drop the cached token so a reconnect is
   * picked up by the next turn.
   */
  const sendWithLeasedCredential = async ({
    request,
    customModel,
    provider,
    dispatchTurn,
  }: {
    request: ProviderMessageParams;
    customModel: CustomModel;
    provider: LeasedCredentialProvider;
    dispatchTurn: (
      req: ProviderMessageParams
    ) => Promise<SendApiProviderMessageResult>;
  }): Promise<SendApiProviderMessageResult> => {
    const credentials =
      deps.platform.leasedCredentials?.[provider.credentialSource];
    const buildRequest = async (
      forceRefresh: boolean,
      signal?: AbortSignal,
      rejectedAccessToken?: string
    ): Promise<ProviderMessageParams> => ({
      ...request,
      customModel: await provider.resolveCustomModel({
        customModel,
        credentials,
        forceRefresh,
        rejectedAccessToken,
        signal,
      }),
    });

    // Resolved outside the try so a lease failure (also an authentication
    // failure from the caller's view) is not mistaken for a provider 401.
    const initial = await buildRequest(false);
    try {
      return await dispatchTurn(initial);
    } catch (error) {
      if (provider.shouldInvalidateCredential(error)) {
        credentials?.invalidate();
      }
      if (
        !isAuthenticationError(error) ||
        provider.isRefusal(error) ||
        retryStrategy === RetryStrategy.NoRetry
      ) {
        throw error;
      }
      logWarn(
        '[LLM] Provider rejected leased token; refreshing and retrying once',
        { modelId: customModel.id }
      );
      const refreshController = new AbortController();
      abortControllerRef.current = refreshController;
      applyPendingAbort(refreshController);
      let refreshed: ProviderMessageParams;
      try {
        refreshed = await buildRequest(
          true,
          refreshController.signal,
          initial.customModel?.apiKey
        );
      } catch (refreshError) {
        if (isAbortError(refreshError)) return ABORTED_RESULT;
        throw refreshError;
      } finally {
        if (abortControllerRef.current === refreshController) {
          abortControllerRef.current = null;
        }
      }
      if (refreshController.signal.aborted) return ABORTED_RESULT;
      try {
        return await dispatchTurn(refreshed);
      } catch (refreshError) {
        if (isAuthenticationError(refreshError)) credentials?.invalidate();
        throw refreshError;
      }
    }
  };

  /**
   * Runs one turn, injecting a custom model's `apiKeyHelper`-produced token as
   * its credential when configured. Provider-default mode mirrors Claude Code:
   * the resolved token is passed as `apiKey`, which sends `x-api-key` for
   * Anthropic and `Authorization: Bearer` for OpenAI. Anthropic bearer mode
   * instead sends the token through the SDK's `authToken` path. On a 401 the
   * cached token is invalidated and the helper re-run once before failing.
   * A rejected replacement enters a bounded cooldown so later turns fail fast
   * instead of repeatedly running the helper.
   * Bedrock-routed models and models without a helper dispatch unchanged.
   */
  const sendWithApiKeyHelper = async ({
    request,
    customModel,
    dispatchTurn,
  }: {
    request: ProviderMessageParams;
    customModel: CustomModel | null;
    dispatchTurn: (
      req: ProviderMessageParams
    ) => Promise<SendApiProviderMessageResult>;
  }): Promise<SendApiProviderMessageResult> => {
    const helperCommand =
      customModel && !isBedrockCustomModel(customModel)
        ? customModel.apiKeyHelper
        : undefined;
    if (!customModel || !helperCommand) {
      return dispatchTurn(request);
    }

    const environment = deps.platform.getProcessEnvironment();
    const cacheKey = getApiKeyHelperCacheKey(customModel);
    const azureCli = isAzureEntraCustomModel(customModel);
    const ttlMs = resolveApiKeyHelperTtlMs({
      apiKeyHelperTtlMs: customModel.apiKeyHelperTtlMs,
      environment,
    });
    const buildRequest = async (
      forceRefresh: boolean
    ): Promise<{
      credential: ApiKeyHelperCredential;
      request: ProviderMessageParams;
    }> => {
      const credential = await resolveApiKeyHelperCredentialForRequest(
        (signal) =>
          resolveApiKeyHelperCredential({
            command: helperCommand,
            cacheKey,
            ttlMs,
            environment,
            signal,
            forceRefresh,
            azureCli,
          }),
        {
          abortControllerRef,
          applyPendingAbort,
          onChange: request.callbacks.onAuthenticationChange,
        }
      );
      registerSecretValue(credential.token);
      return {
        credential,
        request: {
          ...request,
          customModel: { ...customModel, apiKey: credential.token },
        },
      };
    };

    // Resolved outside the try so a failure of the helper command itself (also
    // an AuthenticationError) is not mistaken for a provider 401 and force-rerun.
    const initial = await buildRequest(false).catch((error: unknown) => {
      if (!isAbortError(error)) throw error;
      return null;
    });
    if (!initial) return ABORTED_RESULT;
    try {
      return await dispatchTurn(initial.request);
    } catch (error) {
      if (!isAuthenticationError(error)) throw error;
      const invalidatedCurrentCredential = invalidateApiKeyHelperCredential(
        cacheKey,
        initial.credential
      );
      if (retryStrategy === RetryStrategy.NoRetry) throw error;
      logWarn('[LLM] Provider rejected token; refreshing and retrying once', {
        modelId: customModel.id,
      });
      let refreshed: {
        credential: ApiKeyHelperCredential;
        request: ProviderMessageParams;
      };
      try {
        refreshed = await buildRequest(invalidatedCurrentCredential);
      } catch (refreshError) {
        if (isAbortError(refreshError)) return ABORTED_RESULT;
        throw refreshError;
      }
      try {
        return await dispatchTurn(refreshed.request);
      } catch (refreshError) {
        if (isAuthenticationError(refreshError)) {
          recordApiKeyHelperProviderRejection(cacheKey, refreshed.credential, {
            azureCli,
          });
        }
        throw refreshError;
      }
    }
  };

  const sendMessage = async ({
    allowCustomModelFallback,
    conversationHistory,
    systemMessage,
    callbacks,
    sessionId,
    assistantMessageId,
    routerId,
    maxTokensOverride,
    expectsText,
    expectsProgress,
    modelId,
    isSpecMode: isSpecModeOverride,
    reasoningEffort: reasoningEffortOverride,
    minimizeReasoning,
    persistProviderLock,
    outputFormat,
    extraRequestParams,
    imageControls,
    forcedToolName,
    fallbackCreditToken,
    promptCacheKey,
  }: SendMessageParams): Promise<StreamingResult> => {
    const requestStartTime = Date.now();
    const recordRoutingActivity = createRoutingActivityRecorder(
      deps.platform.createProviderRoutingCacheActivityRecorder
    );
    let providerRequestStartedAt = requestStartTime;
    const outcomeRecorder = new ChatOutcomeRecorder({
      successMetric: Metric.DROID_CHAT_CLIENT_SUCCESS_COUNT,
      failureMetric: Metric.DROID_CHAT_CLIENT_FAILURE_COUNT,
      omitErrorDetailFromLogs: deps.platform.omitErrorDetailFromLogs,
    });

    let providerAttemptCount = 0;
    const attemptedApiProviders = new Set<ApiProvider>();
    const recordUpstreamRequestId = (
      upstreamRequestId: string | undefined
    ): void => {
      outcomeRecorder.setUpstreamRequestId(upstreamRequestId);
    };

    outcomeRecorder.setRequestMetadata({
      sessionId,
      assistantMessageId,
      retried: false,
      providerRotated: false,
    });

    let sentModel: LlmSentModel | undefined;
    try {
      // SessionService.getModel translates Router → an engine-dispatchable
      // built-in or BYOK custom id at the storage boundary.
      const modelCtx = resolveModelContext({
        allowCustomModelFallback,
        modelId,
        isSpecMode: isSpecModeOverride,
        reasoningEffort: reasoningEffortOverride,
        minimizeReasoning,
        forSend: true,
      });
      sentModel = {
        modelId: modelCtx.activeModelId,
        isCustomModel: !!modelCtx.customModel,
      };
      if (
        providerCursorModel !== modelCtx.model ||
        providerCursorSessionId !== sessionId
      ) {
        currentAnthropicProvider = undefined;
        currentChatCompletionsProvider = undefined;
        providerCursorModel = modelCtx.model;
        providerCursorSessionId = sessionId;
      }
      const customOutcomeApiProvider = modelCtx.customModel
        ? `${modelCtx.apiModelProvider ?? modelCtx.provider}_byok`
        : undefined;
      outcomeRecorder.setByok(modelCtx.customModel?.provider);
      const recordProviderAttempt = (apiProvider?: ApiProvider): void => {
        providerRequestStartedAt = Date.now();
        providerAttemptCount += 1;
        const outcomeApiProvider = apiProvider ?? customOutcomeApiProvider;
        if (outcomeApiProvider) {
          outcomeRecorder.setApiProvider(outcomeApiProvider);
        }
        if (apiProvider) {
          attemptedApiProviders.add(apiProvider);
        }
        outcomeRecorder.setRequestMetadata({
          sessionId,
          assistantMessageId,
          retried: providerAttemptCount > 1,
          providerRotated: attemptedApiProviders.size > 1,
        });
      };
      if (modelCtx.modelFallback) {
        logInfo('[LLM] Model fallback applied', {
          modelId: loggableModelRef(modelCtx.modelFallback.previousModelId),
          fallbackModelId: modelCtx.modelFallback.fallbackModelId,
        });
        applyModelFallback(deps.session, modelCtx.modelFallback, {
          isSpecMode: modelCtx.isSpecMode,
          persistNotice: deps.getRetryStrategy() === RetryStrategy.Interactive,
        });
      }

      outcomeRecorder.setModelId(
        (modelCtx.config?.id ?? modelCtx.model) as ModelID
      );

      // BYOK turns never reach the managed proxy's usage gating, so hosts
      // that enforce org credit limits admit or block the turn here instead.
      if (modelCtx.customModel) {
        // Providers echo rejected credentials in error text, and a user's own
        // key or gateway token rarely matches a known secret format.
        registerSecretValue(modelCtx.customModel.apiKey);
        for (const [name, value] of Object.entries(
          modelCtx.customModel.extraHeaders ?? {}
        )) {
          if (!NON_CREDENTIAL_HEADER_NAMES.has(name.toLowerCase()))
            registerSecretValue(value);
        }
        await deps.platform.assertCustomModelUsageAllowed();
      }

      const { route, execution } = getProviderExecution(modelCtx);
      // Mandatory initialization gate: every transport route reaches this
      // before request-specific work and before its provider TTFT timer starts.
      const initAbortController = new AbortController();
      abortControllerRef.current = initAbortController;
      applyPendingAbort(initAbortController);
      const hasCustomCredentials = !!(
        modelCtx.customModel?.apiKeyHelper || modelCtx.customModel?.bedrock
      );
      const initOutcome = await trackAuthentication(
        initModelForSend(
          modelCtx,
          route,
          execution,
          initAbortController.signal
        ),
        hasCustomCredentials ? callbacks.onAuthenticationChange : undefined
      ).then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error })
      );
      if (abortControllerRef.current === initAbortController) {
        abortControllerRef.current = null;
      }
      if (!initOutcome.ok) {
        if (!isAbortError(initOutcome.error)) throw initOutcome.error;
        const abortedResult: StreamingResult = {
          content: '',
          toolUses: [],
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
            thinkingTokens: 0,
          },
          wasAborted: true,
        };
        outcomeRecorder.recordSuccess();
        callbacks.onStreamingComplete(abortedResult, true);
        return abortedResult;
      }

      // Keep logging, metrics and provider dispatch on one request-scoped
      // catalog. A later send resolves again, including newly loaded tools.
      // Keyed on the requested model, as the caller's system message is, so
      // one request never pairs a pinned prefix half with a rebuilt one.
      const turnTools = await resolveTurnTools(
        deps,
        sessionId,
        outputFormat,
        modelId ?? modelCtx.model,
        callbacks.onToolCatalogResolved,
        modelCtx.customModel !== null &&
          getLeasedCredentialProvider(modelCtx.customModel)
            ?.nativeApiProvider !== undefined
      );
      const effectiveMaxTokensOverride = resolveMaxTokensWithReasoningHeadroom({
        maxTokensOverride,
        expectsText,
        reasoningEffort: modelCtx.reasoningEffort,
        isCustomModel: modelCtx.customModel !== null,
        ceiling: boundOutputCeilingByCustomWindow(
          modelCtx.capabilities.maxOutputTokens(modelCtx.reasoningEffort),
          modelCtx.customModel
        ),
      });

      logInfo('[LLM] sendMessage', {
        length: conversationHistory.length,
        count: turnTools.tools.length,
        modelId: modelCtx.model,
        isSpecMode: modelCtx.isSpecMode,
        reasoningEffort: modelCtx.reasoningEffort,
        ...(effectiveMaxTokensOverride !== undefined
          ? { maxTokensOverride: effectiveMaxTokensOverride }
          : {}),
      });

      // Only a system prompt that carried the personal block hands it on;
      // one-shot prompts written for a single task never had it.
      const systemPromptField = SYSTEM_PROMPT_FIELD_BY_ROUTE[route];
      const extraArgs = modelCtx.customModel?.extraArgs;
      const personalInstructions =
        systemPromptField &&
        extraArgs &&
        Object.hasOwn(extraArgs, systemPromptField)
          ? systemMessage.find((block) =>
              deps.platform.isPersonalInstructionsBlock?.(block.text)
            )?.text
          : undefined;
      const turnHistory = personalInstructions
        ? withPersonalInstructionsInFirstTurn(
            conversationHistory,
            personalInstructions
          )
        : conversationHistory;

      // Built-in routing and customer endpoints can differ in image support.
      const imagePreparedHistory = !modelCtx.capabilities.supportsImages
        ? stripImagesFromConversation(turnHistory)
        : turnHistory;
      const modelPdfsDisabled = modelCtx.config?.pdf === false;
      const preparedHistory = modelPdfsDisabled
        ? downgradePdfDocumentsToText(imagePreparedHistory)
        : imagePreparedHistory;

      // Sanitize broken Unicode surrogate pairs before sending to providers.
      // Tool outputs (file reads, command output) can contain lone surrogates
      // that produce invalid JSON when serialized, causing 400s from Anthropic/Vertex.
      const sanitizedHistory =
        deps.platform.sanitizeDeepToWellFormed(preparedHistory);
      const sanitizedSystemMessage =
        deps.platform.sanitizeDeepToWellFormed(systemMessage);

      // Pass all resolved values to provider functions
      const request: ProviderMessageParams = {
        conversationHistory: sanitizedHistory,
        systemMessage: sanitizedSystemMessage,
        callbacks,
        sessionId,
        assistantMessageId,
        routerId,
        recordProviderAttempt,
        recordUpstreamRequestId,
        recordRequestDiagnostics: (getDiagnostics) =>
          outcomeRecorder.setRequestDiagnostics(getDiagnostics),
        maxTokensOverride: effectiveMaxTokensOverride,
        expectsText,
        expectsProgress,
        persistProviderLock,
        outputFormat,
        extraRequestParams,
        imageControls,
        forcedToolName,
        fallbackCreditToken,
        promptCacheKey,
        ...bindModelToSession(modelCtx, sessionId, deps.platform),
      };
      const dispatchTurn = (
        req: ProviderMessageParams
      ): Promise<SendApiProviderMessageResult> => {
        const sent = runWithLimiter(deps.requestLimiter, () =>
          execution.send(req, turnTools)
        );
        // Each attempt reports its usage only as it ends, so a host that
        // waits for the reports before it exits or closes the session has to
        // wait for the send itself, queued or between attempts included.
        if (req.customModel) {
          deps.platform.trackCustomModelUsage?.(sent, req.sessionId);
        }
        return sent;
      };
      const leasedCredentialProvider = getLeasedCredentialProvider(
        modelCtx.customModel
      );
      const {
        toolUses,
        finalStreamingContent,
        usage,
        toolInputBuffers,
        openaiMessageId,
        openaiPhase,
        openaiEncryptedContent,
        openaiReasoningId,
        openaiReasoningSummary,
        upstreamResponseId,
        toolCallSignatures,
        chatCompletionReasoningField,
        chatCompletionReasoningContent,
        geminiNativeContent,
        contentBlocks,
        wasAborted,
        thinkingContent,
        thinkingSignature,
        usedApiProvider,
        chatCacheSampleEligible,
        requestTransport,
        requestMode,
        usedTransportFallback,
        stopReason,
        stopDetails,
        tokenLogprobs,
        factoryContextPercent,
        openaiMessageStatus,
        openaiResponseStatus,
        ttftMs,
        anthropicStopReason,
        midConversationToolChangesActive,
        upstreamRequestId,
        streamDiagnostics,
        streamAttemptCount,
      } =
        request.customModel && leasedCredentialProvider
          ? await sendWithLeasedCredential({
              request,
              customModel: request.customModel,
              provider: leasedCredentialProvider,
              dispatchTurn,
            })
          : await sendWithApiKeyHelper({
              request,
              customModel: request.customModel,
              dispatchTurn,
            });

      const outcomeApiProvider = usedApiProvider ?? customOutcomeApiProvider;
      if (outcomeApiProvider) {
        outcomeRecorder.setApiProvider(outcomeApiProvider);
      }
      outcomeRecorder.setUpstreamRequestId(upstreamRequestId);
      outcomeRecorder.setUpstreamResponseId(upstreamResponseId);

      Metrics.recordHistogram(
        Metric.CHAT_CLIENT_REQUEST_DURATION,
        (Date.now() - requestStartTime) / 1000,
        {
          ...(outcomeApiProvider ? { apiProvider: outcomeApiProvider } : {}),
          isSpecMode: modelCtx.isSpecMode,
          modelId: modelCtx.model,
          ...(modelCtx.modelSource ? { source: modelCtx.modelSource } : {}),
          ...(deps.platform.messageCallType
            ? { messageCallType: deps.platform.messageCallType }
            : {}),
          reasoningEffort: modelCtx.reasoningEffort,
          requestMode: requestMode ?? 'http',
          transport: requestTransport ?? 'http',
          usedFallback: usedTransportFallback ?? false,
        }
      );

      recordToolSearchMetrics({
        metadata: turnTools.toolSearchMetrics,
        usage,
        recordCacheHitSample:
          route !== ProviderRoute.OpenAIChat ||
          chatCacheSampleEligible === true,
        modelCtx,
        usedApiProvider,
        sessionId,
        assistantMessageId,
        midConversationToolChangesActive,
      });

      // Providers can deliver content moderation as a finish reason on an
      // otherwise-successful stream (e.g. Anthropic `refusal`) rather than
      // an error payload; surface it as the same typed error so consumers
      // don't treat the turn as a successful (typically empty) response.
      if (isContentFilterResult({ wasAborted, stopReason })) {
        const refusalCategory = stopDetails?.category;
        const refusalExplanation = stopDetails?.explanation;
        // Tag the failure metric/Sentry tag so refusal dashboards group by
        // classifier (anti-distillation vs cyber vs bio).
        outcomeRecorder.setRefusalCategory(refusalCategory);
        logWarn('[LLM] Stream completed with content-filter stop reason', {
          modelId: modelCtx.config?.id ?? modelCtx.model,
          apiProvider: outcomeApiProvider,
          sessionId,
          refusalCategory,
          refusalExplanation,
          upstreamRequestId,
          upstreamResponseId,
        });
        throw new LLMContentModerationError({
          refusalCategory,
          refusalExplanation,
          recommendedModel: stopDetails?.recommendedModel,
          creditToken: stopDetails?.creditToken,
          hasPrefillClaim: stopDetails?.hasPrefillClaim,
          attemptedModels: collectAttemptedModels(contentBlocks),
          apiProvider: outcomeApiProvider,
          upstreamRequestId,
          upstreamResponseId,
        });
      }

      // Parse accumulated tool inputs after streaming is complete
      toolUses.forEach((toolUse, index) => {
        if (!toolUse) {
          return;
        }

        const rawToolInput = toolInputBuffers[index];
        if (!rawToolInput) {
          return;
        }

        const isFreeformTool =
          toolUse.name === TOOL_LLM_ID_APPLY_PATCH ||
          ((route === ProviderRoute.OpenAIResponses ||
            route === ProviderRoute.E2EMock) &&
            isOpenAICustomToolName(toolUse.name, usedApiProvider));
        if (isFreeformTool) {
          toolUse.input = toCustomToolInput(toolUse.name, rawToolInput);
          logInfo('[LLM] Preserved raw custom tool input', {
            toolName: toolUse.name,
            length: rawToolInput.length,
          });
          return;
        }

        const parsed = parseToolInputJson(rawToolInput);
        if (parsed.success) {
          toolUse.input = parsed.input;
          return;
        }
        // Truncated or malformed arguments. Keep a placeholder input so the
        // tool_use still pairs with a tool_result, and mark the call so the
        // executor settles it as an error instead of running it.
        logWarn('[LLM] Failed to parse tool input JSON', {
          toolName: toolUse.name,
          apiProvider: outcomeApiProvider,
          reason: stopReason,
          length: rawToolInput.length,
          errorName:
            parsed.error instanceof Error ? parsed.error.name : undefined,
        });
        toolUse.input = {};
        toolUse.inputParseFailure = {
          kind: parsed.kind,
          length: rawToolInput.length,
        };
      });

      const validToolUses = toolUses.flatMap((tool, index) => {
        if (!tool) return [];
        const signature = toolCallSignatures?.[index];
        return [signature ? { ...tool, thoughtSignature: signature } : tool];
      });

      const canonicalOutput = canonicalizeJsonRenderInStreamingOutput({
        content: finalStreamingContent,
        contentBlocks,
      });

      const result: StreamingResult = {
        content: canonicalOutput.content,
        toolUses: validToolUses,
        usage,
        wasAborted,
        openaiMessageId,
        openaiPhase,
        openaiEncryptedContent,
        openaiReasoningId,
        openaiReasoningSummary,
        thinkingContent,
        thinkingSignature,
        chatCompletionReasoningField,
        chatCompletionReasoningContent,
        geminiNativeContent,
        contentBlocks: canonicalOutput.contentBlocks,
        stopReason,
        stopDetails,
        tokenLogprobs,
        factoryContextPercent,
        openaiMessageStatus,
        openaiResponseStatus,
        anthropicStopReason,
        usedApiProvider,
        upstreamRequestId,
        upstreamResponseId,
        streamDiagnostics,
        streamAttemptCount,
      };

      recordRoutingActivity({
        modelContext: modelCtx,
        startedAt: providerRequestStartedAt,
        systemMessage: sanitizedSystemMessage,
        result,
      });

      // Usage is committed per provider attempt in `withSendMessageRetry`.
      if (!wasAborted && ttftMs !== undefined) {
        deps.session.recordTimeToFirstToken?.(ttftMs);
      }

      outcomeRecorder.recordSuccess();
      callbacks.onStreamingComplete(result, wasAborted);
      return result;
    } catch (error) {
      // Abort errors are user-initiated cancellations, not true provider failures.
      // Skip recording a failure metric to avoid misleading "notYetSet" provider
      // entries (the provider may not have been resolved before the abort fired).
      if (!isAbortError(error)) {
        outcomeRecorder.recordFailure(error);
      }
      if (error instanceof Error) {
        // The fallback above can make this differ from the model the caller
        // asked for, and the session can move on while the request is pending.
        if (sentModel) LLMError.withSentModel(error, sentModel);
        // Custom (BYOK) endpoints can return any body, so only a Factory
        // model's rejection speaks for the org policy.
        if (
          sentModel?.isCustomModel === false &&
          getReasoningEffortPolicyRejectionMessage(error) !== undefined
        ) {
          deps.platform.onReasoningEffortPolicyRejection?.();
        }
        callbacks.onStreamingError(error);
        throw error;
      }
      callbacks.onStreamingError(Error('Unknown streaming error'));
      throw new MetaError('Unknown streaming error');
    } finally {
      abortControllerRef.current = null;
      pendingAbort = false;
    }
  };

  const createSystemMessage = async (
    sessionId?: string | null,
    options?: RequestPrefixPinOptions
  ): Promise<(TextBlock & CacheLabel)[]> => {
    const { provider, config, model } = resolveModelContext();
    const pinModelId =
      options?.prefixPinModelId === undefined
        ? model
        : options.prefixPinModelId;
    const pinned =
      pinModelId === null ? undefined : deps.getRequestPrefixPin?.(pinModelId);
    if (pinned) {
      return pinned.systemMessage;
    }
    const [selectedTools, personalInstructions] = await Promise.all([
      resolveToolDescriptors(deps, sessionId),
      deps.getPersonalInstructions(sessionId),
    ]);
    return deps.platform.buildSystemMessageBlocks({
      modelId: config?.id ?? model,
      modelProvider: provider,
      tools: selectedTools.map(
        (descriptor) => descriptor.spec as Anthropic.Tool
      ),
      systemPromptOverride: deps.getSystemPromptOverride(),
      outputStylePrompt: deps.getOutputStylePrompt(),
      personalInstructions,
    });
  };

  const clearPendingAbort = () => {
    pendingAbort = false;
  };

  const dispose = () => {
    activeModelInit?.entry.controller.abort();
    activeModelInit = undefined;
    if (!deps.session.getResponsesWsSession) {
      llmClientsRef.current.openaiResponsesWs?.close();
    }
    llmClientsRef.current.openaiResponsesWs = null;
  };

  return {
    sendMessage,
    initModel,
    abortStreaming,
    dispose,
    clearPendingAbort,
    prepareMessagesWithCaching,
    createSystemMessage,
    getAllTools: (
      sessionId?: string | null,
      outputFormat?: SendMessageParams['outputFormat'],
      options?: RequestPrefixPinOptions
    ) =>
      resolveTurnTools(
        deps,
        sessionId,
        outputFormat,
        options?.prefixPinModelId === undefined
          ? deps.getRequestPrefixPin
            ? resolveModelContext().model
            : undefined
          : (options.prefixPinModelId ?? undefined)
      ),
    get isInitialized() {
      return (
        !!llmClientsRef.current.anthropic ||
        !!llmClientsRef.current.openai ||
        !!llmClientsRef.current.bedrock ||
        !!llmClientsRef.current.bedrockConverse ||
        !!llmClientsRef.current.bedrockOpenAI ||
        !!llmClientsRef.current.openaiResponsesWs
      );
    },
  };
}

/**
 * Run a one-shot text completion against an existing {@link SendMessageClient}.
 *
 * Synthesizes a single-message conversation, accumulates `onTextDelta`
 * chunks, and resolves with the assistant text when the turn completes.
 * Errors and aborts are surfaced through the same callbacks the streaming
 * hook uses, so retry/rotation/error mapping behavior is identical to the
 * main chat flow.
 *
 * Cache writes are opt-in. A one-shot payload is normally sent exactly
 * once, so an Anthropic cache breakpoint on it pays the write premium with
 * nothing ever reading the entry back; the user message is sent as-is unless
 * `cacheUserContent` is set, and the system block gets a breakpoint only
 * with `cacheSystemPrompt`.
 */
export async function sendCompletion(
  client: SendMessageClient,
  {
    systemPrompt,
    userContent,
    abortSignal,
    cacheUserContent,
    cacheSystemPrompt,
    onFirstChunk,
    ...rest
  }: SendCompletionParams
): Promise<SendCompletionResult> {
  const abortedCompletion = (content: string): SendCompletionResult => ({
    content,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      thinkingTokens: 0,
    },
  });
  if (abortSignal?.aborted) return abortedCompletion('');
  // Build a complete `FactoryDroidMessage` for the synthesized one-shot
  // user turn. Skipping the `id`/`createdAt`/`updatedAt` fields would
  // technically work today (downstream code only inspects role + content),
  // but it leaves message-preparation log entries ambiguous and risks
  // breaking the sessionV2 schema's invariants if a future caller starts
  // relying on them.
  const now = Date.now();
  const userMessage: FactoryDroidMessage = {
    id: `${ONESHOT_USER_MESSAGE_ID_PREFIX}${now}`,
    role: MessageRole.User,
    content: [{ type: MessageContentBlockType.Text, text: userContent }],
    createdAt: now,
    updatedAt: now,
  };
  // `prepareMessagesWithCaching` exists to sanitize real conversation
  // histories and place cache breakpoints; for a freshly synthesized
  // single text message its only observable effect is the breakpoint, so
  // the default path passes the message through untouched.
  const conversationHistory = cacheUserContent
    ? client.prepareMessagesWithCaching([userMessage], {
        sessionId: rest.sessionId,
        modelId: rest.modelId,
      })
    : [userMessage];
  const systemMessage: TextBlock[] = [
    {
      type: MessageContentBlockType.Text,
      text: systemPrompt,
      ...(cacheSystemPrompt ? { cache_control: ONE_HOUR_CACHE_CONTROL } : {}),
    },
  ];
  let accumulated = '';
  let sawChunk = false;
  const noteChunk = () => {
    if (sawChunk) return;
    sawChunk = true;
    onFirstChunk?.();
  };
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<SendCompletionResult>((resolve, reject) => {
      // Some abort paths end the send without reaching either streaming
      // callback, so the abort itself settles the completion with the text
      // received so far.
      onAbort = () => {
        client.abortStreaming();
        resolve(abortedCompletion(accumulated));
      };
      abortSignal?.addEventListener('abort', onAbort, { once: true });
      void client
        .sendMessage({
          ...rest,
          conversationHistory,
          systemMessage,
          // One-shot completions need assistant text: floor the reasoning
          // effort so thinking cannot starve the output cap (an explicit
          // caller effort wins inside `resolveModelContext`), and treat
          // text-less streams as retryable empty-response errors instead of
          // successful empty turns.
          minimizeReasoning: true,
          expectsText: true,
          assistantMessageId: `${ONESHOT_ASSISTANT_MESSAGE_ID_PREFIX}${now}`,
          callbacks: {
            onRequestStream: () => {},
            // A retry replaces the failed attempt's output, so text from
            // earlier attempts must not reach an aborted completion, including
            // an abort during the retry backoff before the next attempt begins.
            beginProviderRequestAttempt: () => {
              accumulated = '';
              return undefined;
            },
            onProviderRequestAttemptComplete: (error) => {
              // An abort can also settle the attempt with an error; the abort
              // handler keeps that attempt's partial text.
              if (error !== undefined && !abortSignal?.aborted) {
                accumulated = '';
              }
            },
            onTextDelta: (_blockIndex, chunk) => {
              accumulated += chunk;
              noteChunk();
            },
            ...(onFirstChunk && {
              onThinking: noteChunk,
              onThinkingDelta: noteChunk,
              onRedactedThinkingBlock: noteChunk,
              onEncryptedThinking: noteChunk,
            }),
            onStreamingComplete: (result) => {
              resolve({
                content: result.content || accumulated,
                usage: result.usage,
                tokenLogprobs: result.tokenLogprobs,
                stopReason: result.stopReason,
              });
            },
            onStreamingError: (err) => reject(err),
          },
        })
        .catch(reject);
    });
  } finally {
    if (onAbort) abortSignal?.removeEventListener('abort', onAbort);
  }
}

/**
 * One-shot image-generation completion. Mirrors {@link sendCompletion} but
 * targets an image-generation model and collects every model-generated image
 * block via `onImageBlock`. The provider-specific request shape (Gemini
 * `responseModalities` / OpenAI Images API) is selected automatically inside
 * `sendMessage` for image-registry models, so callers only pass the image
 * model id, a prompt, and any images to edit or take as reference.
 * `expectsText` is false because image-only turns legitimately emit no
 * assistant text.
 */
export async function sendImageCompletion(
  client: SendMessageClient,
  {
    systemPrompt,
    userContent,
    abortSignal,
    inputImages,
    ...rest
  }: SendImageCompletionParams
): Promise<SendImageCompletionResult> {
  if (abortSignal?.aborted) return { content: '', images: [] };
  const now = Date.now();
  const userMessage: FactoryDroidMessage = {
    id: `${ONESHOT_USER_MESSAGE_ID_PREFIX}${now}`,
    role: MessageRole.User,
    // Prompt first: both provider paths treat the leading text as the
    // instruction and the trailing images as what it applies to.
    content: [
      { type: MessageContentBlockType.Text, text: userContent },
      ...(inputImages ?? []),
    ],
    createdAt: now,
    updatedAt: now,
  };
  const conversationHistory = client.prepareMessagesWithCaching([userMessage], {
    sessionId: rest.sessionId,
    modelId: rest.modelId,
  });
  const systemMessage: TextBlock[] = [
    { type: MessageContentBlockType.Text, text: systemPrompt },
  ];
  const images: GeneratedImage[] = [];
  let accumulated = '';
  const onAbort = () => client.abortStreaming();
  abortSignal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await new Promise<SendImageCompletionResult>((resolve, reject) => {
      void client
        .sendMessage({
          ...rest,
          conversationHistory,
          systemMessage,
          expectsText: false,
          allowCustomModelFallback: false,
          assistantMessageId: `${ONESHOT_ASSISTANT_MESSAGE_ID_PREFIX}${now}`,
          callbacks: {
            onRequestStream: () => {},
            onTextDelta: (_blockIndex, chunk) => {
              accumulated += chunk;
            },
            onImageBlock: (_blockIndex, image) => {
              images.push(image);
            },
            onStreamingComplete: (result) => {
              resolve({ content: result.content || accumulated, images });
            },
            onStreamingError: (err) => reject(err),
          },
        })
        .catch(reject);
    });
  } finally {
    abortSignal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Run a one-shot completion over an already-prepared conversation prefix.
 *
 * The caller supplies the exact `systemMessage` + `preparedHistory` (with its
 * `cache_control` breakpoints already placed) that a prior chat turn sent, so
 * the provider serves the whole prefix from its warm prompt cache (a cheap
 * cache READ). Only `instruction` is appended, as a single trailing user turn
 * that is intentionally left uncached (no new breakpoint), so it is billed as
 * fresh input while the dominant conversation prefix is not re-created.
 *
 * Unlike {@link sendCompletion}, this deliberately does NOT call
 * `prepareMessagesWithCaching`: re-preparing would re-derive breakpoints over
 * the appended turn and risk shifting the prefix, breaking byte-identity with
 * the chat request and forcing a full cache re-create. The tools sent are
 * whatever the `client` resolves for the turn, so callers that need the prefix
 * to match must build the client with the same tools the chat turn used.
 */
export async function sendCompletionOverPrefix(
  client: SendMessageClient,
  {
    systemMessage,
    preparedHistory,
    instruction,
    ...rest
  }: SendCompletionOverPrefixParams
): Promise<SendCompletionResult> {
  const now = Date.now();
  const instructionMessage: FactoryDroidMessageWithCaching = {
    id: `${ONESHOT_USER_MESSAGE_ID_PREFIX}${now}`,
    role: MessageRole.User,
    // LLM-only, so the hosted media budget keeps the warmed turn's protection.
    visibility: MessageVisibility.LLMOnly,
    content: [{ type: MessageContentBlockType.Text, text: instruction }],
    createdAt: now,
    updatedAt: now,
  };
  const conversationHistory: FactoryDroidMessageWithCaching[] = [
    ...preparedHistory,
    instructionMessage,
  ];
  let accumulated = '';
  return new Promise<SendCompletionResult>((resolve, reject) => {
    void client
      .sendMessage({
        ...rest,
        conversationHistory,
        systemMessage,
        // Same one-shot posture as sendCompletion: floor reasoning so it can't
        // starve the answer cap, and treat text-less streams as retryable
        // empty responses rather than successful empty turns.
        minimizeReasoning: true,
        expectsText: true,
        assistantMessageId: `${ONESHOT_ASSISTANT_MESSAGE_ID_PREFIX}${now}`,
        callbacks: {
          onRequestStream: () => {},
          onTextDelta: (_blockIndex, chunk) => {
            accumulated += chunk;
          },
          onStreamingComplete: (result) => {
            resolve({
              content: result.content || accumulated,
              tokenLogprobs: result.tokenLogprobs,
              usage: result.usage,
              stopReason: result.stopReason,
            });
          },
          onStreamingError: (err) => reject(err),
        },
      })
      .catch(reject);
  });
}

const PROMPT_CACHE_REFRESH_NOT_SENT: SendPromptCacheRefreshResult = {
  completed: false,
  usage: {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    thinkingTokens: 0,
  },
};

/**
 * Replays an already-prepared Anthropic request prefix exactly as the chat turn
 * sent it, at the turn's effort, and discards the generated token. The cache
 * read restarts the entry's TTL. The thinking configuration and effort are
 * rendered into the cached prompt, so any other value would miss the entry
 * and write a parallel one. The output cap is not part of the cache key.
 *
 * Anthropic's streaming API requires at least one output token, while the
 * shared send path always streams, so this uses the smallest valid output
 * budget instead of a non-portable `max_tokens: 0` request.
 */
export async function sendPromptCacheRefresh(
  client: SendMessageClient,
  {
    systemMessage,
    preparedHistory,
    abortSignal,
    ...rest
  }: SendPromptCacheRefreshParams
): Promise<SendPromptCacheRefreshResult> {
  if (abortSignal?.aborted) return PROMPT_CACHE_REFRESH_NOT_SENT;
  const onAbort = () => client.abortStreaming();
  abortSignal?.addEventListener('abort', onAbort, { once: true });
  try {
    const result = await client.sendMessage({
      ...rest,
      conversationHistory: preparedHistory,
      systemMessage,
      maxTokensOverride: 1,
      expectsText: false,
      expectsProgress: false,
      assistantMessageId: `prompt-cache-refresh-${Date.now()}`,
      callbacks: {
        onRequestStream: () => {},
        onStreamingComplete: () => {},
        onStreamingError: () => {},
      },
    });
    return { completed: !result.wasAborted, usage: result.usage };
  } finally {
    abortSignal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Writes a one-hour cache entry for a prefix a turn cached for five minutes,
 * so the session's next request still reads it after a longer idle gap.
 * Reading a live five-minute entry through a one-hour breakpoint only restarts
 * its five minutes, so the new entry must end on bytes no entry holds yet: the
 * turn's reply, which the next request repeats right after the prefix the turn
 * sent. A stand-in for the message that follows the reply completes the
 * request: results for the reply's tool calls, or a user message. It sits past
 * every breakpoint, so whatever the next request sends there still reads the
 * entry. Not completed when preparation drops the reply, since the entry would
 * then end where the turn's own entry already does.
 */
export async function sendPromptCachePromotion(
  client: SendMessageClient,
  { preparedHistory, reply, ...rest }: SendPromptCachePromotionParams
): Promise<SendPromptCacheRefreshResult> {
  const now = Date.now();
  const toolUseIds = reply.content.flatMap((block) =>
    block.type === MessageContentBlockType.ToolUse ? [block.id] : []
  );
  const standIn: FactoryDroidMessage = {
    id: `prompt-cache-promotion-${now}`,
    createdAt: now,
    updatedAt: now,
    ...(toolUseIds.length > 0
      ? {
          role: MessageRole.Tool,
          content: toolUseIds.map((toolUseId) => ({
            type: MessageContentBlockType.ToolResult,
            toolUseId,
            content: '.',
          })),
        }
      : {
          role: MessageRole.User,
          content: [{ type: MessageContentBlockType.Text, text: '.' }],
        }),
  };
  const promoted = moveTailBreakpointBeforeFinalMessage(
    client.prepareMessagesWithCaching([...preparedHistory, reply, standIn], {
      sessionId: rest.sessionId ?? undefined,
      modelId: rest.modelId,
      oneHourConversationCache: true,
    })
  );
  if (!promoted || promoted.at(-2)?.id !== reply.id) {
    return PROMPT_CACHE_REFRESH_NOT_SENT;
  }
  return sendPromptCacheRefresh(client, {
    ...rest,
    preparedHistory: promoted,
  });
}
