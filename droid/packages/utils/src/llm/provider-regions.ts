import { InferenceRegion } from '@factory/common/shared';
import { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';
import { MetaError } from '@factory/logging/errors';

import { PROVIDER_REGIONS } from './constants';
import { MODEL_REGISTRY, resolveModelId } from './model-registry';

import type {
  IsFeatureFlagEnabled,
  LLMModelConfig,
  RegionOverridableModelConfig,
  TokenLimits,
} from './types';
import type {
  ModelID,
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';

// EU traffic must be invoked against an EU Bedrock endpoint: `eu-central-1`
// backs the `eu.*` cross-region inference profiles, `us-west-2` the `us.*` ones.
// US-only traffic already rides the `us.*` profiles, so it shares the global
// runtime region. India traffic is invoked in Mumbai, which backs the `in.*`
// profiles that route only between Mumbai and Hyderabad.
const BEDROCK_REGION_BY_INFERENCE_REGION: Record<InferenceRegion, string> = {
  [InferenceRegion.Global]: 'us-west-2',
  [InferenceRegion.Eu]: 'eu-central-1',
  [InferenceRegion.Us]: 'us-west-2',
  [InferenceRegion.In]: 'ap-south-1',
};

/** The AWS region the Bedrock runtime is invoked in for `inferenceRegion`. */
export function resolveBedrockRegion(inferenceRegion: InferenceRegion): string {
  return BEDROCK_REGION_BY_INFERENCE_REGION[inferenceRegion];
}

// A model's `bedrockOpenAIRegion` is where it is served in the US-hosted
// Bedrock deployment, so only Global and US traffic follows it. Every other
// inference region calls its own Bedrock region, the same one Bedrock
// Anthropic uses, and `regionOverrides` decide which models are admitted
// there.
const FOLLOWS_MODEL_BEDROCK_OPENAI_REGION: Record<InferenceRegion, boolean> = {
  [InferenceRegion.Global]: true,
  [InferenceRegion.Eu]: false,
  [InferenceRegion.Us]: true,
  [InferenceRegion.In]: false,
};

/**
 * The AWS region for a built-in Bedrock OpenAI Responses model. Only Global
 * and US honor a model's `bedrockOpenAIRegion` pin; other inference regions,
 * unknown model IDs, and unpinned models use the regional Runtime default.
 * This selects an endpoint, not model availability; check
 * `getAvailableProvidersForModel` separately. Use this for Bedrock OpenAI
 * Responses, `resolveBedrockRegion` for generic Runtime traffic, and
 * `resolveBedrockMantleRegion` for Mantle ZDR traffic.
 */
export function resolveBedrockOpenAIRegion(
  modelId: ModelID | string,
  inferenceRegion: InferenceRegion
): string {
  const regionDefault = resolveBedrockRegion(inferenceRegion);
  if (!FOLLOWS_MODEL_BEDROCK_OPENAI_REGION[inferenceRegion]) {
    return regionDefault;
  }
  const resolvedId = resolveModelId(modelId);
  const modelRegion = resolvedId
    ? MODEL_REGISTRY[resolvedId]?.bedrockOpenAIRegion
    : undefined;
  return modelRegion ?? regionDefault;
}
// Bedrock Mantle (the Anthropic-compatible ZDR surface) is provisioned in
// `us-east-1` for global traffic; EU and India traffic stay on the runtime
// region.
const BEDROCK_MANTLE_REGION_BY_INFERENCE_REGION: Record<
  InferenceRegion,
  string
> = {
  [InferenceRegion.Global]: 'us-east-1',
  [InferenceRegion.Eu]: BEDROCK_REGION_BY_INFERENCE_REGION[InferenceRegion.Eu],
  [InferenceRegion.Us]: 'us-east-1',
  [InferenceRegion.In]: BEDROCK_REGION_BY_INFERENCE_REGION[InferenceRegion.In],
};

/** The AWS region Bedrock Mantle ZDR traffic is signed for in `inferenceRegion`. */
export function resolveBedrockMantleRegion(
  inferenceRegion: InferenceRegion
): string {
  return BEDROCK_MANTLE_REGION_BY_INFERENCE_REGION[inferenceRegion];
}

const BASETEN_GLOBAL_CHAT_COMPLETIONS_URL =
  'https://inference.baseten.co/v1/chat/completions';

/**
 * The Baseten chat-completions URL for `inferenceRegion`, or `undefined` when
 * Baseten is unavailable there.
 */
export function resolveBasetenChatCompletionsUrl(
  inferenceRegion: InferenceRegion
): string | undefined {
  return PROVIDER_REGIONS[ApiProvider.BASETEN].includes(inferenceRegion)
    ? BASETEN_GLOBAL_CHAT_COMPLETIONS_URL
    : undefined;
}

export function getProvidersAvailableInRegion(
  inferenceRegion: InferenceRegion
): Set<ApiProvider> {
  const result = new Set<ApiProvider>();
  for (const [provider, regions] of Object.entries(PROVIDER_REGIONS) as Array<
    [ApiProvider, InferenceRegion[]]
  >) {
    if (regions.includes(inferenceRegion)) {
      result.add(provider);
    }
  }
  return result;
}

export function resolveModelConfigOrThrow(modelId: ModelID): LLMModelConfig {
  const resolvedId = resolveModelId(modelId);
  const config = resolvedId ? MODEL_REGISTRY[resolvedId] : undefined;
  if (!resolvedId || !config) {
    throw new MetaError('Unknown model', { modelId });
  }
  return config;
}

/**
 * A flag-gated override only applies when its feature flag is enabled; an
 * ungated override always applies.
 */
function isRegionOverrideActive(
  override: RegionOverridableModelConfig,
  isFeatureFlagEnabled?: IsFeatureFlagEnabled
): boolean {
  if (override.featureFlag === undefined) return true;
  return isFeatureFlagEnabled?.(override.featureFlag) ?? false;
}

/**
 * Returns regional provider eligibility for an already-resolved configuration.
 * Use this instead of the model-ID wrapper when the caller has the config.
 */
export function getAvailableProvidersForConfig(
  config: LLMModelConfig,
  inferenceRegion: InferenceRegion,
  isFeatureFlagEnabled?: IsFeatureFlagEnabled
): ApiProvider[] {
  const override = config.regionOverrides?.[inferenceRegion];
  if (
    override?.apiProviders !== undefined &&
    isRegionOverrideActive(override, isFeatureFlagEnabled)
  ) {
    return [...override.apiProviders];
  }
  const allowed = getProvidersAvailableInRegion(inferenceRegion);
  return config.apiProviders.filter((provider) => allowed.has(provider));
}

/**
 * Providers this model may use in `inferenceRegion`.
 *
 * A model's `regionOverrides[region].apiProviders` is authoritative when
 * present and active: it replaces both the base `apiProviders` and the
 * PROVIDER_REGIONS default for that region (so an override can expose a
 * provider the default omits, e.g. a dedicated in-region deployment, or use an
 * empty array to make the model unavailable). A flag-gated override only
 * applies when `isFeatureFlagEnabled` reports its flag on. Without an active
 * override, the result is the base `apiProviders` intersected with
 * PROVIDER_REGIONS. Empty array → model not available in this region.
 */
export function getAvailableProvidersForModel(
  modelId: ModelID,
  inferenceRegion: InferenceRegion,
  isFeatureFlagEnabled?: IsFeatureFlagEnabled
): ApiProvider[] {
  const config = resolveModelConfigOrThrow(modelId);
  return getAvailableProvidersForConfig(
    config,
    inferenceRegion,
    isFeatureFlagEnabled
  );
}

export function isModelAvailableInRegion(
  modelId: ModelID,
  inferenceRegion: InferenceRegion,
  isFeatureFlagEnabled?: IsFeatureFlagEnabled
): boolean {
  return (
    getAvailableProvidersForModel(
      modelId,
      inferenceRegion,
      isFeatureFlagEnabled
    ).length > 0
  );
}

/**
 * Whether a built-in model is usable for a runtime decision after provider,
 * launch, hard-deprecation, and region gates are applied.
 *
 * Organization policy remains caller-owned because it depends on the active
 * settings hierarchy rather than model metadata.
 */
export function isModelRuntimeAvailable({
  modelId,
  provider,
  inferenceRegion,
  isFeatureFlagEnabled,
}: {
  modelId: ModelID | string;
  provider?: ModelProvider;
  inferenceRegion: InferenceRegion;
  isFeatureFlagEnabled: IsFeatureFlagEnabled;
}): boolean {
  const resolvedId = resolveModelId(modelId);
  const config = resolvedId ? MODEL_REGISTRY[resolvedId] : undefined;
  if (!resolvedId || !config) return false;
  if (provider && config.provider !== provider) return false;
  if (config.featureFlag && !isFeatureFlagEnabled(config.featureFlag)) {
    return false;
  }
  const hardDeprecation = config.deprecation?.hard;
  if (hardDeprecation) {
    if (
      !hardDeprecation.featureFlag ||
      isFeatureFlagEnabled(hardDeprecation.featureFlag)
    ) {
      return false;
    }
  }
  return isModelAvailableInRegion(
    resolvedId,
    inferenceRegion,
    isFeatureFlagEnabled
  );
}

/**
 * Token limits for `model` in `inferenceRegion`. When the model defines
 * `regionOverrides[region].contextLimits`, those replace the base limits (e.g.
 * a smaller in-region deployment window); otherwise the base `contextLimits`
 * apply. Region-only by design: these caps are intrinsic to the in-region
 * deployment and are only reached once flag-gated availability has already
 * routed the request there.
 */
export function resolveContextLimitsForRegion(
  config: LLMModelConfig,
  inferenceRegion: InferenceRegion,
  effort: ReasoningEffort
): TokenLimits {
  const limitsFn =
    config.regionOverrides?.[inferenceRegion]?.contextLimits ??
    config.contextLimits;
  return limitsFn(effort);
}
