import { ModelID } from '@factory/droid-sdk-core/protocol/llm';
import { isPlaceholderCustomModelApiKey } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';

import {
  CLI_MODELS,
  getLLMConfig,
  getModelConfig,
  isCustomModelID,
  isModelAvailableInRegion,
} from '../llm';
import {
  buildCustomModelId,
  findCustomModel,
  getStableCustomModelEntries,
  getCustomModelReasoningMetadata,
} from './customModels';
import {
  isLatestModelAlias,
  MODEL_REGISTRY,
  resolveLatestModelAlias,
  resolveModelId,
} from '../llm/model-registry';

import type {
  FeatureFlagFetcher,
  ModelAvailabilityDecision,
  ResolvedAvailableModels,
} from './types';
import type {
  HardDeprecatedModelFallbackResolution,
  IsFeatureFlagEnabled,
  LLMModelConfig,
} from '../llm/types';
import type { CustomModel, ManagedCustomModel } from '@factory/common/settings';
import type { InferenceRegion } from '@factory/common/shared';
import type { AvailableModelConfig } from '@factory/droid-sdk-core/protocol/droid';

type HardDeprecationConfig = NonNullable<
  NonNullable<LLMModelConfig['deprecation']>['hard']
>;
type HardDeprecationFlag = NonNullable<HardDeprecationConfig['featureFlag']>;

function resolveRegistryModelId(modelId: string): ModelID | undefined {
  if (modelId in MODEL_REGISTRY) return modelId as ModelID;
  return resolveModelId(modelId);
}

/**
 * Whether this build knows the model `modelId` names: a registry id or
 * compatibility alias, a latest-model alias with at least one candidate, or
 * one of `customModels`. Settings readers treat any other stored id as unset,
 * so a value from a newer client or a typo falls through to the next level.
 */
export function isRecognizedModelId(
  modelId: string,
  customModels: CustomModel[]
): boolean {
  if (isCustomModelID(modelId)) {
    return findCustomModel(modelId, customModels) !== null;
  }
  if (isLatestModelAlias(modelId)) {
    return resolveLatestModelAlias(modelId, () => true) !== undefined;
  }
  return resolveModelId(modelId) !== undefined;
}

function buildCustomAvailableModel({
  id,
  displayName,
  model,
  provider,
  reasoningEffort,
  noImageSupport,
  baseModelId,
  credentialSource,
}: Pick<
  ManagedCustomModel,
  | 'model'
  | 'provider'
  | 'reasoningEffort'
  | 'noImageSupport'
  | 'baseModelId'
  | 'credentialSource'
> & {
  id: string;
  displayName: string;
}): AvailableModelConfig {
  return {
    id,
    displayName,
    shortDisplayName: displayName,
    modelProvider: provider,
    ...getCustomModelReasoningMetadata({
      reasoningEffort,
      model,
      baseModelId,
    }),
    isCustom: true,
    credentialSource,
    noImageSupport,
  };
}

export function getHardDeprecatedModelFlag(
  modelId: string
): HardDeprecationFlag | undefined {
  const resolvedModelId = resolveRegistryModelId(modelId);
  if (!resolvedModelId) return undefined;
  return MODEL_REGISTRY[resolvedModelId]?.deprecation?.hard?.featureFlag;
}

function getHardDeprecationFallbackModelId(
  modelId: string
): ModelID | undefined {
  const resolvedModelId = resolveRegistryModelId(modelId);
  if (!resolvedModelId) return undefined;
  return MODEL_REGISTRY[resolvedModelId]?.deprecation?.hard?.fallbackModelId;
}

export function resolveHardDeprecatedModelFallbackCore(
  modelId: string,
  options: {
    getFlag: (flag: HardDeprecationFlag) => boolean;
    isCandidateAvailable?: (candidateModelId: ModelID) => boolean;
    isCandidateAllowed?: (candidateModelId: ModelID) => boolean;
  }
): HardDeprecatedModelFallbackResolution | null {
  const deprecatedModelId = resolveRegistryModelId(modelId);
  if (!deprecatedModelId) return null;

  const hardDeprecation = MODEL_REGISTRY[deprecatedModelId]?.deprecation?.hard;
  if (
    !hardDeprecation ||
    (hardDeprecation.featureFlag &&
      !options.getFlag(hardDeprecation.featureFlag))
  ) {
    return null;
  }

  const resolveFallbackCandidate = (
    candidateModelId: ModelID,
    seenModelIds: ReadonlySet<ModelID>
  ): ModelID | undefined => {
    if (seenModelIds.has(candidateModelId)) {
      return undefined;
    }

    const candidateConfig = MODEL_REGISTRY[candidateModelId];
    if (!candidateConfig) {
      return undefined;
    }

    const nextSeenModelIds = new Set(seenModelIds).add(candidateModelId);
    const candidateHardDeprecation = candidateConfig.deprecation?.hard;
    if (
      candidateHardDeprecation &&
      (!candidateHardDeprecation.featureFlag ||
        options.getFlag(candidateHardDeprecation.featureFlag))
    ) {
      const nextFallbackModelId =
        getHardDeprecationFallbackModelId(candidateModelId);
      return nextFallbackModelId
        ? resolveFallbackCandidate(nextFallbackModelId, nextSeenModelIds)
        : undefined;
    }

    if (candidateConfig.deprecation) return undefined;

    if (
      options.isCandidateAvailable &&
      !options.isCandidateAvailable(candidateModelId)
    ) {
      return undefined;
    }

    const isCandidateAllowed =
      options.isCandidateAllowed?.(candidateModelId) ?? true;
    return isCandidateAllowed ? candidateModelId : undefined;
  };

  const fallbackCandidateModelId =
    getHardDeprecationFallbackModelId(deprecatedModelId);
  return {
    deprecatedModelId,
    fallbackModelId: fallbackCandidateModelId
      ? resolveFallbackCandidate(
          fallbackCandidateModelId,
          new Set([deprecatedModelId])
        )
      : undefined,
  };
}

function resolveFlagAvailability(
  modelId: ModelID,
  flags: Record<string, boolean>
): ModelAvailabilityDecision {
  const config = getLLMConfig({ modelId });
  const modelFeatureFlag = config.featureFlag;
  if (
    modelFeatureFlag &&
    !(flags[modelFeatureFlag.statsigName] ?? modelFeatureFlag.defaultValue)
  ) {
    return {
      modelId,
      available: false,
      cause: 'feature-flag-disabled',
      flagName: modelFeatureFlag.statsigName,
    };
  }

  const hardDeprecation = config.deprecation?.hard;
  const hardDeprecationFeatureFlag = hardDeprecation?.featureFlag;
  if (
    hardDeprecation &&
    (!hardDeprecationFeatureFlag ||
      (flags[hardDeprecationFeatureFlag.statsigName] ??
        hardDeprecationFeatureFlag.defaultValue))
  ) {
    return {
      modelId,
      available: false,
      cause: 'hard-deprecated',
      ...(hardDeprecationFeatureFlag
        ? { flagName: hardDeprecationFeatureFlag.statsigName }
        : {}),
    };
  }

  return {
    modelId,
    available: true,
    ...(modelFeatureFlag ? { flagName: modelFeatureFlag.statsigName } : {}),
  };
}

/**
 * Filter models based on feature flags
 */
export function filterModelsByFlags(flags: Record<string, boolean>): ModelID[] {
  return CLI_MODELS.filter(
    (modelId) => resolveFlagAvailability(modelId, flags).available
  );
}

/**
 * Get models enabled by default (sync - safe fallback when feature flags unavailable)
 */
export function getDefaultEnabledModels(): ModelID[] {
  return filterModelsByFlags({});
}

/**
 * Filter models by inference region. Drops models with no
 * region-eligible backend (e.g. Fireworks-only models on EU).
 *
 * `isFeatureFlagEnabled` gates flag-gated region overrides; omit it to
 * evaluate only ungated region availability.
 */
export function filterModelsByRegion(
  modelIds: ModelID[],
  inferenceRegion: InferenceRegion,
  isFeatureFlagEnabled?: IsFeatureFlagEnabled
): ModelID[] {
  return modelIds.filter((id) =>
    isModelAvailableInRegion(id, inferenceRegion, isFeatureFlagEnabled)
  );
}

/**
 * Resolve the flag-enabled model set together with the flags map used to
 * derive it, so region filtering can also evaluate flag-gated region
 * overrides. Falls back to compiled-in defaults when the fetch fails.
 * Accepts a feature flag fetcher function so both CLI and daemon can use it.
 */
async function resolveFeatureFlags(
  fetchFeatureFlags: FeatureFlagFetcher
): Promise<Record<string, boolean> | undefined> {
  try {
    return await fetchFeatureFlags();
  } catch (err) {
    logWarn('Failed to fetch feature flags for model availability', {
      cause: err,
    });
    return undefined;
  }
}

function resolveBuiltInAvailability(
  flags: Record<string, boolean> | undefined,
  inferenceRegion: InferenceRegion
): ModelAvailabilityDecision[] {
  const isFeatureFlagEnabled: IsFeatureFlagEnabled | undefined = flags
    ? (flag) => flags[flag.statsigName] ?? flag.defaultValue
    : undefined;

  return CLI_MODELS.map((modelId) => {
    const flagDecision = resolveFlagAvailability(modelId, flags ?? {});
    if (!flagDecision.available) return flagDecision;
    if (
      !isModelAvailableInRegion(modelId, inferenceRegion, isFeatureFlagEnabled)
    ) {
      return {
        modelId,
        available: false,
        cause: 'region-unavailable',
      };
    }
    return flagDecision;
  });
}

/**
 * Resolve the public model response together with typed built-in availability
 * provenance for diagnostics and settings resolution events.
 */
export async function resolveAvailableModelsForResponse(
  fetchFeatureFlags: FeatureFlagFetcher,
  customModels: CustomModel[],
  inferenceRegion: InferenceRegion
): Promise<ResolvedAvailableModels> {
  const flags = await resolveFeatureFlags(fetchFeatureFlags);
  const builtInDecisions = resolveBuiltInAvailability(flags, inferenceRegion);
  const builtInModelIds = builtInDecisions
    .filter((decision) => decision.available)
    .map((decision) => decision.modelId);

  const builtInModels: AvailableModelConfig[] = builtInModelIds.map((id) => {
    const config = getModelConfig(id);
    return {
      ...config,
      isCustom: false,
    };
  });

  const customModelConfigs = customModels.map((model) =>
    buildCustomAvailableModel(model)
  );

  return {
    models: [...builtInModels, ...customModelConfigs],
    builtInDecisions,
  };
}

/**
 * Convert org-managed custom model definitions into the same public model
 * metadata shape returned by a daemon. Managed settings may omit generated
 * IDs, so derive them with the same stable algorithm used by settings parsing.
 */
export function getAvailableManagedCustomModels(
  customModels: readonly ManagedCustomModel[]
): AvailableModelConfig[] {
  const configuredModels = customModels.filter(
    (model) => !isPlaceholderCustomModelApiKey(model.apiKey)
  );
  const entries = getStableCustomModelEntries(
    configuredModels,
    (model) => model.displayName ?? model.model
  );
  return entries.map(({ model, displayName, stableIndex }) =>
    buildCustomAvailableModel({
      id: model.id ?? buildCustomModelId(displayName, stableIndex),
      displayName,
      model: model.model,
      provider: model.provider,
      reasoningEffort: model.reasoningEffort,
      noImageSupport: model.noImageSupport,
      baseModelId: model.baseModelId,
      credentialSource: model.credentialSource,
    })
  );
}

/**
 * Resolve a pinned `custom:*` ID back to the org-managed row it names, using
 * the same placeholder filtering and stable-index ID derivation as
 * {@link getAvailableManagedCustomModels} so the two stay inverse operations.
 * Returns null when the ID belongs to no org-managed model (e.g. it is
 * defined only in one machine's local settings).
 */
export function findManagedCustomModel(
  modelId: string,
  customModels: readonly ManagedCustomModel[]
): ManagedCustomModel | null {
  const configuredModels = customModels.filter(
    (model) => !isPlaceholderCustomModelApiKey(model.apiKey)
  );
  const entries = getStableCustomModelEntries(
    configuredModels,
    (model) => model.displayName ?? model.model
  );
  return (
    entries.find(
      ({ model, displayName, stableIndex }) =>
        (model.id ?? buildCustomModelId(displayName, stableIndex)) === modelId
    )?.model ?? null
  );
}

/**
 * Format available models for the session init/load/settings response.
 * Combines built-in models (feature-flag + region filtered) with custom
 * BYOK models. Callers pass their own `inferenceRegion` (each host knows its
 * own — the helper stays explicit, no hidden global reads).
 */
export async function getAvailableModelsForResponse(
  fetchFeatureFlags: FeatureFlagFetcher,
  customModels: CustomModel[],
  inferenceRegion: InferenceRegion
): Promise<AvailableModelConfig[]> {
  return (
    await resolveAvailableModelsForResponse(
      fetchFeatureFlags,
      customModels,
      inferenceRegion
    )
  ).models;
}
