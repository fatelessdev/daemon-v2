import { DecisionModelId } from '@factory/common/api/decision-models';

import { DECISION_MODEL_REGISTRY, DEFAULT_DECISION_MODEL } from './constants';

import type { DecisionModelConfig } from './types';
import type { InferenceRegion } from '@factory/common/shared';

export {
  DEFAULT_DECISION_MODEL,
  UNKNOWN_DECISION_MODEL_MESSAGE,
} from './constants';
export type { DecisionModelConfig } from './types';

const DECISION_MODEL_IDS: ReadonlySet<string> = new Set(
  Object.values(DecisionModelId)
);

export function isDecisionModelId(modelId: string): modelId is DecisionModelId {
  return DECISION_MODEL_IDS.has(modelId);
}

export function getDecisionModel(
  modelId: DecisionModelId
): DecisionModelConfig {
  return DECISION_MODEL_REGISTRY[modelId];
}

/** Resolves an optional caller model ID to its registry config, or undefined when unknown. */
export function resolveDecisionModel(
  modelId?: string
): DecisionModelConfig | undefined {
  const resolvedId = modelId ?? DEFAULT_DECISION_MODEL;
  return isDecisionModelId(resolvedId)
    ? DECISION_MODEL_REGISTRY[resolvedId]
    : undefined;
}

/** Whether the model's provider may serve an org inferring in `inferenceRegion`. */
export function isDecisionModelAvailableInRegion(
  modelId: DecisionModelId,
  inferenceRegion: InferenceRegion
): boolean {
  return getDecisionModel(modelId).regions.includes(inferenceRegion);
}

/** Effective registry cost for one evaluation, including long-context pricing. */
export function getDecisionModelCost({
  modelId,
  inputTokens,
}: {
  modelId: DecisionModelId;
  inputTokens: number;
}): Pick<
  DecisionModelConfig['cost'],
  'tokenMultiplier' | 'outputTokenMultiplier'
> {
  const { cost } = getDecisionModel(modelId);
  return {
    tokenMultiplier:
      cost.longContext && inputTokens > cost.longContext.threshold
        ? cost.longContext.tokenMultiplier
        : cost.tokenMultiplier,
    outputTokenMultiplier: cost.outputTokenMultiplier,
  };
}

/**
 * Factory tokens billed for one evaluation, rounded up to a whole token so a
 * small request still bills. Decision calls report no cache or reasoning
 * tokens, so only input and output are priced.
 */
export function calculateDecisionTokenUsage({
  modelId,
  inputTokens,
  outputTokens,
}: {
  modelId: DecisionModelId;
  inputTokens: number;
  outputTokens: number;
}): number {
  const cost = getDecisionModelCost({ modelId, inputTokens });
  return Math.ceil(
    (inputTokens + cost.outputTokenMultiplier * outputTokens) *
      cost.tokenMultiplier
  );
}
