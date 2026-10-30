import { SHIELD_MODEL_ID_VALUES } from '@factory/droid-sdk-core/protocol/llm';

import { getProvidersAvailableInRegion } from '../llm';
import { SHIELD_MODEL_REGISTRY } from './constants';

import type { ShieldLLMModel, ShieldModelConfig } from './types';
import type { InferenceRegion } from '@factory/common/shared';
import type {
  ApiProvider,
  ShieldModelId,
} from '@factory/droid-sdk-core/protocol/llm';

const SHIELD_MODEL_ID_SET: ReadonlySet<string> = new Set(
  SHIELD_MODEL_ID_VALUES
);

export { SHIELD_MODEL_REGISTRY } from './constants';
export type { ShieldLLMModel, ShieldModelConfig } from './types';

/**
 * Whether `modelId` is one of the internal Droid Shield classifiers. Check it
 * before any chat registry lookup, since the registry has no Shield entries.
 */
export function isShieldModelId(modelId: string): modelId is ShieldModelId {
  return SHIELD_MODEL_ID_SET.has(modelId);
}

/**
 * Raw serving and pricing config for a classifier. Use
 * {@link getShieldLLMModel} where code expects the chat `LLMModel` shape.
 */
export function getShieldModel(modelId: ShieldModelId): ShieldModelConfig {
  return SHIELD_MODEL_REGISTRY[modelId];
}

/** Billing view of a classifier for usage gating and usage events. */
export function getShieldLLMModel(modelId: ShieldModelId): ShieldLLMModel {
  const config = getShieldModel(modelId);
  return {
    id: modelId,
    name: config.name,
    shortName: config.shortName,
    modelProvider: config.provider,
    apiProviders: config.apiProviders,
    tier: config.tier,
    billingPool: config.billingPool,
    featureFlag: config.featureFlag,
    supportedReasoningEfforts: [config.reasoningEffort],
    reasoningEffort: config.reasoningEffort,
    maxInputTokens: config.maxInputTokens,
    defaultCompactionLimit: config.maxInputTokens,
    maxOutputTokens: config.maxOutputTokens,
  };
}

/** Providers that may serve `modelId` in `inferenceRegion`. */
export function getShieldProvidersForRegion(
  modelId: ShieldModelId,
  inferenceRegion: InferenceRegion
): ApiProvider[] {
  const allowed = getProvidersAvailableInRegion(inferenceRegion);
  return getShieldModel(modelId).apiProviders.filter((provider) =>
    allowed.has(provider)
  );
}

/**
 * Whether the Droid Shield 2.0 classifiers can be served in `inferenceRegion`.
 * Mirrors the proxy's region gate so admin UIs can hide the opt-in where the
 * classification call would be refused.
 */
export function isDroidShield20AvailableInRegion(
  inferenceRegion: InferenceRegion
): boolean {
  return SHIELD_MODEL_ID_VALUES.every(
    (modelId) =>
      getShieldProvidersForRegion(modelId, inferenceRegion).length > 0
  );
}
