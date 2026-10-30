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
export const DEFAULT_DECISION_MODEL: DecisionModelId =
  DecisionModelId.JevLatest;

/**
 * Rejection for ids outside the registry, including the pinned `jev-<version>`
 * ids TypeSafe itself accepts.
 */
export const UNKNOWN_DECISION_MODEL_MESSAGE = `Unknown decision model. Use one of: ${Object.values(DecisionModelId).join(', ')}. Pinned versions are not supported.`;

// Question limits are TypeSafe's, so oversized requests fail before any
// provider call. TypeSafe charges $0.042/M input tokens and nothing for
// output; at $2.50/M per 1.0 multiplier, 0.042 / 2.5 = 0.0168 bills at cost.
const SHARED_DECISION_MODEL_CONFIG: Omit<
  DecisionModelConfig,
  'id' | 'name' | 'apiProviderModelId'
> = {
  apiProviders: [DecisionModelProvider.TypeSafe],
  regions: [InferenceRegion.Global],
  tier: LLMModelTier.Standard,
  billingPool: BillingPool.Standard,
  usesUSBasedInference: false,
  maxChoiceOptions: 255,
  maxScoreLevels: 10,
  cost: { tokenMultiplier: 0.0168, outputTokenMultiplier: 0 },
};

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
  [DecisionModelId.JevLatest]: {
    ...SHARED_DECISION_MODEL_CONFIG,
    id: DecisionModelId.JevLatest,
    apiProviderModelId: 'jev-latest',
    name: 'Jev',
  },
  [DecisionModelId.JevPreview]: {
    ...SHARED_DECISION_MODEL_CONFIG,
    id: DecisionModelId.JevPreview,
    apiProviderModelId: 'jev-preview',
    name: 'Jev Preview',
  },
};
