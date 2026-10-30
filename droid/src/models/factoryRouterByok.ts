import { defineCustomCandidate } from '@factory/droid-core/model-router';
import {
  isCustomModelID,
  parseBuiltInModelID,
  resolveCustomModelCapabilityId,
  resolveModelCapabilities,
} from '@factory/utils/llm';
import {
  findCustomModel,
  getCustomModelReasoningMetadata,
} from '@factory/utils/models';
import { createFactoryRouterServing } from '@factory/utils/models/policy';

import { getRuntimeAuthConfig } from '@/environment';
import { isModelAllowed } from '@/models/availability';
import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import { getSettingsService } from '@/services/SettingsService';

import type { CandidateModel } from '@factory/droid-core/model-router';
import type {
  BuiltInModelID,
  ConcreteModelID,
  CustomModelID,
} from '@factory/droid-sdk-core/protocol/llm';
import type { ResolvedAutoModelCandidate } from '@factory/utils/settings';

/**
 * Materialize configured additions privately; router consumers get normal
 * rows. A custom model costs what the built-in it resolves to costs (its base
 * model, else a match on its model name). One that resolves to nothing weighs
 * as much as the dearest of `pool`, the built-in candidates this user can
 * use, and the custom models that do resolve. A custom model
 * `isServedByPool` is left out before either.
 */
export function getAdditionalFactoryRouterCandidates(
  resolved: readonly ResolvedAutoModelCandidate[],
  pool: readonly CandidateModel[],
  isServedByPool: (modelId: CustomModelID) => boolean
): CandidateModel[] {
  const customModels = getSettingsService().getCustomModels();
  const additions = resolved.flatMap((entry) => {
    const card = entry.organizationOverride?.card;
    if (!entry.enabled || !isCustomModelID(entry.modelId) || !card) return [];
    if (isServedByPool(entry.modelId)) return [];
    const model = findCustomModel(entry.modelId, customModels);
    if (!model) return [];
    return [
      {
        modelId: entry.modelId,
        model,
        card,
        sameAs: parseBuiltInModelID(resolveCustomModelCapabilityId(model)),
      },
    ];
  });
  const define = ({
    modelId,
    model,
    card,
    cost,
  }: (typeof additions)[number] & {
    cost: Parameters<typeof defineCustomCandidate>[0]['cost'];
  }) =>
    defineCustomCandidate({
      modelId,
      displayName: model.displayName,
      card,
      reasoningEffort: getCustomModelReasoningMetadata({
        reasoningEffort: model.reasoningEffort,
        model: model.model,
        baseModelId: model.baseModelId,
      }).defaultReasoningEffort,
      supportsImages: resolveModelCapabilities({
        config: undefined,
        customModel: model,
      }).supportsImages,
      cost,
    });
  const priced = additions.map((addition) =>
    addition.sameAs === undefined
      ? undefined
      : define({ ...addition, cost: { sameAs: addition.sameAs } })
  );
  const dearestOf = [
    ...pool,
    ...priced.filter((candidate) => candidate !== undefined),
  ];
  return additions.map(
    (addition, index) =>
      priced[index] ?? define({ ...addition, cost: { dearestOf } })
  );
}

function createRuntimeRouterPolicy() {
  const settings = getSettingsService();
  const customModels = settings.getCustomModels();
  return createFactoryRouterServing({
    modelPolicy: settings.getModelPolicy(),
    customModels,
    isModelAvailable: isModelAllowed,
    findCustomModel: (id) => findCustomModel(id, customModels) ?? undefined,
    environment: getAgentProcessHost().env(),
    airgapEnabled: getRuntimeAuthConfig().airgapEnabled,
  });
}

/** Consumers receive serving decisions, not the policy owner's source helpers. */
export function getFactoryRouterServing() {
  const policy = createRuntimeRouterPolicy();
  return {
    isPoolEntryAllowed: policy.isPoolEntryAllowed,
    resolveClassifierModel: policy.resolveClassifierModel,
  };
}

/**
 * Single source of truth for "BYOK equivalent" across candidate
 * eligibility, the generation-time swap, and classifier resolution.
 * Eligibility semantics live in the shared `findEligibleRouterByokModel`
 * so the enterprise coverage report can never drift from dispatch.
 */
export function getAllowedRouterByokModelId(
  baseModelId: BuiltInModelID
): CustomModelID | undefined {
  return createRuntimeRouterPolicy().getMappedModelId(baseModelId);
}

export function isFactoryRouterCandidateAllowed(modelId: string): boolean {
  return createRuntimeRouterPolicy().getCandidateAccess(modelId).allowed;
}

export function resolveFactoryRouterGenerationModel(
  modelId: ConcreteModelID
): ConcreteModelID {
  return createRuntimeRouterPolicy().resolveGenerationModel(modelId);
}
