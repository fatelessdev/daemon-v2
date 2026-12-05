import { TuiModelConfig } from '@factory/common/cli';
import {
  type getLLMModelParams,
  type LLMModel,
  OpenAIServiceTier,
  UserModelSelection,
} from '@factory/common/llm';
import {
  ApiProvider,
  BillingPool,
  ModelID,
  ModelKind,
  ModelProvider,
  ReasoningEffort,
  BuiltInModelID,
  ConcreteModelID,
  FACTORY_ROUTER_MODEL_ID,
  CustomModelID,
  isCustomModelID,
  RouterID,
  ROUTER_MODEL_IDS,
} from '@factory/droid-sdk-core/protocol/llm';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import {
  CANONICAL_OPUS_PRICING_MODEL_ID,
  COMPACTION_MODERATION_FALLBACK_MODEL_PREFERENCE,
  COMPACTION_MODERATION_FALLBACK_OVERRIDES,
  DEFAULT_ANTHROPIC_MODEL_CANDIDATES as _DEFAULT_ANTHROPIC_MODEL_CANDIDATES,
  DEFAULT_CORE_MODEL_CANDIDATES as _DEFAULT_CORE_MODEL_CANDIDATES,
  DEFAULT_FACTORY_MODEL as _DEFAULT_FACTORY_MODEL,
  DEFAULT_FACTORY_MODEL_CANDIDATES as _DEFAULT_FACTORY_MODEL_CANDIDATES,
  DEFAULT_OPENAI_MODEL_CANDIDATES as _DEFAULT_OPENAI_MODEL_CANDIDATES,
  FACTORY_ROUTER_CANDIDATE_FALLBACKS,
  FACTORY_ROUTER_CANDIDATE_MODEL_IDS,
  GITHUB_COPILOT_MODEL_ROUTES,
  OPENROUTER_BYOK_MODEL_IDS,
  SESSION_MODEL_UPGRADE_TARGETS,
  VERCEL_AI_GATEWAY_MODEL_IDS,
} from './constants';
import { MODEL_CARDS } from './model-cards';
import { resolveCustomModelCapabilityId } from './model-matching';
import {
  CLI_MODEL_ORDER,
  getAvailableSuccessorModelId,
  MODEL_REGISTRY,
  resolveModelId,
  resolvePreferredModels,
} from './model-registry';
import { getModelRegistryEntry } from './model-registry-accessor';
import {
  getActiveModelPromotion,
  getEffectiveTokenMultiplier,
  getHistoricalTokenMultiplier,
} from './promotion-history';
import { resolveContextLimitsForRegion } from './provider-regions';
import {
  getProviderPublicBaseUrl,
  getProviderRegionalPricing,
  providerUsesRegistryModelIds,
  resolveCustomEndpointApiProvider,
} from './provider-registry';

import type {
  AirgapStartingModelOptions,
  ByokUpstream,
  ClassifierModelCandidate,
  FirstAllowedModelOptions,
  LegacyModelSelectionResolution,
  LLMModelConfig,
  ModelCapabilities,
  ModelInputWindow,
  ResolvedModelCapabilitiesInput,
  ResolveLegacyModelAutoUpgradeParams,
  ResolveLegacyModelSelectionCoreParams,
  RouterModelFallbackOptions,
  RoutingConfigKey,
  ResolvedProviderModelPricing,
  StandaloneModelCapabilitiesInput,
} from './types';
import type { FactoryFeatureFlag } from '@factory/common/feature-flags';
import type { CustomModel } from '@factory/common/settings';
import type { InferenceRegion } from '@factory/common/shared';

export {
  getAvailableSuccessorModelId,
  getCompiledModelRegistryEntry,
  getLatestModelAliasCandidates,
  getLegacyModelStatus,
  getNewestAvailableGenerationId,
  isRetiredDatabricksFlashRoute,
  usesWebSearchToolSelectionGuidance,
} from './model-registry';
export {
  applyModelRegistryExtensions,
  applyClientModelRegistryExtensions,
  captureModelRegistryAdmissionSnapshot,
  getModelRegistryExtensions,
  isRegisteredModelId,
  parseModelRegistryExtensions,
  projectModelRegistryExtensions,
} from './model-registry-extensions';
export type {
  ModelRegistryExtensionInstallResult,
  ModelRegistryAdmissionSnapshot,
  ParsedModelRegistryExtensions,
} from './types';
export {
  getActiveModelPromotion,
  getEffectiveTokenMultiplier,
  getHistoricalTokenMultiplier,
} from './promotion-history';
export {
  resolveProviderRoutingProviders,
  getProviderFamilyKey,
} from './provider-routing';
export {
  providerSupportsCrossSessionPromptCache,
  getCrossSessionPromptCacheTtl,
  getRequestPromptCacheTtl,
  resolveCustomEndpointApiProvider,
} from './provider-registry';
export type { PromptCacheTtl } from './provider-registry/types';
export {
  CODE_WALKTHROUGH_CHEAP_MODEL_ALIAS,
  CODE_WALKTHROUGH_MODEL_ALIAS,
  CODE_WALKTHROUGH_MODEL_ALIASES,
  COMPOSER_CURATED_MODEL_LINES,
  COMPOSER_PINNED_RECENT_MODEL_ID,
  LATEST_MODEL_TIER_PICKS,
  PULL_REQUEST_WALKTHROUGH_MODEL_PREFERENCE,
  SANDBOX_ENVIRONMENT_REPAIR_MODEL,
} from './constants';

// ============ TYPE EXPORTS ============
// Types needed by consumers - import directly from './types' when possible

export type {
  ApiProviderModelConfig,
  ChatCompletionRequestConfig,
  IsFeatureFlagEnabled,
  LatestModelTierPick,
  LLMModelConfig,
  ModelCapabilities,
  ModelInputWindow,
  ResponsesWebSocketApiProvider,
} from './types';
export { hasReasoningEnabled } from './providers/completions';
export {
  GITHUB_COPILOT_INTEGRATION_ID,
  GITHUB_COPILOT_MODEL_ROUTES,
  OPENROUTER_BYOK_MODEL_IDS,
  VERCEL_AI_GATEWAY_MAX_OUTPUT_TOKENS,
  VERCEL_AI_GATEWAY_MODEL_IDS,
  SVG_AUTHOR_FALLBACK_MODEL,
  AGENT_PROFILE_DEFAULT_MODEL,
  ANTHROPIC_LATEST_PREMIUM_MODEL,
} from './constants';
export { getProviderPublicBaseUrl } from './provider-registry';
export { PromptCacheRetention } from './enums';
export { withEndpointMediaLimits } from './model-cards';

/**
 * Current FSC list prices for an exact served model/provider. No alias, variant,
 * or cross-provider fallback: those can have different prices. Historical
 * callers must retain the resolved snapshot rather than re-reading this.
 */
export function getModelProviderPricing(
  modelId: ModelID,
  apiProvider: ApiProvider
): ResolvedProviderModelPricing | undefined {
  const model = MODEL_REGISTRY[modelId];
  const pricing = model?.apiProviderConfig?.[apiProvider]?.pricing;
  if (!pricing || !model.apiProviders.includes(apiProvider)) {
    return undefined;
  }
  const defaults = getProviderRegionalPricing(apiProvider);
  return structuredClone({
    ...pricing,
    regionalMultipliers: {
      ...defaults?.multipliers,
      ...pricing.regionalMultipliers,
    },
    regionalPricingSource: defaults?.source,
  });
}

// ============ MODEL UTILITIES (from model-utils.ts) ============

/**
 * Get a model config by ID. Supports model aliases for backwards compatibility.
 */
export function getModel(modelId: ModelID | string): LLMModelConfig {
  const exactModel = getModelRegistryEntry(modelId);
  if (exactModel) {
    return exactModel;
  }

  const resolvedId = resolveModelId(modelId);
  if (!resolvedId) {
    throw new MetaError(`Unknown model: ${modelId}`, { modelId });
  }
  const model = MODEL_REGISTRY[resolvedId];
  if (!model) {
    throw new MetaError(`Unknown model: ${modelId}`, { modelId });
  }
  return model;
}

export function isAvailableInCLI(modelId: ModelID | string): boolean {
  return (CLI_MODEL_ORDER as string[]).includes(modelId);
}

/**
 * Get unique feature flags declared by CLI-available model registry entries.
 */
export function getModelFeatureFlags(): FactoryFeatureFlag[] {
  const flags = new Map<string, FactoryFeatureFlag>();
  const addFlag = (flag: FactoryFeatureFlag | undefined) => {
    if (flag) {
      flags.set(flag.statsigName, flag);
    }
  };

  for (const modelId of CLI_MODEL_ORDER) {
    const config = MODEL_REGISTRY[modelId];
    addFlag(config?.featureFlag);
    addFlag(config?.deprecation?.hard?.featureFlag);
    if (config?.regionOverrides) {
      for (const override of Object.values(config.regionOverrides)) {
        addFlag(override?.featureFlag);
      }
    }
  }
  return Array.from(flags.values());
}

/**
 * Get model IDs that are disabled for unpaid enterprise (pilot) orgs.
 */
export function getPilotDisabledModelIds(): ModelID[] {
  return CLI_MODEL_ORDER.filter(
    (modelId) => MODEL_REGISTRY[modelId]?.disabledForPilots
  );
}

/**
 * Get model IDs that are fast-mode variants of another model.
 * Detected via the `baseVariant` field on the registry entry — no separate
 * flag required. Orgs opt in to these as a group via modelPolicy.isFastModelsAllowed.
 */
export function getFastModelIds(): ModelID[] {
  return CLI_MODEL_ORDER.filter(
    (modelId) => !!MODEL_REGISTRY[modelId]?.baseVariant
  );
}

/**
 * Whether a given model is a fast-mode variant.
 */
export function isFastModel(modelId: ModelID | string): boolean {
  return !!MODEL_REGISTRY[modelId as ModelID]?.baseVariant;
}

/**
 * Whether a model's OpenAI requests run on the Flex service tier. Until Flex
 * is declared on the registry entry like fast mode, the tier lives only in
 * the entry's request params, so it is read from them at the default effort.
 */
export function isFlexModel(modelId: ModelID | string): boolean {
  const config = MODEL_REGISTRY[modelId as ModelID];
  if (!config?.apiRequest) return false;
  return (
    config.apiRequest({
      effort: config.reasoningEffort.default,
      sessionId: '',
      apiProvider: ApiProvider.OPENAI,
    }).openai?.service_tier === OpenAIServiceTier.Flex
  );
}

/**
 * Whether a model resolves to a concrete pick per-turn. See
 * {@link LLMModelConfig.kind}. Narrows to {@link RouterID}: the registry's
 * Router-kind entries are exactly the router pseudo-models.
 */
export function isRouterModel(modelId: ModelID | string): modelId is RouterID {
  return MODEL_REGISTRY[modelId as ModelID]?.kind === ModelKind.Router;
}

/**
 * An Auto Model candidate slot in preference order: the candidate, then the
 * older generations it falls back to.
 */
export function getFactoryRouterCandidateSlot(
  modelId: BuiltInModelID
): readonly BuiltInModelID[] {
  return [modelId, ...(FACTORY_ROUTER_CANDIDATE_FALLBACKS[modelId] ?? [])];
}

/**
 * Fallback member to owning slot candidate, derived from
 * {@link FACTORY_ROUTER_CANDIDATE_FALLBACKS} (whose keys are exactly the
 * pool candidates).
 */
const FACTORY_ROUTER_CANDIDATE_SLOT_HEADS: ReadonlyMap<
  BuiltInModelID,
  BuiltInModelID
> = new Map(
  FACTORY_ROUTER_CANDIDATE_MODEL_IDS.flatMap((candidateId) =>
    (FACTORY_ROUTER_CANDIDATE_FALLBACKS[candidateId] ?? []).map(
      (fallback) => [fallback, candidateId] as const
    )
  )
);

/**
 * The pool candidate that owns `modelId`'s slot: the candidate whose
 * fallback chain includes it, or the id itself when it heads its own slot or
 * sits in none. A pool entry naming a fallback member denotes its owning
 * slot, so duplicate generations of one slot collapse to a single entry.
 */
export function getFactoryRouterCandidateSlotHead(
  modelId: BuiltInModelID
): BuiltInModelID {
  return FACTORY_ROUTER_CANDIDATE_SLOT_HEADS.get(modelId) ?? modelId;
}

/**
 * The one model an Auto Model candidate slot serves, or `undefined` when no
 * member is usable. A member the org routes through its own BYOK key beats
 * a newer Factory-managed member, so allowing a new built-in model never
 * moves router traffic off a customer's key. Otherwise the newest allowed
 * member wins.
 */
export function resolveFactoryRouterCandidateSlot<T>(
  slot: readonly T[],
  {
    hasByokMapping,
    isAllowed,
  }: {
    hasByokMapping: (member: T) => boolean;
    isAllowed: (member: T) => boolean;
  }
): T | undefined {
  return slot.find(hasByokMapping) ?? slot.find(isAllowed);
}

/**
 * Resolve the model ID that may be sent to a third-party service, or
 * `undefined` when none may be.
 *
 * Fails closed: an ID is disclosed only when the registry says the model is
 * generally available, so anything unrecognized is withheld rather than
 * forwarded. That covers BYOK `custom:*` IDs (customer-named), Droid Shield's
 * internal classifiers, the router pseudo-model (which names no real provider
 * model), and every model still marked `unreleased` -- both codenamed pre-GA
 * builds and ones whose rollout has not opened up yet. The two directions are
 * not symmetric: withholding costs us a vendor-side optimization, while
 * disclosing leaks a name we are not free to share.
 */
export function resolveDisclosableModelId(
  modelId: string | null | undefined
): ModelID | undefined {
  const config = modelId ? MODEL_REGISTRY[modelId as ModelID] : undefined;

  if (
    !config ||
    config.unreleased ||
    config.managedInferenceOnly ||
    config.kind === ModelKind.Router
  ) {
    return undefined;
  }

  return config.id;
}

/**
 * Resolve the identifier an API provider uses for a registry model, or
 * `undefined` when the registry does not say how that provider addresses it.
 *
 * Precedence: an explicit `apiProviderConfig[provider].modelId`, then the
 * registry ID itself (walking `baseVariant`, so fast variants resolve to the
 * upstream model they share) for providers flagged `usesRegistryModelIds`.
 * Namespaced providers with no explicit entry resolve to `undefined`, and so
 * does the router pseudo-model, which names no upstream model.
 *
 * Bedrock identifiers come back bare; callers add the cross-region inference
 * profile prefix for their region. Confidential pre-GA identifiers are not in
 * the registry at all (see `ApiProviderModelConfig.modelId`).
 */
export function resolveApiProviderModelId(
  modelId: ModelID,
  apiProvider: ApiProvider
): string | undefined {
  const config = MODEL_REGISTRY[modelId];
  if (!config || config.kind === ModelKind.Router) return undefined;

  const explicit = config.apiProviderConfig?.[apiProvider]?.modelId;
  if (explicit !== undefined) return explicit;
  if (config.managedInferenceOnly) return undefined;
  if (!providerUsesRegistryModelIds(apiProvider)) return undefined;

  return config.baseVariant
    ? resolveApiProviderModelId(config.baseVariant, apiProvider)
    : config.id;
}

/**
 * Registry models an API provider serves under `apiProviderModelId`: the
 * inverse of `resolveApiProviderModelId`, in registry order. Several models
 * can share one identifier (a fast variant and its base, or retired models
 * redirected onto a successor), so callers get every match. Empty when the
 * registry declares no such identifier for that provider, as for a custom
 * model naming something outside Factory's catalog.
 */
export function listModelIdsForApiProviderModelId(
  apiProvider: ApiProvider,
  apiProviderModelId: string
): ModelID[] {
  return Object.values(MODEL_REGISTRY).flatMap((config) =>
    resolveApiProviderModelId(config.id, apiProvider) === apiProviderModelId
      ? [config.id]
      : []
  );
}

/**
 * Whether `apiProvider`'s public base URL serves the model, rather than only
 * Factory's private route to that provider (`publicEndpoint: false`).
 */
function isServedOnPublicEndpoint(
  modelId: ModelID,
  apiProvider: ApiProvider
): boolean {
  const config = MODEL_REGISTRY[modelId];
  return config?.apiProviderConfig?.[apiProvider]?.publicEndpoint !== false;
}

/**
 * The public endpoint that serves a built-in model over `wireProvider`, and
 * the identifier it expects there: the first provider the registry routes the
 * model through that exposes that protocol publicly
 * (`PROVIDER_PUBLIC_BASE_URLS`). Speaking a protocol and being served by its
 * vendor are different facts, so this is not `apiProviders.includes(vendor)`:
 * a Fireworks-routed model brought over Anthropic Messages resolves to
 * Fireworks's Messages-compatible host, not api.anthropic.com, which knows no
 * such model. Undefined for routers and for models reachable only through
 * cloud IAM or per-model deployments.
 */
export function resolveByokUpstream(
  modelId: ModelID,
  wireProvider: ModelProvider
): ByokUpstream | undefined {
  const config = MODEL_REGISTRY[modelId];
  if (
    !config ||
    config.managedInferenceOnly ||
    config.kind === ModelKind.Router
  )
    return undefined;
  for (const apiProvider of config.apiProviders) {
    if (!isServedOnPublicEndpoint(modelId, apiProvider)) continue;
    const baseUrl = getProviderPublicBaseUrl(apiProvider, wireProvider);
    const upstreamModelId = resolveApiProviderModelId(modelId, apiProvider);
    if (baseUrl !== undefined && upstreamModelId !== undefined) {
      return { apiProvider, baseUrl, modelId: upstreamModelId };
    }
  }
  return undefined;
}

/**
 * Check whether the "New" model highlight is currently active.
 * Active when `newUntil` is set and hasn't passed yet.
 */
function isNewHighlightActive(config: { newUntil?: Date }): boolean {
  return config.newUntil !== undefined && new Date() < config.newUntil;
}

/**
 * Returns the canonical Opus multiplier used for same-usage savings baselines.
 * Pass the billing timestamp so historical promotional pricing is evaluated
 * at the time of the usage rather than at query time.
 */
export function getCanonicalOpusTokenMultiplier(asOf = new Date()): number {
  return getHistoricalTokenMultiplier(CANONICAL_OPUS_PRICING_MODEL_ID, asOf);
}

export function getModelConfig(modelId: ModelID | string): TuiModelConfig {
  const config = MODEL_REGISTRY[modelId as ModelID];
  if (!config) {
    throw new MetaError(`Unknown model: ${modelId}`, { modelId });
  }
  const asOf = new Date();
  const promotion = getActiveModelPromotion(config.cost, asOf);
  const deprecated = config.deprecation !== undefined;
  const suffix = deprecated ? ' [Deprecated]' : '';
  return {
    id: config.id,
    modelId: config.id,
    kind: config.kind,
    modelProvider: config.provider,
    displayName: `${config.name}${suffix}`,
    shortDisplayName: `${config.shortName}${suffix}`,
    supportedReasoningEfforts: config.reasoningEffort.supported,
    defaultReasoningEffort: config.reasoningEffort.default,
    featureFlag: config.featureFlag,
    deprecated,
    deprecationDate: config.deprecation?.date,
    noImageSupport: config.images === false,
    supportsPDFs: config.pdf,
    usesUSBasedInference: config.usesUSBasedInference,
    tokenMultiplier: getEffectiveTokenMultiplier(config.cost, asOf),
    promoLabel: promotion?.label,
    variantBadge: config.variantBadge,
    isNew: isNewHighlightActive(config),
    newBadgeLabel: config.newBadgeLabel,
    compactThroughLatestSignedThinking:
      config.compactThroughLatestSignedThinking,
  };
}

/**
 * Resolve endpoint media support without inheriting a matched built-in's
 * capabilities for a customer-owned endpoint. Callers with an already
 * resolved config pass it directly; standalone converters can use a model ID.
 */
export function resolveModelCapabilities(
  options: ResolvedModelCapabilitiesInput | StandaloneModelCapabilitiesInput
): ModelCapabilities {
  if ('modelId' in options) {
    const config = options.modelId
      ? getModelRegistryEntry(options.modelId)
      : undefined;
    if (!config && options.modelId) {
      logWarn('[LLM] Unknown model, defaulting to no media support');
    }
    return {
      supportsImages: config ? config.images !== false : false,
      supportsPDFs: config?.pdf === true,
      maxOutputTokens: (effort) =>
        config?.contextLimits(effort).maxOutputTokens,
      defaultMaxOutputTokens: (effort) =>
        config?.contextLimits(effort).maxOutputTokens,
    };
  }

  // Without a configured limit, a customer endpoint stays under its
  // provider's per-model output quota (e.g. Databricks GLM).
  const endpointProvider =
    options.customModel?.maxOutputTokens === undefined
      ? resolveCustomEndpointApiProvider(options.customModel?.baseUrl)
      : undefined;
  const endpointCap =
    endpointProvider &&
    options.config?.apiProviderConfig?.[endpointProvider]
      ?.customEndpointMaxOutputTokens;
  return {
    supportsImages: options.customModel
      ? options.customModel.noImageSupport === false
      : options.config?.images !== false,
    supportsPDFs: options.customModel ? false : options.config?.pdf === true,
    maxOutputTokens: (effort) => {
      const limits = [
        options.customModel?.maxOutputTokens,
        options.config?.contextLimits(effort).maxOutputTokens,
        endpointCap,
      ].filter((limit): limit is number => limit !== undefined);
      return limits.length > 0 ? Math.min(...limits) : undefined;
    },
    defaultMaxOutputTokens: (effort) => {
      const recognized = options.config?.contextLimits(effort).maxOutputTokens;
      return (
        options.customModel?.maxOutputTokens ??
        (recognized !== undefined && endpointCap
          ? Math.min(recognized, endpointCap)
          : recognized)
      );
    },
  };
}

/**
 * Dedupes a persisted model-id list (e.g. `legacyModelOverrides`), dropping
 * non-string/empty entries defensively since the source is a JSON settings
 * file that can be hand-edited or written by an older client.
 */
export function dedupeModelIds(modelIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const modelId of modelIds) {
    if (typeof modelId !== 'string' || modelId.length === 0) continue;
    if (seen.has(modelId)) continue;
    seen.add(modelId);
    unique.push(modelId);
  }
  return unique;
}

/**
 * Decides whether selecting `modelId` needs a legacy-model warning before
 * committing. CLI and desktop both use the model-line catalog to identify
 * the current generation, rather than maintaining a separate warning list.
 *
 * Re-selecting the model that's already active and an existing override
 * both suppress the warning. The replacement is the newest generation in the
 * model's line that the caller can select, the same successor model pickers
 * use to group a model as legacy, so the warning fires exactly for models
 * shown as legacy. `isModelAvailable` is injected rather than resolved here:
 * the caller's context (feature flags, modelPolicy, tab exclusions)
 * determines what is selectable, and that logic belongs with the caller.
 */
export function resolveLegacyModelSelection(
  params: ResolveLegacyModelSelectionCoreParams
): LegacyModelSelectionResolution {
  if (
    params.modelId === params.currentModelId ||
    params.legacyModelOverrides.includes(params.modelId)
  ) {
    return { needsConfirmation: false };
  }
  const replacementModelId = getAvailableSuccessorModelId(
    params.modelId,
    params.isModelAvailable
  );
  if (!replacementModelId) {
    return { needsConfirmation: false };
  }
  return { needsConfirmation: true, replacementModelId };
}

/**
 * Decides whether a configured model should be silently moved onto its
 * model line's current generation. Shares the legacy catalog and override
 * list with `resolveLegacyModelSelection`, so a model the user explicitly
 * kept through the warning is never auto-upgraded. Returns undefined when
 * the replacement is not selectable in the caller's context (org model
 * policy, flags, region): upgrading onto a model the enterprise has not
 * allowed would break the session instead of improving it.
 */
export function resolveLegacyModelAutoUpgrade({
  modelId,
  legacyModelOverrides,
  isReplacementSelectable,
}: ResolveLegacyModelAutoUpgradeParams): ModelID | undefined {
  if (legacyModelOverrides.includes(modelId)) return undefined;
  return getAvailableSuccessorModelId(modelId, isReplacementSelectable);
}

export function isCliModelDisplayName(displayName: string): boolean {
  return CLI_MODEL_ORDER.some((modelId) => {
    const config = getModelConfig(modelId);
    return (
      config.displayName === displayName ||
      config.shortDisplayName === displayName
    );
  });
}

export function getAllModels(): LLMModelConfig[] {
  return Object.values(MODEL_REGISTRY);
}

export function isModelAlwaysAllowed(modelId: ModelID): boolean {
  try {
    return getModel(modelId).alwaysAllowed === true;
  } catch (err) {
    logWarn('[LLM] Failed to check if model is always allowed', { cause: err });
    return false;
  }
}

/**
 * Get the effective token usage multiplier for a model (for Factory billing).
 * Applies any promotional discount. Returns undefined for unknown models.
 */
export function getTokenMultiplier(modelId: ModelID): number | undefined {
  const cost = MODEL_REGISTRY[modelId]?.cost;
  return cost ? getEffectiveTokenMultiplier(cost) : undefined;
}

/**
 * Get the promo label for a model (shown in model selector).
 * Returns undefined if no promo is active.
 */
export function getPromoLabel(modelId: ModelID): string | undefined {
  const cost = MODEL_REGISTRY[modelId]?.cost;
  if (!cost) return undefined;
  return getActiveModelPromotion(cost)?.label;
}

// Re-export constants
export {
  ANTHROPIC_DIAGNOSTIC_MODEL,
  ANTHROPIC_MAX_INPUT_TOKENS_WITHOUT_LONG_CONTEXT,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_ANTHROPIC_MODEL_CANDIDATES,
  DEFAULT_CORE_MODEL,
  DEFAULT_DROID_GENERATOR_MODEL,
  DEFAULT_OPENAI_MODEL,
  DROID_CORE_CONTEXT_LIMIT_COMPACTION_MODEL,
  FACTORY_ROUTER_CANDIDATE_MODEL_IDS,
  FACTORY_ROUTER_CLASSIFIER_MODEL_PREFERENCE,
  FUSION_PRESET,
  FUSION_PRESET_MODEL_IDS,
  LOCAL_SIGNALS_CLASSIFIER_MODEL_PREFERENCE,
  SIGNALS_ASYNC_CLASSIFIER_MODEL_PREFERENCE,
  MAX_CUSTOM_MODEL_ID_LENGTH,
  MISSION_FEATURE_WORKER_MODEL,
  MISSION_VALIDATION_WORKER_MODEL,
  MISSION_ORCHESTRATOR_MIN_REASONING_EFFORTS,
  MISSION_ORCHESTRATOR_MODEL,
  MISSION_ORCHESTRATOR_REASONING_EFFORT,
  MISSION_ORCHESTRATOR_RECOMMENDED_MODELS,
  REASONING_EFFORT_LABELS,
  SESSION_TITLE_MODEL_PREFERENCE,
  UNDER_THE_HOOD_MODEL_IDS,
} from './constants';

/**
 * Ordered fallback models for the compaction summarizer when the requested
 * model refuses the transcript, keyed by the requested model. First entry
 * that passes isModelAllowed (and differs from the requested model) wins.
 */
export function getCompactionModerationFallbackPreference(
  requestedModelId: string
): readonly ModelID[] {
  const resolvedId = resolveModelId(requestedModelId);
  return (
    (resolvedId && COMPACTION_MODERATION_FALLBACK_OVERRIDES[resolvedId]) ||
    COMPACTION_MODERATION_FALLBACK_MODEL_PREFERENCE
  );
}

/**
 * Whether serialized conversation transcripts sent to this model must use
 * neutral prose labels instead of machine markers. See
 * `LLMModelConfig.neutralTranscriptSerialization`.
 */
export function usesNeutralTranscriptSerialization(modelId: string): boolean {
  const resolvedId = resolveModelId(modelId);
  return Boolean(
    resolvedId && MODEL_REGISTRY[resolvedId]?.neutralTranscriptSerialization
  );
}

function resolveDefaultModel(
  candidates: readonly BuiltInModelID[],
  fallback: BuiltInModelID,
  availableModelIds: ReadonlySet<string>
): BuiltInModelID {
  return (
    candidates.find((candidate) => availableModelIds.has(candidate)) ?? fallback
  );
}

/** Pick the highest-ranked available Factory default. */
export function resolveDefaultFactoryModel(
  availableModelIds: ReadonlySet<string>
): BuiltInModelID {
  return resolveDefaultModel(
    _DEFAULT_FACTORY_MODEL_CANDIDATES,
    _DEFAULT_FACTORY_MODEL,
    availableModelIds
  );
}

/** Pick the highest-ranked available Anthropic provider fallback. */
export function resolveDefaultAnthropicModel(
  isModelAvailable: (modelId: BuiltInModelID) => boolean
): BuiltInModelID | undefined {
  return _DEFAULT_ANTHROPIC_MODEL_CANDIDATES.find(isModelAvailable);
}

/** Pick the highest-ranked available OpenAI provider fallback. */
export function resolveDefaultOpenAIModel(
  isModelAvailable: (modelId: BuiltInModelID) => boolean
): BuiltInModelID | undefined {
  return _DEFAULT_OPENAI_MODEL_CANDIDATES.find(isModelAvailable);
}

/** Pick the highest-ranked available Droid Core model. */
export function resolveDefaultCoreModel(
  availableModelIds: ReadonlySet<string>
): BuiltInModelID | undefined {
  return _DEFAULT_CORE_MODEL_CANDIDATES.find((candidate) =>
    availableModelIds.has(candidate)
  );
}

// `resolveModelId` can return enum keys (e.g. `KIMI_K3`) and inherited object
// keys (e.g. `constructor`) that have no registry entry; those name no pool.
function getRegistryBillingPool(modelId: string): BillingPool | undefined {
  const resolvedId = resolveModelId(modelId);
  if (resolvedId === undefined || !Object.hasOwn(MODEL_REGISTRY, resolvedId)) {
    return undefined;
  }
  return MODEL_REGISTRY[resolvedId].billingPool;
}

/** Whether a model id names a registry model billed to the Droid Core pool. */
export function isDroidCoreModel(modelId: string): boolean {
  return getRegistryBillingPool(modelId) === BillingPool.Core;
}

/**
 * Whether a model id names a registry model billed to the Standard pool,
 * Auto Model included. Custom (BYOK) and unknown ids are neither pool.
 */
export function isStandardPoolModel(modelId: string): boolean {
  return getRegistryBillingPool(modelId) === BillingPool.Standard;
}

/**
 * Pick the first available model from a caller's ordered preferences, then
 * fall back to the highest-ranked available Droid Core model.
 */
export function resolvePreferredCoreModel(
  preferredModelIds: readonly BuiltInModelID[],
  availableModelIds: ReadonlySet<string>
): BuiltInModelID | undefined {
  return (
    resolvePreferredModels(availableModelIds, [preferredModelIds])[0] ??
    resolveDefaultCoreModel(availableModelIds)
  );
}

/**
 * Check whether a model ID is one of the default Factory model candidates.
 */
export function isDefaultModelCandidate(modelId: string): boolean {
  return _DEFAULT_FACTORY_MODEL_CANDIDATES.some((c) => c === modelId);
}

export { MISSION_ORCHESTRATOR_MODEL_WARNING } from './mission-warnings';
export { ModelApiEndpoint, ModelSystemPromptReminder } from './enums';

// Re-export model matching utilities
export {
  findClosestModelId,
  findClosestProxyModelId,
  isOpenAIModelString,
  resolveByokModelProfile,
  resolveCustomModelCapabilityId,
  resolveFileEditToolProfile,
} from './model-matching';

// Re-export model resolution utilities
export {
  getExplicitOptInRequiredModelIds,
  isLatestModelAlias,
  listModelIdAliases,
  resolveLatestModelAlias,
  resolveModelId,
} from './model-registry';

/**
 * Ordered list of models available in CLI.
 * @internal — do NOT import from outside packages/utils.
 * External consumers should use @factory/utils/models helpers
 * (filterModelsByFlags, etc.)
 */
export { CLI_MODEL_ORDER as CLI_MODELS } from './model-registry';

/**
 * Pick the CLI's policy fallback: org default, Factory default, the other
 * default candidates, other concrete built-ins, configured custom models, then
 * a router (Auto) only when nothing else is allowed. Hosts supply their
 * current admission check.
 */
export function resolveFirstAllowedModel({
  orgDefaultModelId,
  factoryDefaultModelId,
  customModels,
  isAllowed,
}: FirstAllowedModelOptions): string | undefined {
  if (orgDefaultModelId && isAllowed(orgDefaultModelId)) {
    return orgDefaultModelId;
  }
  if (isAllowed(factoryDefaultModelId)) return factoryDefaultModelId;
  return (
    _DEFAULT_FACTORY_MODEL_CANDIDATES.find(isAllowed) ??
    CLI_MODEL_ORDER.find((id) => !isRouterModel(id) && isAllowed(id)) ??
    customModels.find((model) => isAllowed(model.id))?.id ??
    CLI_MODEL_ORDER.find(isAllowed)
  );
}

/**
 * The model a router id runs on: the router while it is selectable, `auto`
 * when only the fast tier is unavailable, else the host's concrete fallback.
 * Non-router ids pass through.
 */
export function resolveRouterModelFallback(
  modelId: string,
  { isRouterSelectable, resolveConcreteFallback }: RouterModelFallbackOptions
): string {
  if (!isRouterModel(modelId)) return modelId;
  if (isRouterSelectable(modelId)) return modelId;
  if (
    modelId !== FACTORY_ROUTER_MODEL_ID &&
    isRouterSelectable(FACTORY_ROUTER_MODEL_ID)
  ) {
    return FACTORY_ROUTER_MODEL_ID;
  }
  return resolveConcreteFallback();
}

/**
 * Airgap sessions run only custom models, directly or through a router. A
 * configured custom or router model is kept (undefined); anything else
 * would be refused, so a new session starts on the first allowed custom
 * model instead.
 */
export function resolveAirgapStartingModel({
  configuredModelId,
  customModels,
  isAllowed,
}: AirgapStartingModelOptions): string | undefined {
  if (
    configuredModelId !== undefined &&
    (isCustomModelID(configuredModelId) || isRouterModel(configuredModelId))
  ) {
    return undefined;
  }
  return customModels.find((model) => isAllowed(model.id))?.id;
}

/**
 * Display index of a model in the canonical CLI_MODEL_ORDER (newest-first per
 * provider). Returns Number.POSITIVE_INFINITY for models not listed, so they
 * sort to the end. Used by UI surfaces (e.g. enterprise-controls ModelAccessTable)
 * that want the same ordering as the CLI model selector.
 */
export function getCliModelDisplayIndex(modelId: ModelID | string): number {
  const index = CLI_MODEL_ORDER.findIndex((id) => id === modelId);
  return index < 0 ? Number.POSITIVE_INFINITY : index;
}

/**
 * Get all models that support a given API provider.
 * Useful for validating provider-specific routes.
 */
export function getModelsForApiProvider(apiProvider: ApiProvider): ModelID[] {
  return Object.values(MODEL_REGISTRY)
    .filter((model) => model.apiProviders.includes(apiProvider))
    .map((model) => model.id);
}

/**
 * Get model-specific routing config keys from the registry, mapping each model
 * that pins its providers to its Statsig dynamic config key. The server
 * resolves the key and falls back through the provider-family config before
 * the model's own apiProviders when the config is empty.
 */
export function getModelRoutingConfigKeys(): Map<ModelID, RoutingConfigKey> {
  const keys = new Map<ModelID, RoutingConfigKey>();
  for (const model of Object.values(MODEL_REGISTRY)) {
    // This legacy map feeds a shared response, not a caller-authorized catalog.
    if (!model.managedInferenceOnly && model.routingConfig)
      keys.set(model.id, model.routingConfig);
  }
  return keys;
}

// Re-export Gemini-specific utilities
export { configureGeminiRequest } from './providers/google';

// Re-export Claude reasoning-budget helper (thinking budget per effort)
export {
  getClaudeReasoningTokens,
  clampMaxTokensAboveThinkingBudget,
} from './providers/reasoning';

// Re-export provider-region policy helpers
export {
  getAvailableProvidersForConfig,
  getAvailableProvidersForModel,
  getProvidersAvailableInRegion,
  isModelAvailableInRegion,
  isModelRuntimeAvailable,
  resolveBasetenChatCompletionsUrl,
  resolveBedrockMantleRegion,
  resolveBedrockOpenAIRegion,
  resolveBedrockRegion,
} from './provider-regions';
export {
  getConditionalZdrModelIds,
  getNonZdrProvidersForModel,
  getZdrAvailableProvidersForModel,
  modelHasConditionalZdrRoute,
} from './zdr';

export {
  resolveChatCompletionsRequestConfig,
  shouldFallbackProviderResponsesWebSocketToHttp,
  stripUnsupportedResponsesRequestFields,
  supportsProviderAssistantReasoningReplay,
  supportsProviderReasoningHistory,
  supportsResponsesCustomTools,
  supportsProviderResponsesWebSocket,
} from './provider-registry';
export {
  CREDENTIAL_SOURCE_BASE_URLS,
  PROVIDER_PUBLIC_BASE_URLS,
} from './constants';

// Re-export the registry/proxy routing preflight used to validate QA matrices
export { checkCases, collectProviderModels } from './provider-models';

// Re-export the shared LLM-proxy header filters and decoders
export {
  getUsageTurnAttributionHeaderValues,
  getUsageClientAttributionFromHeaders,
  parseStreamDeadlineHeader,
  prepareAnthropicUpstreamHeaders,
  prepareOpenAICompatibleUpstreamHeaders,
  prepareOpenAIUpstreamHeaders,
  setStreamDeadlineHeader,
} from './proxy-headers';

// Re-export Vertex AI location brand and region resolution
export { resolveVertexHost, resolveVertexLocation } from './vertex';
export type { VertexLocation, ProviderFamilyKey } from './types';
export type { FusionModelSelection, FusionPreset } from './types';

// ============ GENERAL UTILITIES ============

// A Map rather than an object, so inherited keys such as `__proto__` and
// `constructor` do not parse as an effort.
const EFFORT_MAP = new Map<string, ReasoningEffort>(
  Object.values(ReasoningEffort).map((value) => [value.toLowerCase(), value])
);

/**
 * Parse reasoning effort string to enum.
 * Returns undefined for unrecognized values, letting callers provide their own defaults.
 */
export function parseReasoningEffort(
  effort?: string
): ReasoningEffort | undefined {
  if (!effort) return undefined;
  return EFFORT_MAP.get(effort.toLowerCase());
}

export {
  approxTokensFromChars,
  estimateTextTokens,
  tokenWeightedLength,
  truncateTextToTokenBudget,
} from './token-estimation';

// ============ ENDPOINT UTILITIES ============

// ============ getLLMModel ============

/**
 * Get a model with computed token limits for a specific reasoning effort.
 * This is the recommended way to get model information.
 *
 * Returns LLMModel which includes all static model properties plus
 * computed maxInputTokens/maxOutputTokens/temperature for the given effort.
 */
export function getLLMModel({
  modelId,
  reasoningEffort,
  inferenceRegion,
}: getLLMModelParams): LLMModel {
  const modelConfig = getModel(modelId);
  const limits = resolveContextLimitsForRegion(
    modelConfig,
    inferenceRegion,
    reasoningEffort
  );

  return {
    id: modelConfig.id,
    name: modelConfig.name,
    shortName: modelConfig.shortName,
    modelProvider: modelConfig.provider,
    apiProviders: modelConfig.apiProviders,
    tier: modelConfig.tier,
    billingPool: modelConfig.billingPool,
    supportedReasoningEfforts: modelConfig.reasoningEffort.supported,
    supportsImages: modelConfig.images,
    featureFlag: modelConfig.featureFlag,
    verbosity: modelConfig.verbosity,
    reasoningEffort,
    maxInputTokens: limits.maxInputTokens,
    defaultCompactionLimit: limits.defaultCompactionLimit,
    maxOutputTokens: limits.maxOutputTokens,
    temperature: limits.temperature,
  } as const;
}

/**
 * Input window of the model a selection resolves to, or undefined when it
 * has none we know of (routers, unregistered ids). A custom/BYOK model is not
 * in the registry, so its user-declared window is the only ceiling we have;
 * without it the 400K compaction default lets a 128K model run straight into
 * its provider's limit.
 */
export function resolveModelInputWindow({
  modelId,
  customModel,
  reasoningEffort,
  inferenceRegion,
}: {
  modelId: string;
  customModel?: Pick<CustomModel, 'maxContextLimit'>;
  reasoningEffort: ReasoningEffort;
  inferenceRegion: InferenceRegion;
}): ModelInputWindow | undefined {
  const declaredWindow = customModel?.maxContextLimit;
  if (declaredWindow !== undefined && declaredWindow > 0) {
    return { maxInputTokens: declaredWindow };
  }
  // Routers have no window of their own; pass the routed concrete model.
  const resolved = resolveModelId(modelId);
  if (resolved === undefined || isRouterModel(resolved)) return undefined;
  const model = getLLMModel({
    modelId: resolved,
    reasoningEffort,
    inferenceRegion,
  });
  return {
    maxInputTokens: model.maxInputTokens,
    defaultCompactionLimit: model.defaultCompactionLimit,
  };
}

/**
 * Get the raw model config without computed limits.
 * Use this when you need access to the closures (contextLimits, thinking, apiRequest).
 */
export function getLLMConfig({
  modelId,
}: {
  modelId: ModelID;
}): LLMModelConfig {
  return getModel(modelId);
}

// ============ MODEL PROVIDER UTILITIES ============

/**
 * Provider for a concrete model id (apiModelProvider if set, else provider).
 * Internal: callers at the loose boundary use resolveProviderForSelection.
 */
function getModelProvider(modelId: ConcreteModelID): ModelProvider {
  if (modelId.startsWith('custom:')) {
    return ModelProvider.GENERIC_CHAT_COMPLETION_API;
  }

  const resolvedId = resolveModelId(modelId);
  if (resolvedId) {
    const modelConfig = MODEL_REGISTRY[resolvedId];
    if (modelConfig) {
      return modelConfig.apiModelProvider ?? modelConfig.provider;
    }
  }

  return ModelProvider.GENERIC_CHAT_COMPLETION_API;
}

function modelSupportsImages(modelId: ConcreteModelID): boolean {
  if (modelId.startsWith('custom:')) {
    return false;
  }

  const resolvedId = resolveModelId(modelId);
  if (resolvedId) {
    const modelConfig = MODEL_REGISTRY[resolvedId];
    if (modelConfig) {
      return modelConfig.images !== false;
    }
  }

  return false;
}

function isRouterModelID(id: string): id is RouterID {
  return ROUTER_MODEL_IDS.some((r) => r === id);
}

function isModelIDValue(id: string): boolean {
  return Object.values(ModelID).some((enumValue) => enumValue === id);
}

function isBuiltInModelID(id: string): id is BuiltInModelID {
  return !isRouterModelID(id) && isModelIDValue(id);
}

function willModelSwitchLoseImageSupport({
  currentModelId,
  newModelId,
}: {
  currentModelId: ConcreteModelID;
  newModelId: ConcreteModelID;
}): boolean {
  return (
    modelSupportsImages(currentModelId) && !modelSupportsImages(newModelId)
  );
}

function willModelSwitchRequireCompaction({
  currentModelId,
  newModelId,
  getCustomModelProvider,
}: {
  currentModelId: ConcreteModelID;
  newModelId: ConcreteModelID;
  getCustomModelProvider?: (modelId: CustomModelID) => ModelProvider;
}): boolean {
  if (getModelProvider(currentModelId) !== getModelProvider(newModelId)) {
    return true;
  }
  if (getCustomModelProvider === undefined) return false;
  const wireProvider = (modelId: ConcreteModelID) =>
    isCustomModelID(modelId)
      ? getCustomModelProvider(modelId)
      : getModelProvider(modelId);
  return wireProvider(currentModelId) !== wireProvider(newModelId);
}

// ============ FAST MODE UTILITIES ============

const FAST_VARIANT_BY_BASE = new Map<ModelID, ModelID>();
for (const model of Object.values(MODEL_REGISTRY)) {
  // The first registered variant is the /fast default. Additional tiers,
  // including explicitly selected Ultrafast models, must not replace it.
  if (model.baseVariant && !FAST_VARIANT_BY_BASE.has(model.baseVariant)) {
    FAST_VARIANT_BY_BASE.set(model.baseVariant, model.id);
  }
}

export function getFastVariant(modelId: string): string | undefined {
  const resolvedId = resolveModelId(modelId);
  return resolvedId ? FAST_VARIANT_BY_BASE.get(resolvedId) : undefined;
}

export function getBaseVariant(modelId: string): string | undefined {
  const resolvedId = resolveModelId(modelId);
  return resolvedId ? MODEL_REGISTRY[resolvedId]?.baseVariant : undefined;
}

/**
 * The standard service-tier model a fast or flex variant belongs to, or the
 * model itself. A caller that cannot request a service tier, such as the
 * Images API running an SVG author, runs and bills the standard model.
 */
export function getStandardTierModelId(modelId: ModelID): ModelID {
  const { baseVariant, inheritsPolicyFrom } = MODEL_REGISTRY[modelId];
  return baseVariant ?? inheritsPolicyFrom ?? modelId;
}

let modelIdsByProviderModelName: ReadonlyMap<string, ModelID[]> | undefined;

/**
 * Every name an API provider or connected account (OpenRouter, Vercel AI
 * Gateway, GitHub Copilot) addresses a registry model by, lowercased, with the
 * models it names. Built on first use; the registry does not change at runtime.
 */
function getModelIdsByProviderModelName(): ReadonlyMap<string, ModelID[]> {
  if (modelIdsByProviderModelName) return modelIdsByProviderModelName;
  const index = new Map<string, ModelID[]>();
  const add = (name: string | undefined, modelId: ModelID) => {
    if (name === undefined) return;
    const key = name.toLowerCase();
    const models = index.get(key);
    if (!models) index.set(key, [modelId]);
    else if (!models.includes(modelId)) models.push(modelId);
  };
  for (const { id } of Object.values(MODEL_REGISTRY)) {
    for (const apiProvider of Object.values(ApiProvider)) {
      add(resolveApiProviderModelId(id, apiProvider), id);
    }
    add(OPENROUTER_BYOK_MODEL_IDS[id], id);
    add(VERCEL_AI_GATEWAY_MODEL_IDS[id], id);
    add(GITHUB_COPILOT_MODEL_ROUTES[id]?.upstreamModelId, id);
  }
  modelIdsByProviderModelName = index;
  return index;
}

/**
 * The registry model an API provider or connected account serves under
 * `name`, whichever provider that is, compared case-insensitively. Fast and
 * flex variants share their standard model's name, and retired models can be
 * redirected onto a successor's, so those resolve to the live standard model.
 * Undefined when no provider uses the name, or when it names more than one
 * model.
 */
export function resolveModelIdForProviderModelName(
  name: string
): ModelID | undefined {
  const named =
    getModelIdsByProviderModelName().get(name.trim().toLowerCase()) ?? [];
  const live = named.filter(
    (modelId) => MODEL_REGISTRY[modelId].deprecation === undefined
  );
  const standards = (live.length > 0 ? live : named).map(
    getStandardTierModelId
  );
  const [standard] = standards;
  return standards.every((modelId) => modelId === standard)
    ? standard
    : undefined;
}

/**
 * Upgrade target for a concrete model, expressed as a base model. The map is
 * keyed by base models; fast-variant inputs are normalized through their base
 * model. Callers preserving a fast running model re-apply `getFastVariant` to
 * the returned target.
 */
export function getSessionModelUpgradeTarget(
  modelId: string
): BuiltInModelID | undefined {
  const baseModelId = getBaseVariant(modelId) ?? modelId;
  for (const [from, to] of Object.entries(SESSION_MODEL_UPGRADE_TARGETS)) {
    if (from === baseModelId && to !== undefined) return to;
  }
  return undefined;
}

// ============ MODEL COMPATIBILITY ============

export function isAnthropicModel(modelId: ConcreteModelID): boolean {
  return getModelProvider(modelId) === ModelProvider.ANTHROPIC;
}

// ============ MODEL SELECTION VALIDATORS ============

export { isCustomModelID };

/** Collapse user-authored model ids before writing them to Factory telemetry. */
export function loggableModelRef(
  modelId: string | undefined
): string | undefined {
  if (modelId === undefined) return undefined;
  if (isBuiltInModelID(modelId)) return modelId;
  return isCustomModelID(modelId) ? 'custom' : 'unknown';
}

function isConcreteModelID(id: string): id is ConcreteModelID {
  return isBuiltInModelID(id) || isCustomModelID(id);
}

function isUserModelSelection(id: string): id is UserModelSelection {
  return isCustomModelID(id) || isModelIDValue(id);
}

/** Narrow an untrusted value to a user-selectable id, else `undefined`. */
export function parseUserModelSelection(
  raw: unknown
): UserModelSelection | undefined {
  if (typeof raw !== 'string') return undefined;
  return isUserModelSelection(raw) ? raw : undefined;
}

/** Narrow an untrusted value to an engine-dispatchable id, else `undefined`. */
export function parseConcreteModelID(
  raw: unknown
): ConcreteModelID | undefined {
  if (typeof raw !== 'string') return undefined;
  return isConcreteModelID(raw) ? raw : undefined;
}

/** Narrow an untrusted value to a built-in, non-router model id. */
export function parseBuiltInModelID(raw: unknown): BuiltInModelID | undefined {
  if (typeof raw !== 'string') return undefined;
  return isBuiltInModelID(raw) ? raw : undefined;
}

/**
 * The built-in an already-found custom model behaves like (see
 * {@link resolveCustomModelCapabilityId}), or `undefined` when it has none.
 */
export function resolveCustomModelBuiltInId(
  customModel: Pick<CustomModel, 'model' | 'baseModelId'> | null | undefined
): BuiltInModelID | undefined {
  return parseBuiltInModelID(
    customModel && resolveCustomModelCapabilityId(customModel)
  );
}

/**
 * The model whose card a model uses: its own, else its slot's main model, so
 * a slot fallback without a card inherits the card of the model it stands in
 * for.
 */
function getModelCardOwner(modelId: ModelID): BuiltInModelID | undefined {
  const builtInModelId = parseBuiltInModelID(modelId);
  if (builtInModelId === undefined) return undefined;
  if (MODEL_CARDS[builtInModelId] !== undefined) return builtInModelId;
  const slotHead = getFactoryRouterCandidateSlotHead(builtInModelId);
  return MODEL_CARDS[slotHead] !== undefined ? slotHead : undefined;
}

/**
 * The built-in whose Factory card {@link getFactoryModelCard} returns for a
 * model, which is not the model itself when it borrows a card.
 */
export function getFactoryModelCardOwner(
  modelId: BuiltInModelID
): BuiltInModelID | undefined {
  const { baseVariant } = getLLMConfig({ modelId });
  return (
    getModelCardOwner(modelId) ??
    (baseVariant !== undefined ? getModelCardOwner(baseVariant) : undefined)
  );
}

/**
 * Factory's capability card for a model. Fast variants share their base
 * model's card: capabilities are identical, only speed and cost differ.
 */
export function getFactoryModelCard(
  modelId: BuiltInModelID
): string | undefined {
  const owner = getFactoryModelCardOwner(modelId);
  return owner === undefined ? undefined : MODEL_CARDS[owner];
}

/**
 * Switch-effect prediction for two raw (possibly router/unknown) selections.
 * A side that can't narrow to a concrete id forces compaction (its provider
 * can't be compared statically) and makes no image-loss claim.
 *
 * A custom model counts as chat completions, so a switch between it and a
 * built-in Anthropic or OpenAI model always compacts. Only the caller's
 * settings know the API a custom model is configured with:
 * `getCustomModelProvider` returns it, and a switch whose sides then speak
 * different APIs compacts too.
 */
export function predictSelectionSwitchEffects(
  currentModelId: string,
  newModelId: string,
  getCustomModelProvider?: (modelId: CustomModelID) => ModelProvider
): { requiresCompaction: boolean; losingImageSupport: boolean } {
  const current = parseConcreteModelID(currentModelId);
  const next = parseConcreteModelID(newModelId);
  if (current === undefined || next === undefined) {
    return { requiresCompaction: true, losingImageSupport: false };
  }
  return {
    requiresCompaction: willModelSwitchRequireCompaction({
      currentModelId: current,
      newModelId: next,
      getCustomModelProvider,
    }),
    losingImageSupport: willModelSwitchLoseImageSupport({
      currentModelId: current,
      newModelId: next,
    }),
  };
}

/**
 * The first classifier ladder entry whose model is not excluded, or
 * `undefined` when every entry is. Live Local Signals and signals-async share
 * this one rule so a ladder reads the same way on both paths; each caller
 * owns what "excluded" means (a model the user's policy blocks, a model the
 * proxy refused earlier in the same run) and what to do when nothing is left.
 */
export function selectClassifierModel<T extends ClassifierModelCandidate>(
  candidates: readonly T[],
  excluded: ReadonlySet<string>
): T | undefined {
  return candidates.find((candidate) => !excluded.has(candidate.modelId));
}

/** Provider for a raw selection; unknown/router falls back to generic chat. */
export function resolveProviderForSelection(modelId: string): ModelProvider {
  const managedModel = getModelRegistryEntry(modelId);
  if (managedModel?.managedInferenceOnly) {
    return managedModel.apiModelProvider ?? managedModel.provider;
  }
  const concrete = parseConcreteModelID(modelId);
  return concrete !== undefined
    ? getModelProvider(concrete)
    : ModelProvider.GENERIC_CHAT_COMPLETION_API;
}

/**
 * Built-in models a customer may point a custom-model entry at (via
 * `baseModelId`): concrete CLI models whose identity is public and that
 * Factory still serves, in CLI display order. Router pseudo-models, Shield
 * classifiers, and `unreleased` models are excluded with no opt-in (see
 * `resolveDisclosableModelId`), so a codename cannot leak through a BYOK
 * configuration or a test fixture. Hard-deprecated models are excluded too:
 * Factory redirects them to a fallback and providers retire the upstream
 * IDs, so pointing a customer's own key at one only reproduces the
 * provider's 404. Soft deprecation (a sunset date alone) keeps a model
 * eligible for as long as it is served.
 */
export function listByokEligibleBuiltInModels(): BuiltInModelID[] {
  return CLI_MODEL_ORDER.flatMap((modelId) => {
    if (resolveDisclosableModelId(modelId) === undefined) return [];
    if (MODEL_REGISTRY[modelId].deprecation?.hard !== undefined) return [];
    const builtInModelId = parseBuiltInModelID(modelId);
    return builtInModelId ? [builtInModelId] : [];
  });
}

/**
 * BYOK-eligible built-in models the registry declares `apiProvider` for, in
 * CLI display order. Unlike `getModelsForApiProvider`, this excludes
 * non-public models and answers the routing fact (Factory serves the model
 * through that provider), not the wire protocol the model speaks: a model
 * can speak the Anthropic protocol without being listed under
 * `ApiProvider.ANTHROPIC`.
 */
export function listByokModelsForApiProvider(
  apiProvider: ApiProvider
): BuiltInModelID[] {
  return listByokEligibleBuiltInModels().filter((modelId) =>
    MODEL_REGISTRY[modelId].apiProviders.includes(apiProvider)
  );
}
