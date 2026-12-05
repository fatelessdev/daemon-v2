import { FactoryFeatureFlags } from '@factory/common/feature-flags';

import { DECISION_MODEL_REGISTRY } from '../decision-models/constants';
import {
  getShieldModel,
  getShieldProvidersForRegion,
  isShieldModelId,
  SHIELD_MODEL_REGISTRY,
} from '../droid-shield';
import {
  getImageModel,
  getImageModelTransportProvider,
  isImageModelAvailableInRegion,
  isImageModelId,
} from '../image-models';
import { IMAGE_MODEL_REGISTRY } from '../image-models/constants';
import {
  getAvailableProvidersForModel,
  getCompiledModelRegistryEntry,
  getLLMConfig,
  resolveApiProviderModelId,
  resolveModelId,
  resolveProviderForSelection,
} from '../llm';
import { MODEL_REGISTRY } from '../llm/model-registry';
import { providerUsesRegistryModelIds } from '../llm/provider-registry';
import {
  getTranscriptionModel,
  getTranscriptionModelTransportProvider,
  isTranscriptionModelAvailableInRegion,
  isTranscriptionModelId,
} from '../transcription-models';
import { TRANSCRIPTION_MODEL_REGISTRY } from '../transcription-models/constants';

import type { IsFeatureFlagEnabled } from '../llm/types';
import type {
  ModelRegistries,
  NonChatModelConfig,
  NonChatModelId,
  ProxyModelConfig,
  ProxyModelGateFlags,
} from './types';
import type { FactoryFeatureFlag } from '@factory/common/feature-flags';
import type { ProxyModelId } from '@factory/common/llm';
import type { InferenceRegion } from '@factory/common/shared';
import type {
  ApiProvider,
  ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';

/**
 * Every model registry, keyed by kind. The `satisfies` clause is the shared
 * contract: an entry missing a field every registry shares fails to compile.
 */
const MODEL_REGISTRIES = {
  chat: MODEL_REGISTRY,
  shield: SHIELD_MODEL_REGISTRY,
  image: IMAGE_MODEL_REGISTRY,
  transcription: TRANSCRIPTION_MODEL_REGISTRY,
  decision: DECISION_MODEL_REGISTRY,
} satisfies ModelRegistries;

/**
 * Whether `modelId` names a proxy model outside the chat registry. These ids
 * match exactly, so check this before any chat lookup that resolves aliases.
 */
export function isNonChatModelId(modelId: string): modelId is NonChatModelId {
  return (
    isShieldModelId(modelId) ||
    isImageModelId(modelId) ||
    isTranscriptionModelId(modelId)
  );
}

/** Registry config of a proxy model outside the chat registry. */
export function getNonChatModelConfig(
  modelId: NonChatModelId
): NonChatModelConfig {
  if (isImageModelId(modelId)) return getImageModel(modelId);
  return isTranscriptionModelId(modelId)
    ? getTranscriptionModel(modelId)
    : getShieldModel(modelId);
}

/**
 * {@link resolveModelId} across every proxy model registry. Ids outside the
 * chat registry match exactly; chat ids keep alias and tier resolution.
 */
export function resolveProxyModelId(modelId: string): ProxyModelId | undefined {
  if (isNonChatModelId(modelId)) return modelId;
  return resolveModelId(modelId);
}

/** Every proxy model id, across registries. */
export function listProxyModelIds(): ProxyModelId[] {
  return [
    ...Object.values(MODEL_REGISTRIES.chat),
    ...Object.values(MODEL_REGISTRIES.shield),
    ...Object.values(MODEL_REGISTRIES.image),
    ...Object.values(MODEL_REGISTRIES.transcription),
  ].map(({ id }) => id);
}

/**
 * {@link resolveApiProviderModelId} across registries. A provider that takes
 * registry ids verbatim receives a non-chat id unchanged, as it did when these
 * models sat in the chat registry, and rejects an id it does not serve.
 */
export function resolveProxyApiProviderModelId(
  modelId: ProxyModelId,
  apiProvider: ApiProvider
): string | undefined {
  if (!isNonChatModelId(modelId)) {
    return resolveApiProviderModelId(modelId, apiProvider);
  }
  return providerUsesRegistryModelIds(apiProvider) ? modelId : undefined;
}

/** Registry config of a proxy model; throws for unknown chat ids. */
export function getProxyModelConfig(modelId: ProxyModelId): ProxyModelConfig {
  return isNonChatModelId(modelId)
    ? getNonChatModelConfig(modelId)
    : getLLMConfig({ modelId });
}

/**
 * {@link resolveProviderForSelection} across registries: the provider family
 * a raw model id is attributed to.
 */
export function resolveProxyModelProvider(modelId: string): ModelProvider {
  if (isImageModelId(modelId)) return getImageModelTransportProvider(modelId);
  if (isTranscriptionModelId(modelId)) {
    return getTranscriptionModelTransportProvider(modelId);
  }
  return isShieldModelId(modelId)
    ? getShieldModel(modelId).apiModelProvider
    : resolveProviderForSelection(modelId);
}

/** Providers that may serve `modelId` in `inferenceRegion`. */
export function getProxyModelProvidersForRegion(
  modelId: ProxyModelId,
  inferenceRegion: InferenceRegion,
  isFeatureFlagEnabled?: IsFeatureFlagEnabled
): ApiProvider[] {
  if (isImageModelId(modelId)) {
    return isImageModelAvailableInRegion(modelId, inferenceRegion)
      ? [...getImageModel(modelId).apiProviders]
      : [];
  }
  if (isTranscriptionModelId(modelId)) {
    return isTranscriptionModelAvailableInRegion(modelId, inferenceRegion)
      ? [...getTranscriptionModel(modelId).apiProviders]
      : [];
  }
  return isShieldModelId(modelId)
    ? getShieldProvidersForRegion(modelId, inferenceRegion)
    : getAvailableProvidersForModel(
        modelId,
        inferenceRegion,
        isFeatureFlagEnabled
      );
}

/** The flags admitting `modelId` in `inferenceRegion` reads. */
export function getProxyModelGateFlags(
  modelId: ProxyModelId,
  inferenceRegion: InferenceRegion
): ProxyModelGateFlags {
  // Image models are gated by managed settings, not feature flags, and
  // transcription models are ungated.
  if (isImageModelId(modelId) || isTranscriptionModelId(modelId)) return {};
  if (isShieldModelId(modelId)) {
    return { model: getShieldModel(modelId).featureFlag };
  }
  const config = getLLMConfig({ modelId });
  return {
    model: config.featureFlag,
    hardDeprecation: config.deprecation?.hard?.featureFlag,
    regionOverride: config.regionOverrides?.[inferenceRegion]?.featureFlag,
  };
}

/**
 * Every flag a model gate reads in `inferenceRegion`, across registries.
 * Prem's managed inference evaluates gates from a server-built snapshot of
 * this set and fails closed on a flag missing from it.
 */
export function listModelGateFlags(
  inferenceRegion: InferenceRegion,
  { includeRuntimeLaunches = true }: { includeRuntimeLaunches?: boolean } = {}
): FactoryFeatureFlag[] {
  // Decision models share one route gate instead of per-model flags.
  const flags = new Map<string, FactoryFeatureFlag>([
    [
      FactoryFeatureFlags.DecisionModels.statsigName,
      FactoryFeatureFlags.DecisionModels,
    ],
  ]);
  for (const modelId of listProxyModelIds()) {
    // Launch gates name unreleased models; only Factory-managed Prem may
    // learn them.
    const isLaunch =
      !isNonChatModelId(modelId) && !getCompiledModelRegistryEntry(modelId);
    if (isLaunch && !includeRuntimeLaunches) continue;
    const gateFlags = getProxyModelGateFlags(modelId, inferenceRegion);
    for (const flag of Object.values(gateFlags)) {
      if (flag) flags.set(flag.statsigName, flag);
    }
  }
  return [...flags.values()];
}
