import { MODEL_REGISTRY } from './model-registry';

import type { LLMModelConfig, ModelPromotion } from './types';
import type { ModelID } from '@factory/droid-sdk-core/protocol/llm';

const ARCHIVED_MODEL_PROMOTIONS: Partial<
  Record<ModelID, readonly ModelPromotion[]>
> = {
  'claude-opus-4-7': [
    {
      discount: 0.5,
      startsAt: new Date('2026-04-16T14:44:00Z'),
      expiresAt: new Date('2026-05-01T00:00:00Z'),
      label: '50% off',
    },
  ],
  'kimi-k3': [
    {
      discount: 0.5,
      startsAt: new Date('2026-07-27T15:17:44Z'),
      expiresAt: new Date('2026-08-10T00:00:00Z'),
      label: '50% off',
    },
  ],
};

function isPromotionActive(promotion: ModelPromotion, asOf: Date): boolean {
  if (!promotion.discount) return false;
  if (asOf < promotion.startsAt) return false;
  return !promotion.expiresAt || asOf < promotion.expiresAt;
}

/**
 * Resolve the highest-priority promotion that applies at the requested time.
 * Promotions are listed in precedence order, so an expired override
 * automatically reveals the next active promotion.
 */
export function getActiveModelPromotion(
  cost: Pick<LLMModelConfig['cost'], 'promotions'>,
  asOf = new Date()
): ModelPromotion | undefined {
  return cost.promotions?.find((promotion) =>
    isPromotionActive(promotion, asOf)
  );
}

function applyPromotion(
  tokenMultiplier: number,
  promotion: ModelPromotion | undefined
): number {
  const effectiveMultiplier = promotion
    ? tokenMultiplier * (1 - promotion.discount)
    : tokenMultiplier;
  return Number(effectiveMultiplier.toFixed(4));
}

/**
 * Compute the effective token multiplier after applying any promotional discount.
 * If the promo has expired as of the requested time, the base multiplier is returned.
 * The result is rounded to four decimal places so billed and displayed rates match.
 */
export function getEffectiveTokenMultiplier(
  cost: Pick<LLMModelConfig['cost'], 'tokenMultiplier' | 'promotions'>,
  asOf = new Date()
): number {
  return applyPromotion(
    cost.tokenMultiplier,
    getActiveModelPromotion(cost, asOf)
  );
}

export function getHistoricalTokenMultiplier(
  modelId: ModelID,
  asOf: Date
): number {
  const cost = MODEL_REGISTRY[modelId].cost;
  return getEffectiveTokenMultiplier(
    {
      tokenMultiplier: cost.tokenMultiplier,
      promotions: [
        ...(cost.promotions ?? []),
        ...(ARCHIVED_MODEL_PROMOTIONS[modelId] ?? []),
      ],
    },
    asOf
  );
}
