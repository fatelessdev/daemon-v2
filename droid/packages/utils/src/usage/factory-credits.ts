import {
  CACHE_CREATION_TOKENS_MULTIPLIER,
  DEFAULT_CACHE_READ_TOKENS_MULTIPLIER,
  ONE_HOUR_CACHE_CREATION_TOKENS_MULTIPLIER,
} from '@factory/common/usage';

import { getEffectiveTokenMultiplier } from '../llm/promotion-history';
import {
  DEFAULT_OUTPUT_MULTIPLIER,
  PROVIDER_OUTPUT_MULTIPLIER,
} from './constants';

import type { LLMModelConfig } from '../llm/types';
import type {
  FactoryCreditCalculationParams,
  GetOutputTokenMultiplierOptions,
} from './types';

export function getOutputTokenMultiplierForModelConfig(
  modelConfig: Pick<LLMModelConfig, 'cost' | 'provider'>,
  {
    defaultOutputMultiplier = DEFAULT_OUTPUT_MULTIPLIER,
  }: GetOutputTokenMultiplierOptions = {}
): number {
  return (
    modelConfig.cost.outputTokenMultiplier ??
    PROVIDER_OUTPUT_MULTIPLIER[modelConfig.provider] ??
    defaultOutputMultiplier
  );
}

/** Settle from captured admission facts, even after registry updates or removal. */
export function calculateFactoryTokenUsageFromModel({
  modelConfig,
  inputTokens,
  cacheCreationInputTokens = 0,
  cacheCreationTtlBreakdown,
  cacheReadInputTokens = 0,
  outputTokens = 0,
  asOf,
}: FactoryCreditCalculationParams): number {
  const cacheReadTokenMultiplier =
    modelConfig.cost.cacheReadTokenMultiplier ??
    DEFAULT_CACHE_READ_TOKENS_MULTIPLIER;
  const outputMultiplier = getOutputTokenMultiplierForModelConfig(modelConfig);
  const cacheCreation1hTokens = Math.min(
    cacheCreationTtlBreakdown?.oneHourInputTokens ?? 0,
    cacheCreationInputTokens
  );
  const cacheCreation5mTokens =
    cacheCreationInputTokens - cacheCreation1hTokens;

  let totalTokens =
    inputTokens +
    CACHE_CREATION_TOKENS_MULTIPLIER * cacheCreation5mTokens +
    ONE_HOUR_CACHE_CREATION_TOKENS_MULTIPLIER * cacheCreation1hTokens +
    cacheReadTokenMultiplier * cacheReadInputTokens +
    outputMultiplier * outputTokens;

  totalTokens *= getEffectiveTokenMultiplier(modelConfig.cost, asOf);
  return Math.ceil(totalTokens);
}
