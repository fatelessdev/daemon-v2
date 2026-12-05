import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';

export const PROVIDER_FSC_DECIMAL_PLACES = 12;
export const PROVIDER_DECIMAL_SCALE =
  BigInt(10) ** BigInt(PROVIDER_FSC_DECIMAL_PLACES);
export const PROVIDER_FSC_ROUNDING_DIVISOR =
  PROVIDER_DECIMAL_SCALE * BigInt(1_000_000);
export const PROVIDER_COST_CALCULATOR_VERSION = 2;

// Provider-level output token multipliers (fallback when model doesn't specify)
export const PROVIDER_OUTPUT_MULTIPLIER: Partial<
  Record<ModelProvider, number>
> = {
  [ModelProvider.ANTHROPIC]: 5.0,
  [ModelProvider.OPENAI]: 8.0,
  [ModelProvider.GOOGLE]: 6.0,
  [ModelProvider.FACTORY]: 4.0,
  [ModelProvider.XAI]: 5.0,
};
export const DEFAULT_OUTPUT_MULTIPLIER = 4.0;
