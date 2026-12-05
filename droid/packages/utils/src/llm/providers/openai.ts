/**
 * OpenAI provider-specific configuration closures.
 */
import {
  FACTORY_OPENAI_ORG_ID,
  OPENAI_PLATFORM_HEADER,
} from '@factory/common/llm';
import {
  ApiProvider,
  type ModelID,
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';

import {
  findClosestModelId,
  resolveConfirmedCustomModelCapabilityId,
  resolveCustomModelCapabilityId,
} from '../model-matching';
import {
  findClosestModelIdFromRegistry,
  getModelRegistryEntry,
} from '../model-registry-accessor';
import { mapToOpenAIEffort } from './reasoning';

import type {
  ApiRequestFn,
  ApiRequestParams,
  ConfigureOpenAIRequestParams,
  ContextLimitsFn,
  OpenAIRequestConfig,
  TokenLimits,
} from '../types';
import type { OpenAIServiceTier } from '@factory/common/llm';
import type { CustomModel } from '@factory/common/settings';

// ============ OPENAI PLATFORM HEADER ============
//
// The constants (OPENAI_PLATFORM_HEADER, FACTORY_OPENAI_ORG_ID) live in
// @factory/common/llm so that lightweight consumers (signal cloud function,
// backend direct OpenAI clients) can attach the header without pulling in
// the full @factory/utils dependency.
//
// The helpers below centralize the decision of *when* to include the header:
//   - Factory proxy path → baked into createProxyHeaders based on api provider
//   - BYOK path → `getOpenAIPlatformHeadersForCustomModel(customModel)`

/**
 * Return the `OpenAI-Platform` header (or an empty object) for a BYOK custom
 * model. Included when the custom model's id matches an OpenAI-provider model
 * in the registry (e.g. a user bringing their own OpenAI key for gpt-5).
 *
 * For Factory-proxied requests, the header is added automatically inside
 * `createProxyHeaders` based on the resolved `proxyApiProvider`.
 */
export function getOpenAIPlatformHeadersForCustomModel(
  customModel: Pick<CustomModel, 'model' | 'baseModelId'> | null | undefined
): Record<string, string> {
  if (!customModel) return {};
  const capabilityId = resolveCustomModelCapabilityId(customModel);
  return capabilityId !== undefined &&
    getModelRegistryEntry(capabilityId)?.provider === ModelProvider.OPENAI
    ? { [OPENAI_PLATFORM_HEADER]: FACTORY_OPENAI_ORG_ID }
    : {};
}

/**
 * Whether a provider is hosted by OpenAI or Azure OpenAI. Use this for
 * platform-specific routing and headers, not to identify every provider that
 * serves OpenAI models.
 */
export function isOpenAIPlatformApiProvider(
  apiProvider: ApiProvider | null | undefined
): apiProvider is ApiProvider.OPENAI | ApiProvider.AZURE_OPENAI {
  return (
    apiProvider === ApiProvider.OPENAI ||
    apiProvider === ApiProvider.AZURE_OPENAI
  );
}

/**
 * Fixed context limits (no dynamic adjustment).
 * Automatically sets defaultCompactionLimit to min(maxInputTokens, 250K) if not provided.
 */
export function fixedLimits(
  limits: TokenLimits | Omit<TokenLimits, 'defaultCompactionLimit'>
): ContextLimitsFn {
  const fullLimits: TokenLimits = {
    ...limits,
    defaultCompactionLimit:
      'defaultCompactionLimit' in limits
        ? limits.defaultCompactionLimit
        : Math.min(limits.maxInputTokens, 250000),
  };
  return () => fullLimits;
}

function isReasoningEffortDisabled(effort: ReasoningEffort): boolean {
  return effort === ReasoningEffort.None || effort === ReasoningEffort.Off;
}

/**
 * Configure OpenAI API request parameters.
 *
 * Options:
 * - parallelToolCalls: Enable/disable parallel tool calls (default true)
 * - extendedCache: Enable extended cache retention (24h)
 * - serviceTier: OpenAI `service_tier` to pin (e.g. 'priority' for fast mode)
 * - verbosity: Response verbosity level
 * - safetyId: Include safety_identifier using userId (GPT-5.2-Codex and later)
 */
export function openaiRequest(opts?: {
  parallelToolCalls?: boolean;
  extendedCache?: boolean;
  serviceTier?: OpenAIServiceTier;
  verbosity?: 'low' | 'medium' | 'high';
  safetyId?: boolean;
}): ApiRequestFn {
  return (ctx): ApiRequestParams => {
    const isReasoning = !isReasoningEffortDisabled(ctx.effort);

    return {
      openai: {
        parallel_tool_calls: opts?.parallelToolCalls ?? true,
        reasoning: isReasoning
          ? { effort: mapToOpenAIEffort(ctx.effort), summary: 'auto' }
          : undefined,
        prompt_cache_key: opts?.extendedCache ? ctx.sessionId : undefined,
        prompt_cache_retention: opts?.extendedCache ? '900' : undefined,
        verbosity: opts?.verbosity,
        service_tier: opts?.serviceTier,
        // Safety identifier must be a stable per-user ID (not session-scoped)
        safety_identifier: opts?.safetyId
          ? (ctx.userId ?? ctx.sessionId)
          : undefined,
      },
    };
  };
}

// ============ OPENAI REQUEST CONFIGURATION ============

/**
 * Configure OpenAI Responses API request parameters.
 * Looks up model-specific config from the registry.
 *
 * This centralizes all OpenAI reasoning/thinking configuration logic.
 */
export function configureOpenAIRequest(
  params: ConfigureOpenAIRequestParams
): OpenAIRequestConfig {
  const {
    modelId,
    reasoningEffort,
    sessionId,
    promptCacheKey,
    promptCacheSessionId = sessionId,
    apiProvider,
    maxOutputTokens,
    modelProvider,
    effectiveModelId,
    baseModelId,
    userId,
    isCustomModel,
  } = params;

  // Capability opt-outs still apply to effort/limits inference. Responses
  // historically used these profiles for wire defaults only; preserve that
  // fallback without considering private execution definitions.
  const registryModelId = isCustomModel
    ? (resolveCustomModelCapabilityId({
        model: modelId,
        baseModelId: baseModelId ?? effectiveModelId,
      }) ??
      (baseModelId === undefined && effectiveModelId === undefined
        ? findClosestModelId(modelId, { includeCapabilityOptOuts: true })
        : undefined))
    : (effectiveModelId ??
      findClosestModelIdFromRegistry(modelId) ??
      (modelId as ModelID));
  const model =
    registryModelId === undefined
      ? undefined
      : getModelRegistryEntry(registryModelId);
  const apiParams = model?.apiRequest?.({
    effort: reasoningEffort,
    sessionId,
    apiProvider,
    userId,
  });
  const openaiConfig = apiParams?.openai ?? {};

  // Use model provider from registry, or fallback to passed-in provider (for custom models)
  const effectiveProvider = model?.provider ?? modelProvider;

  const isReasoningDisabled = isReasoningEffortDisabled(reasoningEffort);
  const isNonReasoningMode =
    isReasoningDisabled || reasoningEffort === ReasoningEffort.Dynamic;

  // XAI (Grok) shares the OpenAI Responses reasoning shape, except the
  // OpenAI-only `summary` field, which xAI rejects.
  // https://docs.x.ai/developers/model-capabilities/text/reasoning
  const isXAIModel = effectiveProvider === ModelProvider.XAI;

  // Only known reasoning models can accept an explicit disabled effort.
  // An Off slot uses wire none and also accepts legacy None selections.
  // Fuzzy capability matches do not confirm an unknown BYOK model variant.
  const confirmedModelId = resolveConfirmedCustomModelCapabilityId({
    model: modelId,
    baseModelId,
  });
  const supportsExplicitNone =
    model?.provider === ModelProvider.OPENAI &&
    confirmedModelId === model.id &&
    model.reasoningEffort.supported.some(
      (effort) =>
        !isReasoningEffortDisabled(effort) && effort !== ReasoningEffort.Dynamic
    ) &&
    (model.reasoningEffort.supported.includes(ReasoningEffort.Off) ||
      (reasoningEffort === ReasoningEffort.None &&
        model.reasoningEffort.supported.includes(ReasoningEffort.None)));

  type IncludeType = OpenAIRequestConfig['requestParams']['include'];
  const include: IncludeType = isNonReasoningMode
    ? undefined
    : ['reasoning.encrypted_content'];

  type ReasoningType = OpenAIRequestConfig['requestParams']['reasoning'];
  const reasoning: ReasoningType =
    (supportsExplicitNone && isReasoningDisabled) ||
    (apiProvider === ApiProvider.SNOWFLAKE && isReasoningDisabled) ||
    (apiProvider === ApiProvider.BEDROCK_OPENAI &&
      reasoningEffort === ReasoningEffort.None)
      ? { effort: 'none' }
      : isNonReasoningMode
        ? undefined
        : {
            effort: mapToOpenAIEffort(reasoningEffort),
            ...(isXAIModel ? {} : { summary: 'auto' as const }),
          };

  // Extended cache retention (OpenAI direct only, from registry).
  //
  // BYOK custom models reach the `responses` path with no locked apiProvider,
  // so the caller falls back to `ApiProvider.OPENAI` even though the endpoint
  // is whatever baseUrl the user configured — most commonly Azure OpenAI. The
  // `24h` extended-cache-retention value is an OpenAI-direct-only optimization;
  // Azure OpenAI's Responses API rejects it with a messageless `response.failed`
  // event that surfaces as "OpenAI response failed: OpenAI response failed".
  // Only `gpt-5.2` (the lone GPT-5.x family entry without extended cache in the
  // registry) escaped this, which is exactly the working/failing split users
  // reported. Suppress the param for custom models so we never send an
  // OpenAI-direct-only field to an endpoint we can't assume is OpenAI direct
  // (CL-304).
  const promptCacheRetention =
    openaiConfig.prompt_cache_retention &&
    apiProvider === ApiProvider.OPENAI &&
    !isCustomModel
      ? ('24h' as const)
      : undefined;

  // Managed Responses routes already accept a session-scoped key. Preserve
  // an explicit caller partition on those routes independently of retention:
  // Azure/Snowflake/Bedrock key support does not imply direct-only 24h support.
  // Custom endpoints keep the existing CL-304 safeguards.
  const supportsManagedPromptCacheKey =
    apiProvider === ApiProvider.OPENAI ||
    apiProvider === ApiProvider.AZURE_OPENAI ||
    apiProvider === ApiProvider.SNOWFLAKE ||
    apiProvider === ApiProvider.BEDROCK_OPENAI;
  const explicitPromptCacheKey =
    promptCacheKey && supportsManagedPromptCacheKey && !isCustomModel
      ? promptCacheKey
      : undefined;

  // Verbosity from registry
  const verbosity = openaiConfig.verbosity as
    | 'low'
    | 'medium'
    | 'high'
    | undefined;

  // OpenAI-compatible models (GPT-5 family or custom openai provider) need explicit tool_choice
  // and handle output tokens automatically
  const isOpenAIModel = effectiveProvider === ModelProvider.OPENAI;

  // Safety identifier from registry (GPT-5.2-Codex and later)
  const safetyIdentifier = openaiConfig.safety_identifier;

  // Service tier from registry (e.g. 'priority' for GPT-5.4 Fast Mode)
  const serviceTier = openaiConfig.service_tier;

  return {
    requestParams: {
      tool_choice: isOpenAIModel ? 'auto' : undefined,
      parallel_tool_calls: openaiConfig.parallel_tool_calls ?? true,
      // OpenAI models handle output tokens automatically
      max_output_tokens: isOpenAIModel ? undefined : maxOutputTokens,
      include,
      reasoning,
      // Explicit caller-supplied key wins; otherwise default to the
      // session-scoped key, which the host may point at another session's id
      // to continue that session's cache. Only the direct route pairs an
      // explicit key with 24h retention; the other managed routes keep their
      // existing policy.
      prompt_cache_key: explicitPromptCacheKey ?? promptCacheSessionId,
      prompt_cache_retention:
        explicitPromptCacheKey && apiProvider === ApiProvider.OPENAI
          ? ('24h' as const)
          : promptCacheRetention,
      ...(verbosity ? { text: { verbosity } } : {}),
      ...(safetyIdentifier ? { safety_identifier: safetyIdentifier } : {}),
      ...(serviceTier ? { service_tier: serviceTier } : {}),
    },
  };
}
