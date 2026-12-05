import { defineCustomCandidate } from '@factory/droid-core/model-router';
import { isCustomModelID, resolveModelCapabilities } from '@factory/utils/llm';
import {
  findCustomModel,
  getCustomModelReasoningMetadata,
} from '@factory/utils/models';
import { createFactoryRouterServing } from '@factory/utils/models/policy';
import { getIndependentCustomCandidates } from '@factory/utils/settings';

import { getRuntimeAuthConfig } from '@/environment';
import { isModelAllowed } from '@/models/availability';
import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import { getSettingsService } from '@/services/SettingsService';

import type { CustomModel } from '@factory/common/settings';
import type { CandidateModel } from '@factory/droid-core/model-router';
import type {
  ConcreteModelID,
  CustomModelID,
} from '@factory/droid-sdk-core/protocol/llm';
import type { ResolvedAutoModelCandidate } from '@factory/utils/settings';

type CustomModelLookup = (modelId: CustomModelID) => CustomModel | undefined;

/** Custom model lookup over one read of the settings list. */
function createCustomModelLookup(
  customModels: readonly CustomModel[]
): CustomModelLookup {
  return (modelId) => findCustomModel(modelId, customModels) ?? undefined;
}

/**
 * Materialize configured additions privately; router consumers get normal
 * rows. A custom model costs what its `capabilityModelId` costs and carries
 * the `factoryCard` the resolver decided it inherits (the resolver maps it
 * once: its base model, else a match on its model name). One that resolves
 * to nothing weighs as much as the dearest of `pool`, the built-in
 * candidates this user can use, and the custom models that do resolve. A
 * custom model `pool` already dispatches to (`poolEndpointIds`) is left out
 * before either (see `getIndependentCustomCandidates`).
 */
export function getAdditionalFactoryRouterCandidates(
  resolved: readonly ResolvedAutoModelCandidate[],
  pool: readonly CandidateModel[],
  poolEndpointIds: Iterable<CustomModelID | undefined>,
  findModel: CustomModelLookup
): CandidateModel[] {
  const independent = getIndependentCustomCandidates(resolved, poolEndpointIds);
  const additions = independent.flatMap((entry) => {
    if (!isCustomModelID(entry.modelId)) return [];
    const model = findModel(entry.modelId);
    if (!model) return [];
    return [
      {
        modelId: entry.modelId,
        model,
        guidance: entry.organizationOverride?.card,
        capabilityModelId: entry.capabilityModelId,
        factoryCard: entry.factoryCard,
      },
    ];
  });
  const define = (
    {
      modelId,
      model,
      guidance,
      capabilityModelId,
      factoryCard,
    }: (typeof additions)[number],
    dearestOf?: readonly CandidateModel[]
  ) => {
    const reasoning = getCustomModelReasoningMetadata({
      reasoningEffort: model.reasoningEffort,
      model: model.model,
      baseModelId: model.baseModelId,
      provider: model.provider,
    });
    return defineCustomCandidate({
      modelId,
      displayName: model.displayName,
      guidance,
      reasoningEffort: reasoning.defaultReasoningEffort,
      supportedReasoningEfforts: reasoning.supportedReasoningEfforts,
      provider: model.provider,
      supportsImages: resolveModelCapabilities({
        config: undefined,
        customModel: model,
      }).supportsImages,
      capabilityModelId,
      factoryCard,
      dearestOf,
    });
  };
  const priced = additions.map((addition) =>
    addition.capabilityModelId === undefined ? undefined : define(addition)
  );
  const dearestOf = [
    ...pool,
    ...priced.filter((candidate) => candidate !== undefined),
  ];
  return additions.map(
    (addition, index) => priced[index] ?? define(addition, dearestOf)
  );
}

function createRuntimeRouterPolicy(
  customModels: CustomModel[] = getSettingsService().getCustomModels()
) {
  return createFactoryRouterServing({
    modelPolicy: getSettingsService().getModelPolicy(),
    customModels,
    isModelAvailable: isModelAllowed,
    findCustomModel: createCustomModelLookup(customModels),
    environment: getAgentProcessHost().env(),
    airgapEnabled: getRuntimeAuthConfig().airgapEnabled,
  });
}

/**
 * Consumers receive serving decisions, not the policy owner's source helpers.
 * A caller that already read the custom models passes them in.
 * `getMappedModelId` is the single source of truth for a built-in's "BYOK
 * equivalent" across candidate eligibility, the generation-time swap, and
 * classifier resolution; its eligibility semantics live in the shared
 * `findEligibleRouterByokModel` so the enterprise coverage report can never
 * drift from dispatch.
 */
export function getFactoryRouterServing(customModels?: CustomModel[]) {
  const policy = createRuntimeRouterPolicy(customModels);
  return {
    getMappedModelId: policy.getMappedModelId,
    isPoolEntryAllowed: policy.isPoolEntryAllowed,
    resolveClassifierModel: policy.resolveClassifierModel,
  };
}

export function isFactoryRouterCandidateAllowed(modelId: string): boolean {
  return createRuntimeRouterPolicy().getCandidateAccess(modelId).allowed;
}

export function resolveFactoryRouterGenerationModel(
  modelId: ConcreteModelID
): ConcreteModelID {
  return createRuntimeRouterPolicy().resolveGenerationModel(modelId);
}
