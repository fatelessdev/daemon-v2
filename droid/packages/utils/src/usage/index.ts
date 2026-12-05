import { ModelID, ModelProvider } from '@factory/droid-sdk-core/protocol/llm';

import {
  getEffectiveTokenMultiplier,
  getModel,
  getTokenMultiplier,
  PromptCacheRetention,
} from '../llm';
import {
  getNonChatModelConfig,
  getProxyModelConfig,
  isNonChatModelId,
} from '../models/registries';
import {
  PROVIDER_COST_CALCULATOR_VERSION,
  PROVIDER_DECIMAL_SCALE,
  PROVIDER_FSC_DECIMAL_PLACES,
  PROVIDER_FSC_ROUNDING_DIVISOR,
} from './constants';
import {
  calculateFactoryTokenUsageFromModel,
  getOutputTokenMultiplierForModelConfig,
} from './factory-credits';
import {
  ProviderFscDecimalSchema,
  ProviderPricingSnapshotSchema,
  ProviderTokenUsageSchema,
} from './schemas';

import type { ResolvedProviderModelPricing } from '../llm/types';
import type {
  FactoryCreditCalculationParams,
  GetOutputTokenMultiplierOptions,
  ProviderCostCalculation,
  ProviderTokenUsage,
} from './types';
import type { ProxyModelId } from '@factory/common/llm';
import type { InferenceRegion } from '@factory/common/shared';
import type { TokenUsage } from '@factory/common/usage';

export { calculateFactoryTokenUsageFromModel } from './factory-credits';
export { PROVIDER_DECIMAL_SCALE } from './constants';

/** Input has already passed the fixed-precision decimal schema. */
function providerDecimalUnits(value: string): bigint {
  const [whole = '0', fraction = ''] = value.split('.');
  return (
    BigInt(whole) * PROVIDER_DECIMAL_SCALE +
    BigInt(fraction.padEnd(PROVIDER_FSC_DECIMAL_PLACES, '0'))
  );
}

/** Validate a stored FSC decimal using the calculator's exact scale and grammar. */
export function providerFscDecimalUnits(value: string): bigint {
  return providerDecimalUnits(ProviderFscDecimalSchema.parse(value));
}

/**
 * Rates one call from FSC-per-million-token prices, without legacy billing
 * weights or rounding up to whole credits. No further USD conversion is applied.
 * `pricingRegion` is the actual provider pricing geography, not the org's
 * requested residency. Missing prices return undefined, never a zero estimate.
 * Decimal arithmetic is exact until one half-up rounding to 12 FSC places per
 * call. Rates and geography multipliers support up to 12 decimal places.
 */
export function calculateProviderCostFsc({
  pricing,
  pricingRegion,
  usage,
}: {
  pricing: ResolvedProviderModelPricing;
  pricingRegion: InferenceRegion;
  usage: ProviderTokenUsage;
}): ProviderCostCalculation | undefined {
  const snapshot = ProviderPricingSnapshotSchema.parse(pricing);
  const counts = ProviderTokenUsageSchema.parse(usage);
  const cacheWrites = counts.cacheWriteInputTokens ?? {};
  const promptTokens =
    BigInt(counts.inputTokens) +
    BigInt(counts.cacheReadInputTokens ?? 0) +
    Object.values(cacheWrites).reduce(
      (total, count) => total + BigInt(count),
      BigInt(0)
    );
  const longContext = snapshot.longContext;
  const rates =
    longContext && promptTokens > BigInt(longContext.inputTokenThreshold)
      ? longContext.rates
      : snapshot.rates;
  const multiplier = snapshot.regionalMultipliers[pricingRegion];
  if (multiplier === undefined) return undefined;
  let cost =
    BigInt(counts.inputTokens) * providerDecimalUnits(rates.input) +
    BigInt(counts.outputTokens) * providerDecimalUnits(rates.output);
  if (counts.cacheReadInputTokens) {
    if (rates.cacheRead === undefined) return undefined;
    cost +=
      BigInt(counts.cacheReadInputTokens) *
      providerDecimalUnits(rates.cacheRead);
  }
  for (const retention of Object.values(PromptCacheRetention)) {
    const count = cacheWrites[retention] ?? 0;
    if (count === 0) continue;
    const writeRate = rates.cacheWrite?.[retention];
    if (writeRate === undefined) return undefined;
    cost += BigInt(count) * providerDecimalUnits(writeRate);
  }
  const rounded =
    (cost * providerDecimalUnits(multiplier) +
      PROVIDER_FSC_ROUNDING_DIVISOR / BigInt(2)) /
    PROVIDER_FSC_ROUNDING_DIVISOR;
  return {
    costFsc: `${rounded / PROVIDER_DECIMAL_SCALE}.${(
      rounded % PROVIDER_DECIMAL_SCALE
    )
      .toString()
      .padStart(PROVIDER_FSC_DECIMAL_PLACES, '0')}`,
    calculatorVersion: PROVIDER_COST_CALCULATOR_VERSION,
  };
}

export function formatTokenCount(value: number): string {
  const safeValue = Number.isFinite(value) ? value : 0;

  if (safeValue >= 1_000_000_000) {
    return `${(safeValue / 1_000_000_000).toFixed(1)}B`;
  }
  if (safeValue >= 1_000_000) {
    return `${(safeValue / 1_000_000).toFixed(1)}M`;
  }
  if (safeValue >= 1_000) {
    return `${(safeValue / 1_000).toFixed(1)}K`;
  }
  return `${safeValue}`;
}

export function getOutputTokenMultiplier(
  model: ModelID | string,
  options?: GetOutputTokenMultiplierOptions
): number {
  return getOutputTokenMultiplierForModelConfig(getModel(model), options);
}

/**
 * Effective billing multiplier for any proxy model, or `undefined` when the id
 * has no pricing.
 */
export function getUsageTokenMultiplier(
  model: ProxyModelId
): number | undefined {
  return isNonChatModelId(model)
    ? getEffectiveTokenMultiplier(getNonChatModelConfig(model).cost)
    : getTokenMultiplier(model);
}

type CalculateFactoryTokenUsageParams = Omit<
  FactoryCreditCalculationParams,
  'modelConfig' | 'asOf'
> & { model: ProxyModelId };

export function calculateFactoryTokenUsage({
  model,
  ...usage
}: CalculateFactoryTokenUsageParams): number {
  const config = getProxyModelConfig(model);
  return calculateFactoryTokenUsageFromModel({
    ...usage,
    modelConfig:
      'contextLimits' in config
        ? config
        : { cost: config.cost, provider: ModelProvider.FACTORY },
  });
}

const TOKEN_COUNT_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheCreationInputTokens',
  'cacheReadInputTokens',
  'thinkingTokens',
] as const;

/**
 * Floors every token count at zero and reports the invalid fields and their
 * original values.
 *
 * Token counts come from whatever endpoint served the turn, and for BYOK that
 * endpoint is the customer's own gateway: the request never transits Factory,
 * so the reported counts are the only record and cannot be verified. A gateway
 * was observed streaming a negative `input_tokens`, which flowed through the
 * BYOK usage report into Orb as *negative* Factory Service Credits, silently
 * discounting the customer's bill.
 *
 * Clamping rather than rejecting is deliberate. Dropping the whole report would
 * also discard the legitimate counts in the same payload, which under-bills by
 * more than the bad field does.
 *
 * `factoryCredits` is intentionally not touched: it is derived server-side from
 * these counts, never supplied by a provider.
 */
export function sanitizeTokenUsage(usage: TokenUsage): {
  usage: TokenUsage;
  invalidFields: string[];
  invalidValues: string;
} {
  const invalidFields: string[] = [];
  const invalidValues: string[] = [];
  const sanitized = { ...usage };

  for (const field of TOKEN_COUNT_FIELDS) {
    const value = usage[field];
    if (Number.isFinite(value) && value >= 0) continue;
    invalidFields.push(field);
    invalidValues.push(`${field}=${String(value)}`);
    sanitized[field] = 0;
  }

  return {
    usage: sanitized,
    invalidFields,
    invalidValues: invalidValues.join(','),
  };
}
