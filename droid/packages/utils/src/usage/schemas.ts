import { z } from 'zod';

import { InferenceRegion } from '@factory/common/shared';

import { PromptCacheRetention } from '../llm/enums';
import { PROVIDER_FSC_DECIMAL_PLACES } from './constants';

import type {
  ProviderTokenPrices,
  ResolvedProviderModelPricing,
} from '../llm/types';
import type { ProviderTokenUsage } from './types';

const tokenCount = z.number().int().nonnegative().safe();
export const ProviderFscDecimalSchema = z
  .string()
  .regex(
    new RegExp(`^(0|[1-9][0-9]*)(\\.[0-9]{1,${PROVIDER_FSC_DECIMAL_PLACES}})?$`)
  );

const ProviderTokenPricesSchema: z.ZodType<ProviderTokenPrices> = z.object({
  input: ProviderFscDecimalSchema,
  output: ProviderFscDecimalSchema,
  cacheRead: ProviderFscDecimalSchema.optional(),
  cacheWrite: z
    .record(z.nativeEnum(PromptCacheRetention), ProviderFscDecimalSchema)
    .optional(),
});

export const ProviderPricingSnapshotSchema: z.ZodType<ResolvedProviderModelPricing> =
  z.object({
    source: z.string().min(1),
    rates: ProviderTokenPricesSchema,
    regionalMultipliers: z.record(
      z.nativeEnum(InferenceRegion),
      ProviderFscDecimalSchema.optional()
    ),
    regionalPricingSource: z.string().optional(),
    longContext: z
      .object({
        inputTokenThreshold: tokenCount.positive(),
        rates: ProviderTokenPricesSchema,
      })
      .optional(),
  });

export const ProviderTokenUsageSchema: z.ZodType<ProviderTokenUsage> = z.object(
  {
    inputTokens: tokenCount,
    outputTokens: tokenCount,
    cacheReadInputTokens: tokenCount.optional(),
    cacheWriteInputTokens: z
      .record(z.nativeEnum(PromptCacheRetention), tokenCount)
      .optional(),
  }
);
