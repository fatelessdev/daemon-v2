import {
  DecisionModelId,
  DecisionModelProvider,
} from '@factory/common/api/decision-models';
import { InferenceRegion } from '@factory/common/shared';
import {
  BillingPool,
  LLMModelTier,
} from '@factory/droid-sdk-core/protocol/llm';

import type { DecisionModelConfig } from './types';

/** Decision model the API and the DecisionModel tool use when none is named. */
export const DEFAULT_DECISION_MODEL: DecisionModelId = DecisionModelId.Gpt6Luna;

/** Rejection for unknown decision model IDs. */
export const UNKNOWN_DECISION_MODEL_MESSAGE = `Unknown decision model. Use one of: ${Object.values(DecisionModelId).join(', ')}.`;

export const DECISION_MODEL_REGISTRY: Record<
  DecisionModelId,
  DecisionModelConfig
> = {
  [DecisionModelId.Gpt6Luna]: {
    id: DecisionModelId.Gpt6Luna,
    name: 'GPT-6 Luna (Decisions)',
    apiProviders: [DecisionModelProvider.OpenAI],
    apiProviderModelId: 'gpt-6-luna',
    regions: [InferenceRegion.Global],
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Standard,
    usesUSBasedInference: false,
    // Preserve the Factory decision API's question limits.
    maxChoiceOptions: 255,
    maxScoreLevels: 10,
    // Decisions bills $0.10/M input, with no output or cache charges.
    cost: {
      tokenMultiplier: 0.04,
      outputTokenMultiplier: 0,
      longContext: { threshold: 272_000, tokenMultiplier: 0.08 },
    },
  },
};
