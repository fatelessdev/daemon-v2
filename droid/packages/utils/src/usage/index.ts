import {
  CACHE_CREATION_TOKENS_MULTIPLIER,
  DEFAULT_CACHE_READ_TOKENS_MULTIPLIER,
  ONE_HOUR_CACHE_CREATION_TOKENS_MULTIPLIER,
  type TokenUsage,
} from '@factory/common/usage';
import { ModelID, ModelProvider } from '@factory/droid-sdk-core/protocol/llm';

import {
  getEffectiveTokenMultiplier,
  getModel,
  getTokenMultiplier,
} from '../llm';
import {
  getNonChatModelConfig,
  getProxyModelConfig,
  isNonChatModelId,
} from '../models/registries';

import type { LLMModelConfig } from '../llm/types';
import type { ProxyModelId } from '@factory/common/llm';

// Provider-level output token multipliers (fallback when model doesn't specify)
const PROVIDER_OUTPUT_MULTIPLIER: Partial<Record<ModelProvider, number>> = {
  [ModelProvider.ANTHROPIC]: 5.0,
  [ModelProvider.OPENAI]: 8.0,
  [ModelProvider.GOOGLE]: 6.0,
  [ModelProvider.FACTORY]: 4.0,
  [ModelProvider.XAI]: 5.0,
};
const DEFAULT_OUTPUT_MULTIPLIER = 4.0;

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

interface GetOutputTokenMultiplierOptions {
  defaultOutputMultiplier?: number;
}

function getOutputTokenMultiplierForModelConfig(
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

interface CalculateFactoryTokenUsageParams {
  model: ProxyModelId;
  inputTokens: number;
  cacheCreationInputTokens?: number;
  /**
   * TTL breakdown of {@link cacheCreationInputTokens}. Anthropic reports
   * `cache_creation_input_tokens` as the combined 5m + 1h total and only splits
   * the two apart under `cache_creation`, so these are already counted in the
   * aggregate rather than being additional tokens.
   */
  cacheCreationTtlBreakdown?: { oneHourInputTokens?: number };
  cacheReadInputTokens?: number;
  outputTokens?: number;
}

export function calculateFactoryTokenUsage({
  model,
  inputTokens,
  cacheCreationInputTokens = 0,
  cacheCreationTtlBreakdown,
  cacheReadInputTokens = 0,
  outputTokens = 0,
}: CalculateFactoryTokenUsageParams): number {
  // Throws for unknown models (preserves original behavior)
  const modelConfig = getProxyModelConfig(model);
  const cacheReadTokenMultiplier =
    modelConfig.cost.cacheReadTokenMultiplier ??
    DEFAULT_CACHE_READ_TOKENS_MULTIPLIER;
  // Every non-chat registry prices output, so only a chat model can fall back
  // to its provider's rate.
  const outputMultiplier =
    modelConfig.cost.outputTokenMultiplier ?? getOutputTokenMultiplier(model);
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

  totalTokens *= getEffectiveTokenMultiplier(modelConfig.cost);
  totalTokens = Math.ceil(totalTokens);
  return totalTokens;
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
