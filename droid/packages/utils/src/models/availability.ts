import { ModelID } from '@factory/droid-sdk-core/protocol/llm';
import { isPlaceholderCustomModelApiKey } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';

import {
  CLI_MODELS,
  getLLMConfig,
  getModelConfig,
  isAvailableInCLI,
  isCustomModelID,
  isModelAvailableInRegion,
  resolveCustomModelBuiltInId,
} from '../llm';
import {
  getLatestModelAliasCandidates,
  isLatestModelAlias,
  MODEL_REGISTRY,
  resolveLatestModelAlias,
  resolveModelId,
} from '../llm/model-registry';
import {
  buildCustomModelId,
  findCustomModel,
  findLatestModelAliasCustomModel,
  getCustomModelCatalogId,
  getCustomModelRequestId,
  getStableCustomModelEntries,
  getCustomModelReasoningMetadata,
} from './customModels';

import type {
  HardDeprecatedModelFallbackResolution,
  IsFeatureFlagEnabled,
  LLMModelConfig,
} from '../llm/types';
import type {
  FeatureFlagFetcher,
  LatestModelAliasCustomModel,
  LatestModelAliasOptions,
  LatestModelAliasReadOptions,
  ManagedCustomModelRow,
  ModelAvailabilityDecision,
  ResolvedAvailableModels,
} from './types';
import type { FactoryFeatureFlag } from '@factory/common/feature-flags';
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
 * Canonicalize supported saved IDs before selecting a fallback. Latest aliases
 * stay unpinned, and hidden built-in aliases retain the CLI's unknown-id path.
 * A custom row reads as its {@link getCustomModelRequestId}, so a legacy row
 * keeps an id later lookups still resolve.
 */
export function resolveCanonicalModelIdForRead(
  modelId: string,
  customModels: CustomModel[]
): string {
  if (isCustomModelID(modelId)) {
    const customModel = findCustomModel(modelId, customModels);
    return customModel ? getCustomModelRequestId(customModel) : modelId;
  }
  if (isLatestModelAlias(modelId)) return modelId;
  const canonical = resolveModelId(modelId);
  return canonical && isAvailableInCLI(canonical) ? canonical : modelId;
}

/**
 * Pin a latest alias against a host's current catalog, policy, and custom
 * rows. Each candidate runs on its Factory model when the host can, else on a
 * custom row confirmed to run it, before the next candidate is tried. A custom
 * pick is named by its {@link getCustomModelRequestId}.
 */
export function resolveAvailableLatestModelAlias<
  T extends LatestModelAliasCustomModel,
>(
  modelId: string,
  {
    customModels,
    factoryModelsSelectable,
    isCandidateAvailable,
    isCandidateAllowed,
    isCustomModelAllowed = () => true,
  }: LatestModelAliasOptions<T>
): string | undefined {
  for (const candidate of getLatestModelAliasCandidates(modelId) ?? []) {
    if (
      factoryModelsSelectable &&
      isCandidateAvailable(candidate) &&
      isCandidateAllowed(candidate)
    ) {
      return candidate;
    }
    const custom = findLatestModelAliasCustomModel(
      candidate,
      customModels,
      (model) =>
        isCandidateAllowed(getCustomModelRequestId(model)) &&
        isCustomModelAllowed(model)
    );
    if (custom) return getCustomModelRequestId(custom);
  }
  return undefined;
}

/**
 * Read an alias using the Factory default when none of its candidates can run.
 * Policy fallback is a later decision; never persist this read-time substitution.
 */
export function resolveLatestModelAliasForRead(
  modelId: string,
  { pinLatestModelAlias, getDefaultModelId }: LatestModelAliasReadOptions
): string {
  if (!isLatestModelAlias(modelId)) return modelId;
  return pinLatestModelAlias(modelId) ?? getDefaultModelId();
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
  const behavesLikeModelId = resolveCustomModelBuiltInId({
    model,
    baseModelId,
  });
  return {
    id,
    displayName,
    shortDisplayName: displayName,
    modelProvider: provider,
    ...getCustomModelReasoningMetadata({
      reasoningEffort,
      model,
      baseModelId,
      provider,
    }),
    isCustom: true,
    credentialSource,
    upstreamModelId: model.trim(),
    noImageSupport,
    ...(behavesLikeModelId && { behavesLikeModelId }),
  };
}

export function getHardDeprecatedModelFlag(
  modelId: string
): HardDeprecationFlag | undefined {
  const resolvedModelId = resolveRegistryModelId(modelId);
  if (!resolvedModelId) return undefined;
  return MODEL_REGISTRY[resolvedModelId]?.deprecation?.hard?.featureFlag;
}

export function isModelHardDeprecated(
  modelId: string,
  getFlag: (flag: HardDeprecationFlag) => boolean
): boolean {
  const resolvedModelId = resolveRegistryModelId(modelId);
  if (!resolvedModelId) return false;
  const hardDeprecation = MODEL_REGISTRY[resolvedModelId]?.deprecation?.hard;
  return Boolean(
    hardDeprecation &&
    (!hardDeprecation.featureFlag || getFlag(hardDeprecation.featureFlag))
  );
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
  if (
    !deprecatedModelId ||
    !isModelHardDeprecated(deprecatedModelId, options.getFlag)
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
    if (isModelHardDeprecated(candidateModelId, options.getFlag)) {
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

function readModelFlag(
  flags: Record<string, boolean>,
  flag: FactoryFeatureFlag
): boolean {
  const value = Object.hasOwn(flags, flag.statsigName)
    ? flags[flag.statsigName]
    : undefined;
  return typeof value === 'boolean' ? value : flag.defaultValue;
}

function resolveFlagAvailability(
  modelId: ModelID,
  flags: Record<string, boolean>
): ModelAvailabilityDecision {
  const config = getLLMConfig({ modelId });
  const modelFeatureFlag = config.featureFlag;
  if (modelFeatureFlag && !readModelFlag(flags, modelFeatureFlag)) {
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
      readModelFlag(flags, hardDeprecationFeatureFlag))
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
    ? (flag) => readModelFlag(flags, flag)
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
    buildCustomAvailableModel({
      ...model,
      id: getCustomModelCatalogId(model, customModels),
    })
  );

  return {
    models: [...builtInModels, ...customModelConfigs],
    builtInDecisions,
  };
}

/**
 * Org-managed custom models as a runner parses them: rows with a placeholder
 * key dropped, each under its stored id or the one parsing derives with the
 * same stable algorithm, at its position. `entry` is the public model
 * metadata a catalog lists the row by, under its
 * {@link getCustomModelCatalogId} as the runtime catalog lists it.
 */
export function getManagedCustomModelRows(
  customModels: readonly ManagedCustomModel[]
): ManagedCustomModelRow[] {
  const configuredModels = customModels.filter(
    (model) => !isPlaceholderCustomModelApiKey(model.apiKey)
  );
  const rows = getStableCustomModelEntries(
    configuredModels,
    (model) => model.displayName ?? model.model
  ).map(({ model, displayName, index, stableIndex }) => ({
    id: model.id ?? buildCustomModelId(displayName, stableIndex),
    index,
    displayName,
    model: model.model,
    config: model,
  }));
  return rows.map((row) => ({
    ...row,
    entry: buildCustomAvailableModel({
      id: getCustomModelCatalogId(row, rows),
      displayName: row.displayName,
      model: row.config.model,
      provider: row.config.provider,
      reasoningEffort: row.config.reasoningEffort,
      noImageSupport: row.config.noImageSupport,
      baseModelId: row.config.baseModelId,
      credentialSource: row.config.credentialSource,
    }),
  }));
}

/**
 * Convert org-managed custom model definitions into the same public model
 * metadata shape returned by a daemon, listed by the same ids (see
 * {@link getManagedCustomModelRows}).
 */
export function getAvailableManagedCustomModels(
  customModels: readonly ManagedCustomModel[]
): AvailableModelConfig[] {
  return getManagedCustomModelRows(customModels).map(({ entry }) => entry);
}

function findManagedCustomModelRow(
  modelId: string,
  customModels: readonly ManagedCustomModel[]
): ManagedCustomModelRow | undefined {
  const rows = getManagedCustomModelRows(customModels);
  return (
    rows.find((row) => row.id === modelId) ??
    rows.find((row) => row.entry.id === modelId)
  );
}

/**
 * Resolve a pinned `custom:*` ID back to the org-managed row it names: the
 * row stored or derived under that id, else the row
 * {@link getAvailableManagedCustomModels} lists by it. Returns null when the
 * ID belongs to no org-managed model (e.g. it is defined only in one
 * machine's local settings).
 */
export function findManagedCustomModel(
  modelId: string,
  customModels: readonly ManagedCustomModel[]
): ManagedCustomModel | null {
  return findManagedCustomModelRow(modelId, customModels)?.config ?? null;
}

/**
 * The id {@link getAvailableManagedCustomModels} lists the org-managed row
 * `modelId` names by, as {@link findManagedCustomModel} resolves it. A pick
 * saved from an older catalog, which listed a legacy row by its stored id,
 * maps to the id that runs that row now.
 */
export function getManagedCustomModelCatalogId(
  modelId: string,
  customModels: readonly ManagedCustomModel[]
): string | undefined {
  return findManagedCustomModelRow(modelId, customModels)?.entry.id;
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
