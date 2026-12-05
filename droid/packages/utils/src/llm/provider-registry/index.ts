/**
 * Centralized inference-provider registry.
 *
 * Owns provider-specific OpenAI-style request behavior and mechanics:
 * Responses field support, reasoning effort value rewrites,
 * disabled-reasoning coercions, and thinking toggle wire params.
 *
 * Keep `model-registry` as the source of truth for model availability and
 * capabilities, including per-model provider config consumed by this file.
 */
import {
  ApiProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';

import { PROVIDER_PUBLIC_BASE_URLS } from '../constants';
import {
  CUSTOM_ENDPOINT_PROMPT_CACHE,
  INFERENCE_PROVIDER_CONFIGS,
} from './constants';

import type {
  ByokModelProfile,
  ChatCompletionRequestConfig,
  LLMModelConfig,
  ProviderPublicBaseUrls,
  ResponsesWebSocketApiProvider,
  ProviderRegionalPricing,
} from '../types';
import type {
  InferenceProviderConfig,
  ProviderChatCompletionsConfig,
  ProviderPromptCacheConfig,
  ProviderThinkingBudget,
  ProviderThinkingOptInParam,
  PromptCacheTtl,
} from './types';
import type { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import type { CacheLabel } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * The public base URL `apiProvider` serves `wireProvider` from, or undefined
 * when it exposes no such endpoint (see `PROVIDER_PUBLIC_BASE_URLS`).
 */
export function getProviderPublicBaseUrl(
  apiProvider: ApiProvider,
  wireProvider: ModelProvider
): string | undefined {
  const publicBaseUrls: ProviderPublicBaseUrls = PROVIDER_PUBLIC_BASE_URLS;
  return publicBaseUrls[apiProvider]?.[wireProvider];
}

function getInferenceProviderConfig(
  apiProvider: unknown
): InferenceProviderConfig | undefined {
  if (typeof apiProvider !== 'string') return undefined;
  const configs: Partial<Record<string, InferenceProviderConfig>> =
    INFERENCE_PROVIDER_CONFIGS;
  return configs[apiProvider];
}

/**
 * The provider serving a custom model's `baseUrl`: a host under one of its
 * `customEndpointDomains`.
 */
export function resolveCustomEndpointApiProvider(
  baseUrl: string | undefined
): ApiProvider | undefined {
  if (!baseUrl || !URL.canParse(baseUrl)) return undefined;
  // An absolute DNS name (`api.fireworks.ai.`) names the same host.
  const hostname = new URL(baseUrl).hostname.replace(/\.+$/, '');
  return Object.values(ApiProvider).find((apiProvider) =>
    getInferenceProviderConfig(apiProvider)?.customEndpointDomains?.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
    )
  );
}

/** Verified geography prices, not routing availability or residency policy. */
export function getProviderRegionalPricing(
  apiProvider: ApiProvider
): ProviderRegionalPricing | undefined {
  return getInferenceProviderConfig(apiProvider)?.regionalPricing;
}

/**
 * Whether freeform tools go to this provider as Responses custom tools. The
 * default OpenAI/BYOK route (`undefined`) supports them.
 */
export function supportsResponsesCustomTools(
  apiProvider: ApiProvider | string | undefined
): boolean {
  return (
    getInferenceProviderConfig(apiProvider)?.responses?.supportsCustomTools ??
    true
  );
}

/** `undefined` is a custom model's own endpoint, which has no ApiProvider. */
function getPromptCacheConfig(
  apiProvider: ApiProvider | undefined,
  wireProvider: ModelProvider
): ProviderPromptCacheConfig | undefined {
  const routes =
    apiProvider === undefined
      ? CUSTOM_ENDPOINT_PROMPT_CACHE
      : getInferenceProviderConfig(apiProvider)?.promptCache;
  return routes?.[wireProvider];
}

/** Unknown TTLs use the route's standard TTL. */
function resolvePromptCacheTtl(
  config: ProviderPromptCacheConfig,
  selectedTtl: string | undefined
): PromptCacheTtl {
  if (selectedTtl !== undefined) {
    const ms = config.ttlOverrides?.[selectedTtl];
    if (typeof ms === 'number') return { ttl: selectedTtl, ms };
  }
  return config.defaultTtl;
}

/** Whether sessions can reuse prompt prefixes on this provider/protocol route. */
export function providerSupportsCrossSessionPromptCache(
  apiProvider: ApiProvider,
  wireProvider: ModelProvider
): boolean {
  return getPromptCacheConfig(apiProvider, wireProvider)?.crossSession === true;
}

/** Whether the provider supports the OpenAI Responses WebSocket transport. */
export function supportsProviderResponsesWebSocket(
  apiProvider: unknown
): apiProvider is ResponsesWebSocketApiProvider {
  return (
    getInferenceProviderConfig(apiProvider)?.responses?.supportsWebSocket ===
    true
  );
}

/** Whether a managed pre-stream rejection is safe to replay over HTTP. */
export function shouldFallbackProviderResponsesWebSocketToHttp({
  apiProvider,
  status,
  code,
  message,
}: {
  apiProvider: unknown;
  status: unknown;
  code: unknown;
  message: unknown;
}): boolean {
  if (typeof status !== 'number' || typeof code !== 'string') return false;
  return (
    getInferenceProviderConfig(
      apiProvider
    )?.responses?.webSocketHttpFallbacks?.some(
      (fallback) =>
        fallback.status === status &&
        fallback.code === code &&
        (fallback.message === undefined || fallback.message === message)
    ) === true
  );
}

/**
 * Routing affinity lifetime for an already successful cache-producing request.
 * This is not permission to send a TTL: model/API support still belongs to the
 * request shaper. Routes without cross-session reuse get no hold.
 */
export function getCrossSessionPromptCacheTtl(
  apiProvider: ApiProvider,
  wireProvider: ModelProvider,
  selectedTtl?: string
): PromptCacheTtl | undefined {
  const config = getPromptCacheConfig(apiProvider, wireProvider);
  return config?.crossSession
    ? resolvePromptCacheTtl(config, selectedTtl)
    : undefined;
}

/**
 * How long the route keeps a request's prefix: the longest lifetime its
 * blocks' breakpoints select. `apiProvider` is undefined for a custom model's
 * own endpoint. A route with no documented lifetime returns undefined.
 */
export function getRequestPromptCacheTtl(
  apiProvider: ApiProvider | undefined,
  wireProvider: ModelProvider,
  blocks: readonly CacheLabel[]
): PromptCacheTtl | undefined {
  const config = getPromptCacheConfig(apiProvider, wireProvider);
  if (!config) return undefined;
  let selected = config.defaultTtl;
  for (const block of blocks) {
    const candidate = resolvePromptCacheTtl(config, block.cache_control?.ttl);
    if (candidate.ms > selected.ms) selected = candidate;
  }
  return selected;
}

/** Removes request fields unsupported by an OpenAI-compatible provider. */
export function stripUnsupportedResponsesRequestFields(
  apiProvider: ApiProvider,
  body: Record<string, unknown>
): Record<string, unknown> {
  const unsupportedFields =
    getInferenceProviderConfig(apiProvider)?.responses
      ?.unsupportedRequestFields;
  if (!unsupportedFields?.some((field) => field in body)) return body;

  const result = { ...body };
  for (const field of unsupportedFields) delete result[field];
  return result;
}

function getProviderChatCompletionsConfig(
  apiProvider: ApiProvider | null | undefined
): ProviderChatCompletionsConfig | undefined {
  if (!apiProvider) return undefined;
  return getInferenceProviderConfig(apiProvider)?.chatCompletions;
}

/** How a custom model's endpoint takes a thinking budget. */
export function getCustomEndpointThinkingBudget(
  baseUrl: string | undefined
): ProviderThinkingBudget | undefined {
  return getProviderChatCompletionsConfig(
    resolveCustomEndpointApiProvider(baseUrl)
  )?.supports?.thinkingBudget;
}

export function providerUsesRegistryModelIds(
  apiProvider: ApiProvider
): boolean {
  return getInferenceProviderConfig(apiProvider)?.usesRegistryModelIds === true;
}

/** Whether every model route needs a live fixture in each eligible region. */
export function providerRequiresModelFixturesByRegion(
  apiProvider: ApiProvider
): boolean {
  return (
    getInferenceProviderConfig(apiProvider)?.modelFixtureCoverage ===
    'per-model-region'
  );
}

export function resolveChatCompletionsRequestConfig({
  apiProvider,
  modelConfig,
  byokProfile,
}: {
  /** Omitted for provider-neutral config, such as message conversion. */
  apiProvider?: ApiProvider | null;
  modelConfig?: Pick<
    LLMModelConfig,
    'apiProviderConfig' | 'chatCompletionRequest'
  >;
  /** A matched custom-endpoint profile, which overrides every other layer. */
  byokProfile?: Pick<ByokModelProfile, 'chatCompletionRequest'>;
}): ChatCompletionRequestConfig | undefined {
  const providerRequest =
    getProviderChatCompletionsConfig(apiProvider)?.request;
  const modelProviderRequest = apiProvider
    ? modelConfig?.apiProviderConfig?.[apiProvider]?.chatCompletions?.request
    : undefined;
  if (!providerRequest && !modelProviderRequest && !byokProfile) {
    return modelConfig?.chatCompletionRequest;
  }
  return {
    ...modelConfig?.chatCompletionRequest,
    ...providerRequest,
    ...modelProviderRequest,
    ...byokProfile?.chatCompletionRequest,
  };
}

type ProviderThinkingMode = 'forced-on' | 'opt-in' | 'reasoning-effort';

function getProviderThinkingMode({
  apiProvider,
  modelConfig,
}: {
  apiProvider: ApiProvider | null | undefined;
  modelConfig?: Pick<LLMModelConfig, 'apiProviderConfig'>;
}): ProviderThinkingMode {
  const thinking = getProviderChatCompletionsConfig(apiProvider)?.thinking;
  if (!thinking) return 'forced-on';
  const modelThinkingMode = apiProvider
    ? modelConfig?.apiProviderConfig?.[apiProvider]?.chatCompletions
        ?.thinkingMode
    : undefined;
  if (modelThinkingMode) return modelThinkingMode;
  return thinking.defaultMode;
}

export function getProviderThinkingOptInParam({
  apiProvider,
  modelConfig,
  forCustomModel = false,
}: {
  apiProvider: ApiProvider | null | undefined;
  modelConfig?: Pick<LLMModelConfig, 'apiProviderConfig'>;
  forCustomModel?: boolean;
}): ProviderThinkingOptInParam | undefined {
  const thinking = getProviderChatCompletionsConfig(apiProvider)?.thinking;

  if (!thinking?.optInParam) return undefined;
  if (forCustomModel) return thinking.optInParam;
  if (getProviderThinkingMode({ apiProvider, modelConfig }) === 'opt-in') {
    return thinking.optInParam;
  }
  return undefined;
}

export function shouldOmitDisabledReasoningParams({
  apiProvider,
  modelConfig,
  reasoningEffort,
}: {
  apiProvider: ApiProvider | null | undefined;
  modelConfig?: Pick<LLMModelConfig, 'apiProviderConfig'>;
  reasoningEffort: ReasoningEffort;
}): boolean {
  if (
    reasoningEffort !== ReasoningEffort.Off &&
    reasoningEffort !== ReasoningEffort.None
  ) {
    return false;
  }
  return getProviderThinkingMode({ apiProvider, modelConfig }) === 'opt-in';
}

export function resolveProviderReasoningEffortValue({
  apiProvider,
  effort,
}: {
  apiProvider: ApiProvider | null | undefined;
  effort: ReasoningEffort;
}): string {
  return (
    getProviderChatCompletionsConfig(apiProvider)?.reasoningEffort
      ?.valueOverrides?.[effort] ?? effort
  );
}

export function supportsProviderReasoningHistory(
  apiProvider: ApiProvider | null | undefined
): boolean {
  return (
    getProviderChatCompletionsConfig(apiProvider)?.supports?.reasoningHistory ??
    true
  );
}

export function supportsProviderAssistantReasoningReplay(
  apiProvider: ApiProvider | null | undefined
): boolean {
  return (
    getProviderChatCompletionsConfig(apiProvider)?.supports
      ?.assistantReasoningReplay ?? true
  );
}

export function coerceProviderReasoningEffort({
  apiProvider,
  modelConfig,
  reasoningEffort,
}: {
  apiProvider: ApiProvider | null | undefined;
  modelConfig?: Pick<LLMModelConfig, 'apiProviderConfig'>;
  reasoningEffort: ReasoningEffort;
}): ReasoningEffort {
  if (getProviderThinkingMode({ apiProvider, modelConfig }) !== 'forced-on') {
    return reasoningEffort;
  }

  const providerModelConfig = apiProvider
    ? modelConfig?.apiProviderConfig?.[apiProvider]?.chatCompletions
    : undefined;
  const coercions = [
    ...(providerModelConfig?.reasoningEffort?.coercions ?? []),
    ...(getProviderChatCompletionsConfig(apiProvider)?.reasoningEffort
      ?.coercions ?? []),
  ];

  for (const coercion of coercions) {
    if (!coercion.from.includes(reasoningEffort)) continue;
    return coercion.to;
  }

  return reasoningEffort;
}
