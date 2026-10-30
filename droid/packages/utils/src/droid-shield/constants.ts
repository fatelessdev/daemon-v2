import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  ApiProvider,
  BillingPool,
  LLMModelTier,
  ModelProvider,
  ReasoningEffort,
  SHIELD_MODEL_IDS,
} from '@factory/droid-sdk-core/protocol/llm';

import type { ShieldModelConfig } from './types';
import type { ShieldModelId } from '@factory/droid-sdk-core/protocol/llm';

const SHARED_SHIELD_MODEL_CONFIG: Omit<
  ShieldModelConfig,
  'id' | 'name' | 'shortName'
> = {
  provider: ModelProvider.FACTORY,
  apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
  apiProviders: [ApiProvider.FIREWORKS],
  reasoningEffort: ReasoningEffort.None,
  maxInputTokens: 8_192,
  maxOutputTokens: 600,
  tier: LLMModelTier.Standard,
  billingPool: BillingPool.Core,
  featureFlag: FactoryFeatureFlags.DroidShield20,
  // Set explicitly: BYOK pricing resolves an unset output multiplier through
  // the chat registry, which has no Shield entries.
  cost: { tokenMultiplier: 0.1, outputTokenMultiplier: 4.0 },
  usesUSBasedInference: true,
};

/**
 * The Droid Shield classifiers. Read this instead of the chat model registry
 * wherever a {@link ShieldModelId} can appear: the CLI request builder, proxy
 * admission and provider routing, and usage pricing.
 */
export const SHIELD_MODEL_REGISTRY: Record<ShieldModelId, ShieldModelConfig> = {
  [SHIELD_MODEL_IDS.risk]: {
    ...SHARED_SHIELD_MODEL_CONFIG,
    id: SHIELD_MODEL_IDS.risk,
    name: 'Droid Shield Risk',
    shortName: 'Shield Risk',
  },
  [SHIELD_MODEL_IDS.downgrade]: {
    ...SHARED_SHIELD_MODEL_CONFIG,
    id: SHIELD_MODEL_IDS.downgrade,
    name: 'Droid Shield Downgrade',
    shortName: 'Shield Downgrade',
  },
};
