/**
 * Centralized model registry.
 * Single source of truth for all model configurations.
 */

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  FACTORY_ROUTER_DISPLAY_NAME,
  FACTORY_ROUTER_FAST_DISPLAY_NAME,
  OpenAIServiceTier,
} from '@factory/common/llm';
import {
  MODEL_EXPLICIT_OPT_IN_TOS_VERSION,
  MODEL_HIGH_COST_OPT_IN_TOS_VERSION,
  ModelExplicitOptInRequirementKind,
} from '@factory/common/policy';
import { InferenceRegion } from '@factory/common/shared';
import {
  ApiProvider,
  BillingPool,
  LLMModelTier,
  ModelID,
  ModelKind,
  ModelProvider,
  ReasoningEffort as RE,
} from '@factory/droid-sdk-core/protocol/llm';

import {
  CLI_MODEL_LINES,
  CLI_PREFERRED_MODEL_LINES,
  MODEL_TIER_ALIASES,
  ROUTING_CONFIG_KEYS,
} from './constants';
import {
  ModelApiEndpoint,
  ModelSystemPromptReminder,
  PromptCacheRetention,
} from './enums';
import { configureModelRegistryAccessors } from './model-registry-accessor';
import {
  claudeAlwaysOnAdaptiveThinking,
  claudeAdaptiveThinking,
  claudeBetweenToolsAdaptiveThinking,
  claudeDefaultLimits,
  claudeEffortThinking,
  claudeHaikuLimits,
  claudeLimits,
  claudeThinking,
  isAnthropicReasoningEffort,
  minimaxEffortThinking,
} from './providers/anthropic';
import {
  deepSeekReasoningBodyParams,
  deepSeekReasoningReplayConfig,
  glmReasoningBodyParams,
  glmReasoningReplayConfig,
  inklingReasoningBodyParams,
  inklingReasoningReplayConfig,
  kimiReasoningBodyParams,
  kimiReasoningReplayConfig,
  minimaxReasoningBodyParams,
  minimaxReasoningReplayConfig,
  mistralReasoningBodyParams,
  mistralReasoningReplayConfig,
  qwenReasoningBodyParams,
  qwenReasoningReplayConfig,
  reasoningContentReplayConfig,
} from './providers/completions';
import {
  geminiLimits,
  geminiRequest,
  geminiThinking,
} from './providers/google';
import { fixedLimits, openaiRequest } from './providers/openai';
import {
  type ApiProviderModelConfig,
  type LegacyModelStatus,
  type LLMModelConfig,
  type ModelPromotion,
  type ProviderModelPricing,
  type RegionOverridableModelConfig,
  type ThinkingFn,
} from './types';

const CLAUDE_PRICING_SOURCE =
  'https://platform.claude.com/docs/en/about-claude/pricing';
const CLAUDE_OPUS_STANDARD_PRICING: ProviderModelPricing = {
  source: CLAUDE_PRICING_SOURCE,
  rates: {
    input: '2',
    output: '10',
    cacheRead: '0.2',
    cacheWrite: {
      [PromptCacheRetention.FiveMinutes]: '2.5',
      [PromptCacheRetention.OneHour]: '4',
    },
  },
};
const CLAUDE_OPUS_FAST_PRICING: ProviderModelPricing = {
  source: CLAUDE_PRICING_SOURCE,
  rates: {
    input: '4',
    output: '20',
    cacheRead: '0.4',
    cacheWrite: {
      [PromptCacheRetention.FiveMinutes]: '5',
      [PromptCacheRetention.OneHour]: '8',
    },
  },
};
const CLAUDE_SONNET_5_PRICING: ProviderModelPricing = {
  source: CLAUDE_PRICING_SOURCE,
  rates: {
    input: '0.8',
    output: '4',
    cacheRead: '0.08',
    cacheWrite: {
      [PromptCacheRetention.FiveMinutes]: '1',
      [PromptCacheRetention.OneHour]: '1.6',
    },
  },
};
const CLAUDE_SONNET_55_PRICING: ProviderModelPricing = {
  ...CLAUDE_SONNET_5_PRICING,
  rates: { ...CLAUDE_SONNET_5_PRICING.rates, cacheRead: '0.04' },
};
const CLAUDE_OPUS_55_PRICING: ProviderModelPricing = {
  source: CLAUDE_PRICING_SOURCE,
  rates: {
    input: '1.6',
    output: '8',
    cacheRead: '0.08',
    cacheWrite: {
      [PromptCacheRetention.FiveMinutes]: '2',
      [PromptCacheRetention.OneHour]: '3.2',
    },
  },
};
const CLAUDE_HAIKU_55_PRICING: ProviderModelPricing = {
  source: CLAUDE_PRICING_SOURCE,
  rates: {
    input: '0.04',
    output: '0.2',
    cacheRead: '0.004',
    cacheWrite: {
      [PromptCacheRetention.FiveMinutes]: '0.05',
      [PromptCacheRetention.OneHour]: '0.08',
    },
  },
  longContext: {
    inputTokenThreshold: 100_000,
    rates: {
      input: '0.2',
      output: '1',
      cacheRead: '0.02',
      cacheWrite: {
        [PromptCacheRetention.FiveMinutes]: '0.25',
        [PromptCacheRetention.OneHour]: '0.4',
      },
    },
  },
};

const FIREWORKS_PRICING_SOURCE = 'https://docs.fireworks.ai/serverless/pricing';
const BASETEN_PRICING_SOURCE = 'https://www.baseten.co/pricing';
const MISTRAL_PRICING_SOURCE = 'https://docs.mistral.ai/inference/pricing';
// These rates describe the served checkpoints, including explicitly retargeted
// legacy Factory IDs. They are not the historical prices of those older models.
const FIREWORKS_DEEPSEEK_FLASH_PRICING: ProviderModelPricing = {
  source: FIREWORKS_PRICING_SOURCE,
  rates: { input: '0.12', output: '0.48', cacheRead: '0.0024' },
  regionalMultipliers: { [InferenceRegion.Us]: '1.5' },
};
const BASETEN_DEEPSEEK_FLASH_PRICING: ProviderModelPricing = {
  source: BASETEN_PRICING_SOURCE,
  rates: { input: '0.12', output: '0.48', cacheRead: '0.0028' },
};
const FIREWORKS_MINIMAX_M3_PRICING: ProviderModelPricing = {
  source: FIREWORKS_PRICING_SOURCE,
  rates: { input: '0.12', output: '0.48', cacheRead: '0.024' },
};

const GEMINI_SYSTEM_PROMPT_REMINDERS = [
  ModelSystemPromptReminder.GeminiRiskLevel,
  ModelSystemPromptReminder.GeminiSpecMode,
  ModelSystemPromptReminder.GeminiToolPreference,
] as const;
const NO_COMMENTS_SYSTEM_PROMPT_REMINDERS = [
  ModelSystemPromptReminder.NoComments,
] as const;
const FABLE_DATA_RETENTION_OPT_IN_REQUIREMENT = {
  kind: ModelExplicitOptInRequirementKind.DataRetention,
  modelFamily: 'Fable',
  tosVersion: MODEL_EXPLICIT_OPT_IN_TOS_VERSION,
} as const;
/**
 * Model aliases for backwards compatibility.
 * Maps legacy/alternate model IDs to their canonical ModelID.
 *
 * Entries redirect legacy model IDs to their supported successors.
 */
const MODEL_ALIASES: Record<string, ModelID> = {
  'claude-opus-4-20250514': ModelID.CLAUDE_OPUS_4,
  'claude-opus-4-6-fast': ModelID.CLAUDE_OPUS_4_6_FAST,
  'claude-opus-4-7-fast': ModelID.CLAUDE_OPUS_4_7_FAST,
  'claude-opus-4-8-fast': ModelID.CLAUDE_OPUS_4_8_FAST,
  'claude-opus-5-fast': ModelID.CLAUDE_OPUS_5_FAST,
  'claude-opus-5-5-fast': ModelID.CLAUDE_OPUS_5_5_FAST,
  'gpt-5.3-codex-fast': ModelID.GPT_5_3_CODEX_FAST,
  'gpt-5.4-fast': ModelID.GPT_5_4_FAST,
  'gpt-5.4-mini-fast': ModelID.GPT_5_4_MINI_FAST,
  'gpt-5.5-fast': ModelID.GPT_5_5_FAST,
  'gpt-5.6-fast': ModelID.GPT_5_6_SOL_FAST,
  'glm-5p2-fast': ModelID.GLM_5_2_FAST,
  'gemini-3-pro-preview': ModelID.GEMINI_3_1_PRO,
  'glm-5.1': ModelID.GLM_5_2,
  'factory-router': ModelID.FACTORY_ROUTER,
};

// Shared provider tuples used by multiple registry entries.
const ANTHROPIC_BASE_PROVIDERS: ApiProvider[] = [
  ApiProvider.ANTHROPIC,
  ApiProvider.VERTEX_ANTHROPIC,
  ApiProvider.BEDROCK_ANTHROPIC,
];

const ANTHROPIC_ALL_PROVIDERS: ApiProvider[] = [
  ...ANTHROPIC_BASE_PROVIDERS,
  ApiProvider.AZURE_ANTHROPIC,
];

const ANTHROPIC_BEDROCK_ONLY: ApiProvider[] = [
  ApiProvider.ANTHROPIC,
  ApiProvider.BEDROCK_ANTHROPIC,
];

const OPENAI_ALL_PROVIDERS: ApiProvider[] = [
  ApiProvider.OPENAI,
  ApiProvider.BEDROCK_OPENAI,
  ApiProvider.AZURE_OPENAI,
  ApiProvider.SNOWFLAKE,
  ApiProvider.DATABRICKS,
];

// Shared US inference-region overrides. Direct Anthropic only honours
// `inference_geo` for Claude 4.6 and later, so earlier Claude models reach the
// US through the cloud partners alone.
const ANTHROPIC_US_CLOUD_PARTNERS_ONLY: RegionOverridableModelConfig = {
  apiProviders: [ApiProvider.VERTEX_ANTHROPIC, ApiProvider.BEDROCK_ANTHROPIC],
};

// No declared provider serves this exact model on a US-pinned route.
const UNAVAILABLE_IN_US: RegionOverridableModelConfig = { apiProviders: [] };

// Served through Bedrock's `in.*` geographic profiles, which route only
// between Mumbai and Hyderabad.
const BEDROCK_ANTHROPIC_IN_INDIA: RegionOverridableModelConfig = {
  apiProviders: [ApiProvider.BEDROCK_ANTHROPIC],
};
const BEDROCK_OPENAI_IN_INDIA: RegionOverridableModelConfig = {
  apiProviders: [ApiProvider.BEDROCK_OPENAI],
};

const OPENAI_GROK_PROMOTION: ModelPromotion = {
  discount: 0.6,
  startsAt: new Date('2026-08-29T04:00:00Z'),
  expiresAt: new Date('2026-09-05T02:00:00Z'),
  label: '60% off',
};

const GPT_56_SOL_PROMOTION: ModelPromotion = {
  discount: 0.2,
  // Three-month promotion beginning August 21 at 5 PM Pacific.
  startsAt: new Date('2026-08-22T00:00:00Z'),
  // OpenAI guarantees promotional pricing through November 21, 2026.
  expiresAt: new Date('2026-11-22T00:00:00Z'),
  label: '20% off',
};

const GEMINI_FLASH_PROMOTION: ModelPromotion = {
  discount: 0.5,
  startsAt: new Date('2026-08-17T21:10:19Z'),
  // Google Cloud bills in Pacific time: "through December 31, 2026" ends at
  // midnight PST.
  expiresAt: new Date('2027-01-01T08:00:00Z'),
  label: '50% off',
};

const BASETEN_OPT_IN_THINKING: ApiProviderModelConfig = {
  chatCompletions: { thinkingMode: 'opt-in' },
};
const KIMI_REASONING_PARAMS: ApiProviderModelConfig = {
  chatCompletions: {
    buildRequestParams: kimiReasoningBodyParams(),
  },
};
const KIMI_BASETEN_REASONING_PARAMS: ApiProviderModelConfig = {
  chatCompletions: {
    ...KIMI_REASONING_PARAMS.chatCompletions,
    thinkingMode: 'reasoning-effort',
  },
};
const KIMI_TOGETHER_REASONING_PARAMS: ApiProviderModelConfig = {
  chatCompletions: {
    ...KIMI_REASONING_PARAMS.chatCompletions,
    thinkingMode: 'opt-in',
  },
};
const MINIMAX_REASONING_PARAMS: ApiProviderModelConfig = {
  chatCompletions: {
    buildRequestParams: minimaxReasoningBodyParams(),
  },
};
const QWEN_REASONING_PARAMS: ApiProviderModelConfig = {
  chatCompletions: {
    buildRequestParams: qwenReasoningBodyParams(),
  },
};
const MINIMAX_TOGETHER_REASONING_PARAMS: ApiProviderModelConfig = {
  chatCompletions: {
    ...MINIMAX_REASONING_PARAMS.chatCompletions,
    thinkingMode: 'opt-in',
  },
};
const DEEPSEEK_REASONING_PARAMS: ApiProviderModelConfig = {
  chatCompletions: {
    buildRequestParams: deepSeekReasoningBodyParams(),
  },
};
const DATABRICKS_DEEPSEEK_REASONING_PARAMS: ApiProviderModelConfig = {
  chatCompletions: {
    buildRequestParams: deepSeekReasoningBodyParams({ emitNone: true }),
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.High, RE.ExtraHigh, RE.Max],
      coercions: [
        { from: [RE.Minimal], to: RE.Low },
        { from: [RE.Medium], to: RE.High },
      ],
    },
  },
};
const DATABRICKS_KIMI_REASONING_PARAMS: ApiProviderModelConfig = {
  chatCompletions: {
    buildRequestParams: kimiReasoningBodyParams({ emitNone: true }),
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.High, RE.Max],
      coercions: [
        {
          from: [RE.Minimal, RE.Medium, RE.ExtraHigh],
          to: RE.Max,
        },
      ],
    },
  },
};
const GLM_REASONING_PARAMS: ApiProviderModelConfig = {
  chatCompletions: {
    buildRequestParams: glmReasoningBodyParams(),
  },
};
const GLM_TOGETHER_REASONING_PARAMS: ApiProviderModelConfig = {
  chatCompletions: {
    ...GLM_REASONING_PARAMS.chatCompletions,
    thinkingMode: 'opt-in',
  },
};
const DATABRICKS_GLM_REASONING_PARAMS: ApiProviderModelConfig = {
  // Pay-per-token GLM endpoints reserve max_tokens against a default 40,000
  // output-tokens-per-minute quota and reject a larger request with 429
  // (https://docs.databricks.com/aws/en/machine-learning/foundation-model-apis/limits).
  customEndpointMaxOutputTokens: 32_000,
  chatCompletions: {
    buildRequestParams: glmReasoningBodyParams(),
    reasoningEffort: {
      supported: [RE.Low, RE.High, RE.Max],
      coercions: [
        {
          from: [RE.None, RE.Off, RE.Minimal, RE.Medium, RE.ExtraHigh],
          to: RE.Max,
        },
      ],
    },
  },
};
const GLM_BASETEN_REASONING_PARAMS: ApiProviderModelConfig = {
  chatCompletions: {
    thinkingMode: 'reasoning-effort',
    buildRequestParams: glmReasoningBodyParams({
      emitNone: true,
    }),
  },
};
const INKLING_REASONING_PARAMS: ApiProviderModelConfig = {
  chatCompletions: {
    buildRequestParams: inklingReasoningBodyParams(),
  },
};
const MISTRAL_REASONING_PARAMS: ApiProviderModelConfig = {
  chatCompletions: {
    buildRequestParams: mistralReasoningBodyParams(),
  },
};

// Shared context-limit closures used by multiple Claude entries.
const CLAUDE_OPUS_LIMITS_867K_128K = claudeLimits({
  thinkingConsumesContext: false,
  maxInputTokens: 867000,
  maxOutputTokens: 128000,
});

const CLAUDE_LIMITS_64K_OUTPUT = claudeLimits({
  thinkingConsumesContext: false,
  maxOutputTokens: 64000,
});

const CLAUDE_SONNET_46_LIMITS = claudeLimits({
  thinkingConsumesContext: false,
  maxInputTokens: 931000,
  maxOutputTokens: 64000,
});

const CLAUDE_1M_128K_LIMITS = claudeLimits({
  thinkingConsumesContext: false,
  maxInputTokens: 872000,
  maxOutputTokens: 128000,
});

// Shared fixed-limit closures used by multiple OpenAI entries.
function combinedWindowLimits(
  contextWindowTokens: number,
  maxOutputTokens: number
) {
  return fixedLimits({
    maxInputTokens: contextWindowTokens - maxOutputTokens,
    maxOutputTokens,
  });
}

const OPENAI_400K_32K_LIMITS = combinedWindowLimits(400000, 32768);

const OPENAI_400K_128K_LIMITS = combinedWindowLimits(400000, 128000);

const OPENAI_1050K_128K_LIMITS = combinedWindowLimits(1050000, 128000);

// Adaptive thinking with summarized display, shared by Opus 4.7 and Acorn.
const claudeAdaptiveThinkingSummarized = (
  effort: RE,
  supportsDisabledThinking = false
) =>
  claudeAdaptiveThinking(effort, {
    display: 'summarized',
    supportsDisabledThinking,
  });

const claudeAlwaysOnAdaptiveThinkingSummarized: ThinkingFn = (effort) =>
  claudeAlwaysOnAdaptiveThinking(effort, { display: 'summarized' });

const claudeBetweenToolsAdaptiveThinkingSummarized: ThinkingFn = (effort) =>
  claudeBetweenToolsAdaptiveThinking(effort, { display: 'summarized' });

// Shared OpenAI request closures used by multiple registry entries.
const OPENAI_PARALLEL_CACHED_LOW = openaiRequest({
  parallelToolCalls: true,
  extendedCache: true,
  safetyId: true,
  verbosity: 'low',
});

const OPENAI_PARALLEL_CACHED_LOW_PRIORITY = openaiRequest({
  parallelToolCalls: true,
  extendedCache: true,
  safetyId: true,
  verbosity: 'low',
  serviceTier: OpenAIServiceTier.Priority,
});

const OPENAI_PARALLEL_CACHED_LOW_ULTRAFAST = openaiRequest({
  parallelToolCalls: true,
  extendedCache: true,
  safetyId: true,
  verbosity: 'low',
  serviceTier: OpenAIServiceTier.Ultrafast,
});

// Flex is OpenAI's discounted, slower tier: half price, may 429 under load.
const OPENAI_PARALLEL_CACHED_LOW_FLEX = openaiRequest({
  parallelToolCalls: true,
  extendedCache: true,
  safetyId: true,
  verbosity: 'low',
  serviceTier: OpenAIServiceTier.Flex,
});

type ChatModelDefaults = Pick<
  LLMModelConfig,
  'billingPool' | 'usesUSBasedInference'
>;

/** Values a chat model gets for each shared field its entry leaves unset. */
const CHAT_MODEL_DEFAULTS: ChatModelDefaults = {
  billingPool: BillingPool.Standard,
  usesUSBasedInference: false,
};

type ChatModelEntry = Omit<LLMModelConfig, keyof ChatModelDefaults> &
  Partial<ChatModelDefaults>;

function withChatModelDefaults(
  entries: Record<ModelID, ChatModelEntry>
): Record<ModelID, LLMModelConfig> {
  // Object.fromEntries drops the ModelID keys, which `entries` covers in full.
  return Object.fromEntries(
    Object.entries(entries).map(([id, entry]): [string, LLMModelConfig] => [
      id,
      { ...CHAT_MODEL_DEFAULTS, ...entry },
    ])
  ) as Record<ModelID, LLMModelConfig>;
}

/** The retired original Flash route, distinct from Flash 1017 on Databricks. */
export function isRetiredDatabricksFlashRoute(
  modelId: string,
  apiProvider: ApiProvider,
  inferenceRegion: InferenceRegion
): boolean {
  return (
    modelId === ModelID.DEEPSEEK_V4_1_FLASH &&
    apiProvider === ApiProvider.DATABRICKS &&
    inferenceRegion === InferenceRegion.Global
  );
}

export const MODEL_REGISTRY = withChatModelDefaults({
  // ============ ANTHROPIC - CLAUDE ============

  [ModelID.CLAUDE_SONNET_3_5]: {
    id: ModelID.CLAUDE_SONNET_3_5,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Sonnet 3.5 v2',
    shortName: 'Sonnet 3.5 v2',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: ANTHROPIC_BEDROCK_ONLY,
    reasoningEffort: { supported: [RE.None], default: RE.None },
    tier: LLMModelTier.Standard,
    availableInCLI: false,
    pdf: true,
    contextLimits: claudeHaikuLimits,
    disabledForPilots: false,
    cost: { tokenMultiplier: 1.2 },
    regionOverrides: {
      [InferenceRegion.Us]: { apiProviders: [ApiProvider.BEDROCK_ANTHROPIC] },
    },
  },

  [ModelID.CLAUDE_SONNET_3_7]: {
    id: ModelID.CLAUDE_SONNET_3_7,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Sonnet 3.7',
    shortName: 'Sonnet 3.7',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: ANTHROPIC_BASE_PROVIDERS,
    apiProviderConfig: {
      // Yes, not a bug. For 3.7 the version is before the name
      [ApiProvider.VERTEX_ANTHROPIC]: { modelId: 'claude-3-7-sonnet' },
      [ApiProvider.BEDROCK_ANTHROPIC]: {
        modelId: 'anthropic.claude-3-7-sonnet-20250219-v1:0',
      },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High],
      default: RE.Off,
    },
    tier: LLMModelTier.Standard,
    availableInCLI: false,
    pdf: true,
    contextLimits: claudeDefaultLimits,
    thinking: claudeThinking,
    disabledForPilots: false,
    cost: { tokenMultiplier: 1.2 },
    regionOverrides: {
      [InferenceRegion.Us]: ANTHROPIC_US_CLOUD_PARTNERS_ONLY,
    },
  },

  // TODO(CLI-2122): Remove after Droid Review stops requesting Sonnet 4.
  [ModelID.CLAUDE_SONNET_4]: {
    id: ModelID.CLAUDE_SONNET_4,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Sonnet 4',
    shortName: 'Sonnet 4',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: ANTHROPIC_BASE_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.VERTEX_ANTHROPIC]: { modelId: 'claude-sonnet-4@20250514' },
      [ApiProvider.BEDROCK_ANTHROPIC]: {
        modelId: 'anthropic.claude-sonnet-4-20250514-v1:0',
      },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High],
      default: RE.Off,
    },
    tier: LLMModelTier.Standard,
    availableInCLI: false,
    pdf: true,
    contextLimits: claudeDefaultLimits,
    thinking: claudeThinking,
    disabledForPilots: false,
    cost: { tokenMultiplier: 1.2 },
    regionOverrides: {
      [InferenceRegion.Us]: ANTHROPIC_US_CLOUD_PARTNERS_ONLY,
    },
    matchPatterns: [/sonnet[^a-z0-9]*4(?![.\d])/i],
  },

  [ModelID.CLAUDE_OPUS_4]: {
    id: ModelID.CLAUDE_OPUS_4,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Opus 4.1',
    shortName: 'Opus 4.1',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: ANTHROPIC_BASE_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.VERTEX_ANTHROPIC]: { modelId: 'claude-opus-4-1@20250805' },
      [ApiProvider.BEDROCK_ANTHROPIC]: {
        modelId: 'anthropic.claude-opus-4-1-20250805-v1:0',
      },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High],
      default: RE.Off,
    },
    tier: LLMModelTier.Premium,
    availableInCLI: false,
    pdf: true,
    contextLimits: claudeDefaultLimits,
    thinking: claudeThinking,
    disabledForPilots: false,
    cost: { tokenMultiplier: 6 },
    regionOverrides: {
      [InferenceRegion.Us]: ANTHROPIC_US_CLOUD_PARTNERS_ONLY,
    },
    matchPatterns: [/opus[^a-z0-9]*4[.-]?1/i],
  },

  [ModelID.CLAUDE_SONNET_4_5]: {
    id: ModelID.CLAUDE_SONNET_4_5,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Sonnet 4.5',
    shortName: 'Sonnet 4.5',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: ANTHROPIC_BASE_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.VERTEX_ANTHROPIC]: {
        modelId: 'claude-sonnet-4-5@20250929',
        locations: { [InferenceRegion.Eu]: 'europe-west1' },
      },
      [ApiProvider.BEDROCK_ANTHROPIC]: {
        modelId: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
      },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High],
      default: RE.Off,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    contextLimits: claudeDefaultLimits,
    thinking: claudeThinking,
    disabledForPilots: false,
    cost: { tokenMultiplier: 1.2 },
    regionOverrides: {
      [InferenceRegion.Us]: ANTHROPIC_US_CLOUD_PARTNERS_ONLY,
    },
    matchPatterns: [/sonnet[^a-z0-9]*4\.?5/i, /claude-sonnet-4-5/i],
    deprecation: {
      date: '2026-11-30',
      hard: {
        featureFlag: FactoryFeatureFlags.DeprecateClaudeSonnet45,
        fallbackModelId: ModelID.CLAUDE_SONNET_5_5,
      },
    },
  },

  [ModelID.CLAUDE_OPUS_4_5]: {
    id: ModelID.CLAUDE_OPUS_4_5,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Opus 4.5',
    shortName: 'Opus 4.5',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: ANTHROPIC_BASE_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.VERTEX_ANTHROPIC]: {
        modelId: 'claude-opus-4-5@20251101',
        locations: { [InferenceRegion.Eu]: 'europe-west1' },
      },
      [ApiProvider.BEDROCK_ANTHROPIC]: {
        modelId: 'anthropic.claude-opus-4-5-20251101-v1:0',
      },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High],
      default: RE.Off,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    contextLimits: CLAUDE_LIMITS_64K_OUTPUT,
    thinking: claudeEffortThinking,
    disabledForPilots: false,
    cost: { tokenMultiplier: 2.0 },
    regionOverrides: {
      [InferenceRegion.Us]: ANTHROPIC_US_CLOUD_PARTNERS_ONLY,
    },
    matchPatterns: [/opus[^a-z0-9]*4[.-]?5/i, /claude-opus-4-5/i],
  },

  [ModelID.CLAUDE_SONNET_4_6]: {
    id: ModelID.CLAUDE_SONNET_4_6,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Sonnet 4.6',
    shortName: 'Sonnet 4.6',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: ANTHROPIC_BASE_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: {
        pricing: {
          source: CLAUDE_PRICING_SOURCE,
          rates: {
            input: '1.2',
            output: '6',
            cacheRead: '0.12',
            cacheWrite: {
              [PromptCacheRetention.FiveMinutes]: '1.5',
              [PromptCacheRetention.OneHour]: '2.4',
            },
          },
        },
      },
      [ApiProvider.VERTEX_ANTHROPIC]: {
        modelId: 'claude-sonnet-4-6',
        locations: { [InferenceRegion.Eu]: 'europe-west1' },
      },
      [ApiProvider.BEDROCK_ANTHROPIC]: {
        modelId: 'anthropic.claude-sonnet-4-6',
      },
      [ApiProvider.SNOWFLAKE]: { modelId: 'claude-sonnet-4-6' },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    contextLimits: CLAUDE_SONNET_46_LIMITS,
    thinking: (effort) =>
      claudeAdaptiveThinking(effort, { supportsDisabledThinking: true }),
    disabledForPilots: false,
    cost: { tokenMultiplier: 1.2 },
    matchPatterns: [/sonnet[^a-z0-9]*4[.-]?6/i, /claude-sonnet-4-6/i],
  },

  [ModelID.CLAUDE_SONNET_5]: {
    id: ModelID.CLAUDE_SONNET_5,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Sonnet 5',
    shortName: 'Sonnet 5',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: ANTHROPIC_ALL_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: { pricing: CLAUDE_SONNET_5_PRICING },
      [ApiProvider.VERTEX_ANTHROPIC]: { modelId: 'claude-sonnet-5' },
      [ApiProvider.BEDROCK_ANTHROPIC]: { modelId: 'anthropic.claude-sonnet-5' },
      [ApiProvider.AZURE_ANTHROPIC]: {
        modelId: 'claude-sonnet-5',
        pricing: CLAUDE_SONNET_5_PRICING,
      },
    },
    routingConfig: ROUTING_CONFIG_KEYS.SONNET_5,
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    systemPromptReminders: NO_COMMENTS_SYSTEM_PROMPT_REMINDERS,
    contextLimits: CLAUDE_1M_128K_LIMITS,
    thinking: (effort) => claudeAdaptiveThinkingSummarized(effort, true),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.8,
      outputTokenMultiplier: 5.0,
    },
    regionOverrides: {
      [InferenceRegion.In]: BEDROCK_ANTHROPIC_IN_INDIA,
    },
    matchPatterns: [
      /sonnet[^a-z0-9]*5(?![.\-\d])/i,
      /claude-sonnet-5(?![.\-\d])/i,
    ],
  },

  [ModelID.CLAUDE_SONNET_5_5]: {
    id: ModelID.CLAUDE_SONNET_5_5,
    name: 'Sonnet 5.5',
    shortName: 'Sonnet 5.5',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: ANTHROPIC_ALL_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: {
        modelId: 'claude-sonnet-5-5',
        pricing: CLAUDE_SONNET_55_PRICING,
      },
      [ApiProvider.VERTEX_ANTHROPIC]: { modelId: 'claude-sonnet-5-5' },
      [ApiProvider.BEDROCK_ANTHROPIC]: {
        modelId: 'anthropic.claude-sonnet-5-5',
      },
      [ApiProvider.AZURE_ANTHROPIC]: {
        modelId: 'claude-sonnet-5-5',
        pricing: CLAUDE_SONNET_55_PRICING,
      },
    },
    routingConfig: ROUTING_CONFIG_KEYS.SONNET_5_5,
    featureFlag: FactoryFeatureFlags.ClaudeSonnet55,
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    systemPromptReminders: NO_COMMENTS_SYSTEM_PROMPT_REMINDERS,
    contextLimits: CLAUDE_1M_128K_LIMITS,
    thinking: claudeBetweenToolsAdaptiveThinkingSummarized,
    compactThroughLatestSignedThinking: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationSystemMessages: true,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.8,
      outputTokenMultiplier: 5.0,
      cacheReadTokenMultiplier: 0.05,
    },
    matchPatterns: [/sonnet[^a-z0-9]*5[.-]?5/i, /claude-sonnet-5-5/i],
    // Launches 2026-09-28 at 11:00 AM PT.
    newUntil: new Date('2026-10-03T18:00:00Z'),
  },

  [ModelID.CLAUDE_OPUS_4_6]: {
    id: ModelID.CLAUDE_OPUS_4_6,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Opus 4.6',
    shortName: 'Opus 4.6',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: [...ANTHROPIC_ALL_PROVIDERS, ApiProvider.SNOWFLAKE],
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: { pricing: CLAUDE_OPUS_STANDARD_PRICING },
      [ApiProvider.VERTEX_ANTHROPIC]: {
        modelId: 'claude-opus-4-6',
        locations: { [InferenceRegion.Eu]: 'europe-west1' },
      },
      [ApiProvider.BEDROCK_ANTHROPIC]: {
        modelId: 'anthropic.claude-opus-4-6-v1',
      },
      [ApiProvider.SNOWFLAKE]: { modelId: 'claude-opus-4-6' },
      [ApiProvider.AZURE_ANTHROPIC]: {
        modelId: 'claude-opus-4-6',
        pricing: CLAUDE_OPUS_STANDARD_PRICING,
      },
    },
    routingConfig: ROUTING_CONFIG_KEYS.OPUS_46,
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    contextLimits: CLAUDE_OPUS_LIMITS_867K_128K,
    thinking: (effort) =>
      claudeAdaptiveThinking(effort, { supportsDisabledThinking: true }),
    disabledForPilots: false,
    cost: { tokenMultiplier: 2.0 },
    matchPatterns: [/opus[^a-z0-9]*4[.-]?6/i, /claude-opus-4-6/i],
  },

  [ModelID.CLAUDE_OPUS_4_6_FAST]: {
    id: ModelID.CLAUDE_OPUS_4_6_FAST,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Opus 4.6 Fast Mode',
    shortName: 'Opus 4.6 Fast Mode',
    baseVariant: ModelID.CLAUDE_OPUS_4_6,
    provider: ModelProvider.ANTHROPIC,
    apiProviders: [ApiProvider.ANTHROPIC],
    apiProviderConfig: {
      [ApiProvider.SNOWFLAKE]: { modelId: 'claude-opus-4-6' },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    contextLimits: CLAUDE_OPUS_LIMITS_867K_128K,
    thinking: (effort) =>
      claudeAdaptiveThinking(effort, { supportsDisabledThinking: true }),
    anthropicFastMode: true,
    deprecation: {
      date: '2026-06-29',
      hard: {
        fallbackModelId: ModelID.CLAUDE_OPUS_4_6,
      },
    },
    disabledForPilots: true,
    cost: { tokenMultiplier: 12.0 },
    matchPatterns: [/opus[^a-z0-9]*4[.-]?6[^a-z0-9]*fast/i],
  },

  [ModelID.CLAUDE_OPUS_4_7]: {
    id: ModelID.CLAUDE_OPUS_4_7,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Opus 4.7',
    shortName: 'Opus 4.7',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: ANTHROPIC_BASE_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: { pricing: CLAUDE_OPUS_STANDARD_PRICING },
      [ApiProvider.VERTEX_ANTHROPIC]: { modelId: 'claude-opus-4-7' },
      [ApiProvider.BEDROCK_ANTHROPIC]: { modelId: 'anthropic.claude-opus-4-7' },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    systemPromptReminders: NO_COMMENTS_SYSTEM_PROMPT_REMINDERS,
    contextLimits: CLAUDE_OPUS_LIMITS_867K_128K,
    thinking: (effort) => claudeAdaptiveThinkingSummarized(effort, true),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 2.0,
    },
    regionOverrides: {
      [InferenceRegion.Eu]: {
        apiProviders: [
          ApiProvider.VERTEX_ANTHROPIC,
          ApiProvider.BEDROCK_ANTHROPIC,
        ],
      },
    },
    matchPatterns: [/opus[^a-z0-9]*4[.-]?7/i, /claude-opus-4-7/i],
  },

  [ModelID.CLAUDE_OPUS_4_7_FAST]: {
    id: ModelID.CLAUDE_OPUS_4_7_FAST,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Opus 4.7 Fast Mode',
    shortName: 'Opus 4.7 Fast Mode',
    baseVariant: ModelID.CLAUDE_OPUS_4_7,
    provider: ModelProvider.ANTHROPIC,
    apiProviders: [ApiProvider.ANTHROPIC],
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    systemPromptReminders: NO_COMMENTS_SYSTEM_PROMPT_REMINDERS,
    contextLimits: claudeLimits({
      thinkingConsumesContext: false,
      maxInputTokens: 867000,
      maxOutputTokens: 128000,
    }),
    thinking: (effort) =>
      claudeAdaptiveThinking(effort, {
        display: 'summarized',
        supportsDisabledThinking: true,
      }),
    anthropicFastMode: true,
    deprecation: {
      date: '2026-07-24',
      hard: {
        fallbackModelId: ModelID.CLAUDE_OPUS_4_7,
      },
    },
    disabledForPilots: true,
    cost: { tokenMultiplier: 12.0 },
    // Anthropic does not serve Opus 4.7 fast mode on a US-pinned route.
    regionOverrides: {
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
    matchPatterns: [
      /opus[^a-z0-9]*4[.-]?7[^a-z0-9]*fast/i,
      /claude-opus-4-7-fast/i,
    ],
  },

  [ModelID.CLAUDE_OPUS_4_8]: {
    id: ModelID.CLAUDE_OPUS_4_8,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Opus 4.8',
    shortName: 'Opus 4.8',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: [...ANTHROPIC_ALL_PROVIDERS, ApiProvider.SNOWFLAKE],
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: { pricing: CLAUDE_OPUS_STANDARD_PRICING },
      [ApiProvider.VERTEX_ANTHROPIC]: { modelId: 'claude-opus-4-8' },
      [ApiProvider.BEDROCK_ANTHROPIC]: { modelId: 'anthropic.claude-opus-4-8' },
      [ApiProvider.AZURE_ANTHROPIC]: {
        modelId: 'claude-opus-4-8',
        pricing: CLAUDE_OPUS_STANDARD_PRICING,
      },
      [ApiProvider.SNOWFLAKE]: { modelId: 'claude-opus-4-8' },
    },
    routingConfig: ROUTING_CONFIG_KEYS.OPUS_48,
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    systemPromptReminders: NO_COMMENTS_SYSTEM_PROMPT_REMINDERS,
    contextLimits: CLAUDE_OPUS_LIMITS_867K_128K,
    thinking: (effort) => claudeAdaptiveThinkingSummarized(effort, true),
    supportsMidConversationToolChanges: true,
    supportsMidConversationSystemMessages: true,
    disabledForPilots: false,
    cost: { tokenMultiplier: 2.0 },
    regionOverrides: {
      [InferenceRegion.Eu]: {
        apiProviders: [
          ApiProvider.VERTEX_ANTHROPIC,
          ApiProvider.BEDROCK_ANTHROPIC,
        ],
      },
    },
    matchPatterns: [/opus[^a-z0-9]*4[.-]?8/i, /claude-opus-4-8/i],
  },

  [ModelID.CLAUDE_OPUS_4_8_FAST]: {
    id: ModelID.CLAUDE_OPUS_4_8_FAST,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Opus 4.8 Fast Mode',
    shortName: 'Opus 4.8 Fast Mode',
    baseVariant: ModelID.CLAUDE_OPUS_4_8,
    provider: ModelProvider.ANTHROPIC,
    apiProviders: [ApiProvider.ANTHROPIC],
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: { pricing: CLAUDE_OPUS_FAST_PRICING },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    systemPromptReminders: NO_COMMENTS_SYSTEM_PROMPT_REMINDERS,
    contextLimits: CLAUDE_OPUS_LIMITS_867K_128K,
    thinking: (effort) => claudeAdaptiveThinkingSummarized(effort, true),
    anthropicFastMode: true,
    deprecation: {
      date: '2026-11-30',
      hard: {
        featureFlag: FactoryFeatureFlags.DeprecateClaudeOpus48Fast,
        fallbackModelId: ModelID.CLAUDE_OPUS_5_5_FAST,
      },
    },
    supportsMidConversationToolChanges: true,
    disabledForPilots: false,
    cost: { tokenMultiplier: 4.0 },
    matchPatterns: [
      /opus[^a-z0-9]*4[.-]?8[^a-z0-9]*fast/i,
      /claude-opus-4-8-fast/i,
    ],
  },

  [ModelID.CLAUDE_OPUS_5]: {
    id: ModelID.CLAUDE_OPUS_5,
    name: 'Opus 5',
    shortName: 'Opus 5',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: [...ANTHROPIC_ALL_PROVIDERS, ApiProvider.SNOWFLAKE],
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: { pricing: CLAUDE_OPUS_STANDARD_PRICING },
      [ApiProvider.VERTEX_ANTHROPIC]: { modelId: 'claude-opus-5' },
      [ApiProvider.BEDROCK_ANTHROPIC]: { modelId: 'anthropic.claude-opus-5' },
      // Azure serves a curated subset, so it is not a registry-ID provider;
      // each model it serves declares its identifier here.
      [ApiProvider.AZURE_ANTHROPIC]: {
        modelId: 'claude-opus-5',
        pricing: CLAUDE_OPUS_STANDARD_PRICING,
      },
      [ApiProvider.SNOWFLAKE]: { modelId: 'claude-opus-5' },
    },
    routingConfig: ROUTING_CONFIG_KEYS.OPUS_5,
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    systemPromptReminders: [
      ModelSystemPromptReminder.NoComments,
      ModelSystemPromptReminder.PlainProse,
    ],
    contextLimits: CLAUDE_OPUS_LIMITS_867K_128K,
    thinking: (effort) => claudeAdaptiveThinkingSummarized(effort, true),
    supportsMidConversationToolChanges: true,
    supportsMidConversationSystemMessages: true,
    disabledForPilots: false,
    cost: { tokenMultiplier: 2.0 },
    regionOverrides: {
      [InferenceRegion.Eu]: {
        apiProviders: [
          ApiProvider.VERTEX_ANTHROPIC,
          ApiProvider.BEDROCK_ANTHROPIC,
        ],
      },
      [InferenceRegion.In]: BEDROCK_ANTHROPIC_IN_INDIA,
    },
    matchPatterns: [/opus[^a-z0-9]*5(?![.\-\d])/i, /claude-opus-5(?![.\-\d])/i],
    // Launched 2026-07-24.
    newUntil: new Date('2026-07-29T00:00:00Z'),
  },

  [ModelID.CLAUDE_OPUS_5_FAST]: {
    id: ModelID.CLAUDE_OPUS_5_FAST,
    name: 'Opus 5 Fast Mode',
    shortName: 'Opus 5 Fast Mode',
    baseVariant: ModelID.CLAUDE_OPUS_5,
    provider: ModelProvider.ANTHROPIC,
    apiProviders: [ApiProvider.ANTHROPIC],
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: { pricing: CLAUDE_OPUS_FAST_PRICING },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    systemPromptReminders: [
      ModelSystemPromptReminder.NoComments,
      ModelSystemPromptReminder.PlainProse,
    ],
    contextLimits: CLAUDE_OPUS_LIMITS_867K_128K,
    thinking: (effort) => claudeAdaptiveThinkingSummarized(effort, true),
    anthropicFastMode: true,
    supportsMidConversationToolChanges: true,
    disabledForPilots: false,
    cost: { tokenMultiplier: 4.0 },
    matchPatterns: [/opus[^a-z0-9]*5[^a-z0-9]*fast/i, /claude-opus-5-fast/i],
    // Launched 2026-07-24.
    newUntil: new Date('2026-07-29T00:00:00Z'),
  },

  [ModelID.CLAUDE_OPUS_5_5]: {
    id: ModelID.CLAUDE_OPUS_5_5,
    name: 'Opus 5.5',
    shortName: 'Opus 5.5',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: [...ANTHROPIC_ALL_PROVIDERS, ApiProvider.SNOWFLAKE],
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: { pricing: CLAUDE_OPUS_55_PRICING },
      [ApiProvider.VERTEX_ANTHROPIC]: { modelId: 'claude-opus-5-5' },
      [ApiProvider.BEDROCK_ANTHROPIC]: {
        modelId: 'anthropic.claude-opus-5-5',
      },
      [ApiProvider.AZURE_ANTHROPIC]: {
        modelId: 'claude-opus-5-5',
        pricing: CLAUDE_OPUS_55_PRICING,
      },
      [ApiProvider.SNOWFLAKE]: { modelId: 'claude-opus-5-5' },
    },
    routingConfig: ROUTING_CONFIG_KEYS.OPUS_5_5,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    systemPromptReminders: [
      ModelSystemPromptReminder.NoComments,
      ModelSystemPromptReminder.PlainProse,
    ],
    contextLimits: CLAUDE_1M_128K_LIMITS,
    thinking: claudeAlwaysOnAdaptiveThinkingSummarized,
    compactThroughLatestSignedThinking: true,
    refusalFallbackModels: [ModelID.CLAUDE_OPUS_5],
    supportsMidConversationToolChanges: true,
    supportsMidConversationSystemMessages: true,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 1.6,
      cacheReadTokenMultiplier: 0.05,
      outputTokenMultiplier: 5.0,
    },
    matchPatterns: [/opus[^a-z0-9]*5[.-]?5/i, /claude-opus-5-5/i],
    // Launches 2026-09-22.
    newUntil: new Date('2026-09-27T18:00:00Z'),
  },

  [ModelID.CLAUDE_OPUS_5_5_FAST]: {
    id: ModelID.CLAUDE_OPUS_5_5_FAST,
    name: 'Opus 5.5 Fast Mode',
    shortName: 'Opus 5.5 Fast Mode',
    baseVariant: ModelID.CLAUDE_OPUS_5_5,
    provider: ModelProvider.ANTHROPIC,
    apiProviders: [ApiProvider.ANTHROPIC],
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: {
        pricing: {
          source: CLAUDE_PRICING_SOURCE,
          rates: {
            input: '3.2',
            output: '16',
            cacheRead: '0.16',
            cacheWrite: {
              [PromptCacheRetention.FiveMinutes]: '4',
              [PromptCacheRetention.OneHour]: '6.4',
            },
          },
        },
      },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    systemPromptReminders: [
      ModelSystemPromptReminder.NoComments,
      ModelSystemPromptReminder.PlainProse,
    ],
    contextLimits: CLAUDE_1M_128K_LIMITS,
    thinking: claudeAlwaysOnAdaptiveThinkingSummarized,
    compactThroughLatestSignedThinking: true,
    anthropicFastMode: true,
    supportsMidConversationToolChanges: true,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 3.2,
      cacheReadTokenMultiplier: 0.05,
      outputTokenMultiplier: 5.0,
    },
    matchPatterns: [
      /opus[^a-z0-9]*5[.-]?5[^a-z0-9]*fast/i,
      /claude-opus-5-5-fast/i,
    ],
    // Launches 2026-09-22.
    newUntil: new Date('2026-09-27T18:00:00Z'),
  },

  [ModelID.CLAUDE_FABLE_5]: {
    id: ModelID.CLAUDE_FABLE_5,
    name: 'Fable 5',
    shortName: 'Fable 5',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: ANTHROPIC_BASE_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: {
        pricing: {
          source: CLAUDE_PRICING_SOURCE,
          rates: {
            input: '4',
            output: '20',
            cacheRead: '0.4',
            cacheWrite: {
              [PromptCacheRetention.FiveMinutes]: '5',
              [PromptCacheRetention.OneHour]: '8',
            },
          },
        },
      },
      [ApiProvider.VERTEX_ANTHROPIC]: { modelId: 'claude-fable-5' },
      [ApiProvider.BEDROCK_ANTHROPIC]: {
        modelId: 'anthropic.claude-fable-5',
      },
    },
    routingConfig: ROUTING_CONFIG_KEYS.FABLE_5,
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    explicitOptInRequirement: FABLE_DATA_RETENTION_OPT_IN_REQUIREMENT,
    zdrApiProviders: [ApiProvider.ANTHROPIC, ApiProvider.VERTEX_ANTHROPIC],
    pdf: true,
    systemPromptReminders: [
      ModelSystemPromptReminder.NoComments,
      ModelSystemPromptReminder.PlainProse,
    ],
    contextLimits: CLAUDE_OPUS_LIMITS_867K_128K,
    thinking: claudeAdaptiveThinkingSummarized,
    neutralTranscriptSerialization: true,
    refusalFallbackModels: [ModelID.CLAUDE_OPUS_5],
    supportsMidConversationToolChanges: true,
    supportsMidConversationSystemMessages: true,
    disabledForPilots: false,
    cost: { tokenMultiplier: 4.0, outputTokenMultiplier: 5.0 },
    regionOverrides: {
      [InferenceRegion.Eu]: {
        apiProviders: [ApiProvider.VERTEX_ANTHROPIC],
      },
    },
    matchPatterns: [
      /fable[^a-z0-9]*5(?![.\-\d])/i,
      /claude-fable-5(?![.\-\d])/i,
    ],
    // Launched 2026-06-30.
    newUntil: new Date('2026-07-05T00:00:00Z'),
  },

  [ModelID.CLAUDE_FABLE_5_2]: {
    id: ModelID.CLAUDE_FABLE_5_2,
    name: 'Fable 5.2',
    shortName: 'Fable 5.2',
    provider: ModelProvider.ANTHROPIC,
    // Day 0 starts with the earliest ready provider; add cloud routes when ready.
    apiProviders: [ApiProvider.ANTHROPIC],
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: {
        modelId: 'claude-fable-5-2',
        pricing: {
          // Direct Anthropic input/output quote. Cache rates use Fable 5.1's
          // input-price ratios (2.5% / 125% / 200%) per user direction.
          // TODO: Replace this placeholder with the official Fable 5.2
          // pricing documentation URL when published.
          source: 'pending-official-pricing-docs',
          rates: {
            input: '3.2',
            output: '16',
            cacheRead: '0.08',
            cacheWrite: {
              [PromptCacheRetention.FiveMinutes]: '4',
              [PromptCacheRetention.OneHour]: '6.4',
            },
          },
        },
      },
    },
    routingConfig: ROUTING_CONFIG_KEYS.FABLE_5_2,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    featureFlag: FactoryFeatureFlags.ClaudeFable52,
    explicitOptInRequirement: FABLE_DATA_RETENTION_OPT_IN_REQUIREMENT,
    zdrApiProviders: [ApiProvider.ANTHROPIC],
    pdf: true,
    systemPromptReminders: [
      ModelSystemPromptReminder.NoComments,
      ModelSystemPromptReminder.ParallelToolCalls,
      ModelSystemPromptReminder.PlainProse,
    ],
    // Conservative Fable 5.1 limits pending the exact launch contract.
    contextLimits: CLAUDE_OPUS_LIMITS_867K_128K,
    thinking: claudeAlwaysOnAdaptiveThinkingSummarized,
    neutralTranscriptSerialization: true,
    compactThroughLatestSignedThinking: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationSystemMessages: true,
    disabledForPilots: false,
    // $8/$40 per million; cache pricing must be confirmed before rollout.
    cost: { tokenMultiplier: 3.2, outputTokenMultiplier: 5.0 },
    matchPatterns: [
      /fable[^a-z0-9]*5[.-]?2(?![.\d])/i,
      /claude-fable-5[.-]?2(?![.\d])/i,
    ],
    // Planned launch 2026-11-09, date-only announcement interpreted as UTC.
    newUntil: new Date('2026-11-14T00:00:00Z'),
  },

  [ModelID.CLAUDE_FABLE_5_1]: {
    id: ModelID.CLAUDE_FABLE_5_1,
    name: 'Fable 5.1',
    shortName: 'Fable 5.1',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: ANTHROPIC_BASE_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: {
        modelId: 'claude-fable-5-1',
        pricing: {
          source: CLAUDE_PRICING_SOURCE,
          rates: {
            input: '4',
            output: '20',
            cacheRead: '0.1',
            cacheWrite: {
              [PromptCacheRetention.FiveMinutes]: '5',
              [PromptCacheRetention.OneHour]: '8',
            },
          },
        },
      },
      [ApiProvider.VERTEX_ANTHROPIC]: { modelId: 'claude-fable-5-1' },
      [ApiProvider.BEDROCK_ANTHROPIC]: {
        modelId: 'anthropic.claude-fable-5-1',
      },
    },
    routingConfig: ROUTING_CONFIG_KEYS.FABLE_5_1,
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    explicitOptInRequirement: FABLE_DATA_RETENTION_OPT_IN_REQUIREMENT,
    zdrApiProviders: [ApiProvider.ANTHROPIC, ApiProvider.VERTEX_ANTHROPIC],
    pdf: true,
    systemPromptReminders: [
      ModelSystemPromptReminder.NoComments,
      ModelSystemPromptReminder.ParallelToolCalls,
      ModelSystemPromptReminder.PlainProse,
    ],
    contextLimits: CLAUDE_OPUS_LIMITS_867K_128K,
    // A matched TB2 run found fewer visible thinking blocks and a lower pass rate
    // with updates, so keep summarized pending stronger repeat evidence.
    thinking: claudeAlwaysOnAdaptiveThinkingSummarized,
    neutralTranscriptSerialization: true,
    compactThroughLatestSignedThinking: true,
    refusalFallbackModels: [ModelID.CLAUDE_OPUS_5],
    supportsMidConversationToolChanges: true,
    supportsMidConversationSystemMessages: true,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 4.0,
      cacheReadTokenMultiplier: 0.025,
      outputTokenMultiplier: 5.0,
    },
    regionOverrides: {
      [InferenceRegion.Eu]: {
        apiProviders: [ApiProvider.VERTEX_ANTHROPIC],
      },
    },
    matchPatterns: [
      /fable[^a-z0-9]*5[.-]?1(?![.\d])/i,
      /claude-fable-5[.-]?1/i,
    ],
    // Launched 2026-09-01.
    newUntil: new Date('2026-09-06T00:00:00Z'),
  },

  [ModelID.CLAUDE_HAIKU_3_5]: {
    id: ModelID.CLAUDE_HAIKU_3_5,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Haiku 3.5 v1',
    shortName: 'Haiku 3.5 v1',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: [ApiProvider.ANTHROPIC],
    reasoningEffort: { supported: [RE.None], default: RE.None },
    tier: LLMModelTier.Standard,
    availableInCLI: false,
    pdf: true,
    contextLimits: claudeHaikuLimits,
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.32 },
    regionOverrides: {
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
  },

  [ModelID.CLAUDE_HAIKU_5_5]: {
    id: ModelID.CLAUDE_HAIKU_5_5,
    name: 'Haiku 5.5',
    shortName: 'Haiku 5.5',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: ANTHROPIC_ALL_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.ANTHROPIC]: {
        modelId: 'claude-haiku-5-5',
        pricing: CLAUDE_HAIKU_55_PRICING,
      },
      [ApiProvider.VERTEX_ANTHROPIC]: { modelId: 'claude-haiku-5-5' },
      [ApiProvider.BEDROCK_ANTHROPIC]: {
        modelId: 'anthropic.claude-haiku-5-5',
      },
      [ApiProvider.AZURE_ANTHROPIC]: {
        modelId: 'claude-haiku-5-5',
        pricing: CLAUDE_HAIKU_55_PRICING,
      },
    },
    routingConfig: ROUTING_CONFIG_KEYS.HAIKU_5_5,
    featureFlag: FactoryFeatureFlags.ClaudeHaiku55,
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    contextLimits: CLAUDE_1M_128K_LIMITS,
    thinking: (effort) => claudeAdaptiveThinkingSummarized(effort, true),
    compactThroughLatestSignedThinking: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationSystemMessages: true,
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.04, outputTokenMultiplier: 5.0 },
    matchPatterns: [/haiku[^a-z0-9]*5[.-]?5/i, /claude-haiku-5-5/i],
    newUntil: new Date('2026-10-12T00:00:00Z'),
  },

  [ModelID.CLAUDE_HAIKU_4_5]: {
    id: ModelID.CLAUDE_HAIKU_4_5,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Haiku 4.5',
    shortName: 'Haiku 4.5',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: ANTHROPIC_BASE_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.VERTEX_ANTHROPIC]: {
        modelId: 'claude-haiku-4-5@20251001',
        locations: { [InferenceRegion.Eu]: 'europe-west1' },
      },
      [ApiProvider.BEDROCK_ANTHROPIC]: {
        modelId: 'anthropic.claude-haiku-4-5-20251001-v1:0',
      },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High],
      default: RE.Off,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    contextLimits: claudeDefaultLimits,
    thinking: claudeThinking,
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.4 },
    regionOverrides: {
      [InferenceRegion.Us]: ANTHROPIC_US_CLOUD_PARTNERS_ONLY,
      [InferenceRegion.In]: BEDROCK_ANTHROPIC_IN_INDIA,
    },
    matchPatterns: [
      /haiku[^a-z0-9]*4\.?5/i,
      /claude-haiku-4-5/i, // Without date suffix
    ],
  },

  [ModelID.ATLAS_0721]: {
    id: ModelID.ATLAS_0721,
    name: 'Atlas 07/21 (Preview)',
    shortName: 'Atlas 07/21',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: [ApiProvider.ANTHROPIC],
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    featureFlag: FactoryFeatureFlags.Atlas0721,
    unreleased: true,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    pdf: true,
    contextLimits: CLAUDE_OPUS_LIMITS_867K_128K,
    thinking: claudeAdaptiveThinkingSummarized,
    disabledForPilots: false,
    cost: { tokenMultiplier: 2.0 },
    // Private preview: US geography is not established for this build.
    regionOverrides: {
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
  },

  [ModelID.ASTER_0715]: {
    id: ModelID.ASTER_0715,
    name: 'Aster 07/15 (Preview)',
    shortName: 'Aster 07/15',
    provider: ModelProvider.ANTHROPIC,
    apiProviders: [ApiProvider.ANTHROPIC],
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    featureFlag: FactoryFeatureFlags.Aster0715,
    unreleased: true,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    pdf: true,
    contextLimits: CLAUDE_OPUS_LIMITS_867K_128K,
    thinking: claudeAdaptiveThinkingSummarized,
    disabledForPilots: false,
    cost: { tokenMultiplier: 2.0 },
    // Private preview: US geography is not established for this build.
    regionOverrides: {
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
  },

  // ============ OPENAI - GPT ============

  [ModelID.GPT_5]: {
    id: ModelID.GPT_5,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5',
    shortName: 'GPT-5',
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    routingConfig: ROUTING_CONFIG_KEYS.GPT5,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    availableInCLI: false,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    contextLimits: OPENAI_400K_32K_LIMITS,
    apiRequest: openaiRequest({ verbosity: 'low' }),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.5 },
    matchPatterns: [/gpt[^a-z0-9]*5(?![.\-\d])/i],
  },

  [ModelID.GPT_5_MINI]: {
    id: ModelID.GPT_5_MINI,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5-mini',
    shortName: 'GPT-5-mini',
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    availableInCLI: false,
    pdf: true,
    contextLimits: OPENAI_400K_32K_LIMITS,
    apiRequest: openaiRequest(),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.1 },
    matchPatterns: [/gpt[^a-z0-9]*5[^a-z0-9]*mini/i],
  },

  [ModelID.GPT_5_NANO]: {
    id: ModelID.GPT_5_NANO,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5-nano',
    shortName: 'GPT-5-nano',
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    availableInCLI: false,
    pdf: true,
    contextLimits: OPENAI_400K_32K_LIMITS,
    apiRequest: openaiRequest(),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.02 },
  },

  [ModelID.GPT_5_CODEX]: {
    id: ModelID.GPT_5_CODEX,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5-Codex',
    shortName: 'GPT-5-Codex',
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    routingConfig: ROUTING_CONFIG_KEYS.GPT5_CODEX,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    deprecation: {
      date: '2026-07-23',
      hard: {
        fallbackModelId: ModelID.GPT_5_5,
      },
    },
    availableInCLI: false,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    contextLimits: OPENAI_400K_32K_LIMITS,
    apiRequest: openaiRequest({
      parallelToolCalls: false,
    }),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.5 },
    matchPatterns: [/gpt[^a-z0-9]*5[^a-z0-9]*codex(?![a-z0-9])/i],
  },

  [ModelID.GPT_5_1]: {
    id: ModelID.GPT_5_1,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.1',
    shortName: 'GPT-5.1',
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    routingConfig: ROUTING_CONFIG_KEYS.GPT51,
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High],
      default: RE.None,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    availableInCLI: false,
    compatibilityGroup: 'gpt5-family',
    contextLimits: OPENAI_400K_32K_LIMITS,
    // GPT-5.1 doesn't support verbosity parameter (only GPT-5.2+)
    apiRequest: openaiRequest(),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.5 },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?1(?![a-z0-9]*codex|[.\da-z])/i],
  },

  [ModelID.GPT_5_1_CODEX]: {
    id: ModelID.GPT_5_1_CODEX,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.1-Codex',
    shortName: 'GPT-5.1-Codex',
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    routingConfig: ROUTING_CONFIG_KEYS.GPT51_CODEX,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    deprecation: {
      date: '2026-07-23',
      hard: {
        fallbackModelId: ModelID.GPT_5_5,
      },
    },
    pdf: true,
    availableInCLI: false,
    compatibilityGroup: 'gpt5-family',
    contextLimits: OPENAI_400K_32K_LIMITS,
    apiRequest: openaiRequest({
      parallelToolCalls: false,
      extendedCache: true,
    }),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.5 },
    matchPatterns: [
      /gpt[^a-z0-9]*5[.-]?1[^a-z0-9]*codex(?![a-z0-9]*(max|mini))/i,
    ],
  },

  [ModelID.GPT_5_1_CODEX_MAX]: {
    id: ModelID.GPT_5_1_CODEX_MAX,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.1-Codex-Max',
    shortName: 'GPT-5.1-Codex-Max',
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    deprecation: {
      date: '2026-07-23',
      hard: {
        fallbackModelId: ModelID.GPT_5_5,
      },
    },
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    contextLimits: OPENAI_400K_32K_LIMITS,
    apiRequest: openaiRequest({
      parallelToolCalls: false,
      extendedCache: true,
    }),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.5 },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?1[^a-z0-9]*codex[^a-z0-9]*max/i],
  },

  [ModelID.GPT_5_2]: {
    id: ModelID.GPT_5_2,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.2',
    shortName: 'GPT-5.2',
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI, ApiProvider.AZURE_OPENAI],
    routingConfig: ROUTING_CONFIG_KEYS.GPT52,
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.Low,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    contextLimits: OPENAI_400K_128K_LIMITS,
    apiRequest: openaiRequest({ verbosity: 'low' }),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.7,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?2(?![.\d])/i],
  },

  [ModelID.GPT_5_2_CODEX]: {
    id: ModelID.GPT_5_2_CODEX,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.2-Codex',
    shortName: 'GPT-5.2-Codex',
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    deprecation: {
      date: '2026-07-23',
      hard: {
        fallbackModelId: ModelID.GPT_5_5,
      },
    },
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    contextLimits: OPENAI_400K_128K_LIMITS,
    apiRequest: openaiRequest({
      parallelToolCalls: true,
      extendedCache: true,
      safetyId: true,
    }),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.7 },
    matchPatterns: [
      /gpt[^a-z0-9]*5[.-]?2[^a-z0-9]*codex/i,
      /codex[^a-z0-9]*gpt[^a-z0-9]*5[.-]?2/i,
    ],
  },

  [ModelID.GPT_5_3_CODEX]: {
    id: ModelID.GPT_5_3_CODEX,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.3-Codex',
    shortName: 'GPT-5.3-Codex',
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI, ApiProvider.AZURE_OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: {
        pricing: {
          source: 'https://developers.openai.com/api/docs/pricing',
          rates: { input: '0.7', output: '5.6', cacheRead: '0.07' },
          regionalMultipliers: {
            [InferenceRegion.Eu]: '1',
            [InferenceRegion.Us]: '1',
          },
        },
      },
    },
    routingConfig: ROUTING_CONFIG_KEYS.GPT53_CODEX,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    contextLimits: OPENAI_400K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.7,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    // OpenAI's US-residency endpoint does not serve gpt-5.3-codex, and Azure
    // has no provisioned US route.
    regionOverrides: {
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
    matchPatterns: [
      /gpt[^a-z0-9]*5[.-]?3[^a-z0-9]*codex(?![.\d])/i,
      /codex[^a-z0-9]*gpt[^a-z0-9]*5[.-]?3(?![.\d])/i,
    ],
  },

  [ModelID.GPT_5_3_CODEX_FAST]: {
    id: ModelID.GPT_5_3_CODEX_FAST,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.3-Codex Fast Mode',
    shortName: 'GPT-5.3-Codex Fast',
    baseVariant: ModelID.GPT_5_3_CODEX,
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: {
        pricing: {
          source: 'https://developers.openai.com/api/docs/pricing',
          rates: { input: '1.4', output: '11.2', cacheRead: '0.14' },
          regionalMultipliers: {
            [InferenceRegion.Eu]: '1',
            [InferenceRegion.Us]: '1',
          },
        },
      },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    contextLimits: OPENAI_400K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_PRIORITY,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 1.4,
      outputTokenMultiplier: 8,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    regionOverrides: {
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
    matchPatterns: [
      /gpt[^a-z0-9]*5[.-]?3[^a-z0-9]*codex[^a-z0-9]*fast/i,
      /codex[^a-z0-9]*gpt[^a-z0-9]*5[.-]?3[^a-z0-9]*fast/i,
    ],
  },

  [ModelID.GPT_5_4]: {
    id: ModelID.GPT_5_4,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.4',
    shortName: 'GPT-5.4',
    provider: ModelProvider.OPENAI,
    apiProviders: [
      ApiProvider.OPENAI,
      ApiProvider.BEDROCK_OPENAI,
      ApiProvider.AZURE_OPENAI,
      ApiProvider.DATABRICKS,
    ],
    apiProviderConfig: {
      [ApiProvider.BEDROCK_OPENAI]: { modelId: 'openai.gpt-5.4' },
      [ApiProvider.DATABRICKS]: { modelId: 'databricks-gpt-5-4' },
    },
    bedrockOpenAIEndpoint: 'mantle',
    routingConfig: ROUTING_CONFIG_KEYS.GPT54,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    bedrockOpenAIRegion: 'us-west-2',
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.OPENAI] },
    },
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 1.0,
      outputTokenMultiplier: 6,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?4(?![.\d])/i],
  },

  [ModelID.GPT_5_4_FAST]: {
    id: ModelID.GPT_5_4_FAST,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.4 Fast Mode',
    shortName: 'GPT-5.4 Fast Mode',
    baseVariant: ModelID.GPT_5_4,
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI, ApiProvider.AZURE_OPENAI],
    routingConfig: ROUTING_CONFIG_KEYS.GPT54,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_PRIORITY,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 2.0,
      outputTokenMultiplier: 6,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?4[^a-z0-9]*fast/i],
  },

  [ModelID.GPT_5_4_MINI]: {
    id: ModelID.GPT_5_4_MINI,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.4 Mini',
    shortName: 'GPT-5.4 Mini',
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI, ApiProvider.AZURE_OPENAI],
    routingConfig: ROUTING_CONFIG_KEYS.GPT54_MINI,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    contextLimits: OPENAI_400K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.3,
      outputTokenMultiplier: 6,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?4[^a-z0-9]*mini/i],
  },

  [ModelID.GPT_5_4_MINI_FAST]: {
    id: ModelID.GPT_5_4_MINI_FAST,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.4 Mini Fast Mode',
    shortName: 'GPT-5.4 Mini Fast Mode',
    baseVariant: ModelID.GPT_5_4_MINI,
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI, ApiProvider.AZURE_OPENAI],
    routingConfig: ROUTING_CONFIG_KEYS.GPT54_MINI,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    contextLimits: OPENAI_400K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_PRIORITY,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.6,
      outputTokenMultiplier: 6,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?4[^a-z0-9]*mini[^a-z0-9]*fast/i],
  },

  [ModelID.GPT_5_5]: {
    id: ModelID.GPT_5_5,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.5',
    shortName: 'GPT-5.5',
    provider: ModelProvider.OPENAI,
    apiProviders: [
      ApiProvider.OPENAI,
      ApiProvider.BEDROCK_OPENAI,
      ApiProvider.AZURE_OPENAI,
      // Snowflake keeps GPT-5.5 in Private Preview and does not yet offer ZDR
      // for it. Keep this route excluded until Snowflake confirms ZDR.
      ApiProvider.DATABRICKS,
    ],
    apiProviderConfig: {
      [ApiProvider.BEDROCK_OPENAI]: { modelId: 'openai.gpt-5.5' },
      [ApiProvider.DATABRICKS]: { modelId: 'databricks-gpt-5-5' },
    },
    bedrockOpenAIEndpoint: 'mantle',
    routingConfig: ROUTING_CONFIG_KEYS.GPT55,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    bedrockOpenAIRegion: 'us-east-2',
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.OPENAI] },
    },
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 2.0,
      outputTokenMultiplier: 6,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?5(?![.\d])/i],
  },

  [ModelID.GPT_5_5_FAST]: {
    id: ModelID.GPT_5_5_FAST,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.5 Fast Mode',
    shortName: 'GPT-5.5 Fast Mode',
    baseVariant: ModelID.GPT_5_5,
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI, ApiProvider.AZURE_OPENAI],
    routingConfig: ROUTING_CONFIG_KEYS.GPT55,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_PRIORITY,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 5.0,
      outputTokenMultiplier: 6,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?5[^a-z0-9]*fast/i],
  },

  [ModelID.GPT_5_5_PRO]: {
    id: ModelID.GPT_5_5_PRO,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.5 Pro',
    shortName: 'GPT-5.5 Pro',
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    reasoningEffort: {
      supported: [RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: true,
    cost: {
      tokenMultiplier: 12.0,
      outputTokenMultiplier: 6,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?5[^a-z0-9]*pro/i],
  },

  [ModelID.GPT_5_6_SOL]: {
    id: ModelID.GPT_5_6_SOL,
    name: 'GPT-5.6 Sol',
    shortName: 'GPT-5.6 Sol',
    provider: ModelProvider.OPENAI,
    apiProviders: OPENAI_ALL_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.BEDROCK_OPENAI]: { modelId: 'openai.gpt-5.6-sol' },
      [ApiProvider.SNOWFLAKE]: { modelId: 'openai-gpt-5.6-sol' },
      [ApiProvider.DATABRICKS]: { modelId: 'databricks-gpt-5-6-sol' },
    },
    routingConfig: ROUTING_CONFIG_KEYS.GPT56_SOL,
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    bedrockOpenAIRegion: 'us-east-2',
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.OPENAI] },
    },
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 2.0,
      outputTokenMultiplier: 5.0,
      promotions: [OPENAI_GROK_PROMOTION, GPT_56_SOL_PROMOTION],
    },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?6[^a-z0-9]*sol(?![^a-z0-9]*fast)/i],
    // Launched 2026-07-09.
    newUntil: new Date('2026-07-14T00:00:00Z'),
  },

  [ModelID.GPT_5_6_SOL_FAST]: {
    id: ModelID.GPT_5_6_SOL_FAST,
    name: 'GPT-5.6 Sol Fast Mode',
    shortName: 'GPT-5.6 Sol Fast Mode',
    baseVariant: ModelID.GPT_5_6_SOL,
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI, ApiProvider.AZURE_OPENAI],
    routingConfig: ROUTING_CONFIG_KEYS.GPT56_SOL,
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    unreleased: true,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_PRIORITY,
    disabledForPilots: false,
    // Fast mode bills at 2x Sol: $8.00/M input, $40.00/M output.
    cost: {
      tokenMultiplier: 4.0,
      outputTokenMultiplier: 5.0,
      promotions: [OPENAI_GROK_PROMOTION, GPT_56_SOL_PROMOTION],
    },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?6[^a-z0-9]*(?:sol[^a-z0-9]*)?fast/i],
    // Launched 2026-07-30.
    newUntil: new Date('2026-08-04T00:00:00Z'),
  },

  [ModelID.GPT_5_6_TERRA]: {
    id: ModelID.GPT_5_6_TERRA,
    name: 'GPT-5.6 Terra',
    shortName: 'GPT-5.6 Terra',
    provider: ModelProvider.OPENAI,
    apiProviders: OPENAI_ALL_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.BEDROCK_OPENAI]: { modelId: 'openai.gpt-5.6-terra' },
      [ApiProvider.SNOWFLAKE]: { modelId: 'openai-gpt-5.6-terra' },
      [ApiProvider.DATABRICKS]: { modelId: 'databricks-gpt-5-6-terra' },
    },
    routingConfig: ROUTING_CONFIG_KEYS.GPT56_TERRA,
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    bedrockOpenAIRegion: 'us-east-2',
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.OPENAI] },
      [InferenceRegion.In]: BEDROCK_OPENAI_IN_INDIA,
    },
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: false,
    // $2.00/M input, $12.00/M output.
    cost: {
      tokenMultiplier: 0.8,
      outputTokenMultiplier: 6.0,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?6[^a-z0-9]*terra(?![^a-z0-9]*flex)/i],
    // Launched 2026-07-09.
    newUntil: new Date('2026-07-14T00:00:00Z'),
  },

  // Flex-tier variants (`*_FLEX`, GPT-5.6 and GPT-6). Not user-facing:
  // availableInCLI is false and they are absent from CLI_MODEL_ORDER, so they
  // never appear in a picker; only server-side callers name them directly.
  // Like fast variants they carry their own request tier and pricing, but
  // deliberately not `baseVariant`, which would wire them into /fast.
  // `inheritsPolicyFrom` keeps an admin allowlist or block on the base model
  // in force for the hidden variant, and a base model's feature flag gates its
  // variant too. Flex exists only on OpenAI direct, and OpenAI's EU data
  // residency serves Standard processing only, so every variant is
  // unavailable in the EU region.
  [ModelID.GPT_5_6_TERRA_FLEX]: {
    id: ModelID.GPT_5_6_TERRA_FLEX,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.6 Terra Flex',
    shortName: 'GPT-5.6 Terra Flex',
    inheritsPolicyFrom: ModelID.GPT_5_6_TERRA,
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: { modelId: 'gpt-5.6-terra' },
    },
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [] },
    },
    routingConfig: ROUTING_CONFIG_KEYS.GPT56_TERRA,
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    availableInCLI: false,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_FLEX,
    disabledForPilots: false,
    // Flex bills at half of Terra: half the input multiplier, same output ratio.
    cost: {
      tokenMultiplier: 0.4,
      outputTokenMultiplier: 6.0,
    },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?6[^a-z0-9]*terra[^a-z0-9]*flex/i],
  },

  [ModelID.GPT_5_6_LUNA]: {
    id: ModelID.GPT_5_6_LUNA,
    name: 'GPT-5.6 Luna',
    shortName: 'GPT-5.6 Luna',
    provider: ModelProvider.OPENAI,
    apiProviders: OPENAI_ALL_PROVIDERS,
    apiProviderConfig: {
      [ApiProvider.BEDROCK_OPENAI]: { modelId: 'openai.gpt-5.6-luna' },
      [ApiProvider.SNOWFLAKE]: { modelId: 'openai-gpt-5.6-luna' },
      [ApiProvider.DATABRICKS]: { modelId: 'databricks-gpt-5-6-luna' },
    },
    routingConfig: ROUTING_CONFIG_KEYS.GPT56_LUNA,
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    bedrockOpenAIRegion: 'us-east-2',
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.OPENAI] },
      [InferenceRegion.In]: BEDROCK_OPENAI_IN_INDIA,
    },
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: false,
    // $0.20/M input, $1.20/M output.
    cost: {
      tokenMultiplier: 0.08,
      outputTokenMultiplier: 6.0,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?6[^a-z0-9]*luna(?![^a-z0-9]*flex)/i],
    // Launched 2026-07-09.
    newUntil: new Date('2026-07-14T00:00:00Z'),
  },

  [ModelID.GPT_5_6_LUNA_FLEX]: {
    id: ModelID.GPT_5_6_LUNA_FLEX,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-5.6 Luna Flex',
    shortName: 'GPT-5.6 Luna Flex',
    inheritsPolicyFrom: ModelID.GPT_5_6_LUNA,
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: { modelId: 'gpt-5.6-luna' },
    },
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [] },
    },
    routingConfig: ROUTING_CONFIG_KEYS.GPT56_LUNA,
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    availableInCLI: false,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_FLEX,
    disabledForPilots: false,
    // Flex bills at half of Luna: half the input multiplier, same output ratio.
    cost: {
      tokenMultiplier: 0.04,
      outputTokenMultiplier: 6.0,
    },
    matchPatterns: [/gpt[^a-z0-9]*5[.-]?6[^a-z0-9]*luna[^a-z0-9]*flex/i],
  },

  // GA identity with capabilities inherited from GPT-6 Astra.
  // Confirm the serving contract before enabling access.
  [ModelID.GPT_6_2_ASTRA]: {
    id: ModelID.GPT_6_2_ASTRA,
    name: 'GPT-6.2 Astra',
    shortName: 'GPT-6.2 Astra',
    provider: ModelProvider.OPENAI,
    systemPromptReminders: [ModelSystemPromptReminder.AstraAutonomy],
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: {
        pricing: {
          source: 'pending-official-pricing-docs',
          // FSC per 1M tokens, converted from USD at $2.50 per FSC.
          rates: {
            input: '3.2',
            output: '16',
            cacheRead: '0.16',
            cacheWrite: {
              [PromptCacheRetention.ThirtyMinutes]: '4',
              [PromptCacheRetention.TwelveHours]: '8',
            },
          },
          longContext: {
            inputTokenThreshold: 272_000,
            rates: {
              input: '6.4',
              output: '24',
              cacheRead: '0.32',
              cacheWrite: {
                [PromptCacheRetention.ThirtyMinutes]: '8',
                [PromptCacheRetention.TwelveHours]: '16',
              },
            },
          },
        },
      },
    },
    featureFlag: FactoryFeatureFlags.Gpt62Astra,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    compactThroughLatestSignedThinking: true,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: false,
    // Standard: $8/M input, $0.40/M cached input, $40/M output.
    // Long-context rates above are provider metadata, not legacy billing weights.
    // The predecessor's expired launch promotion does not carry forward.
    cost: {
      tokenMultiplier: 3.2,
      cacheReadTokenMultiplier: 0.05,
      outputTokenMultiplier: 5.0,
    },
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [] },
    },
    matchPatterns: [
      /gpt[^a-z0-9]*6[.-]?2[^a-z0-9]*astra(?![^a-z0-9]*(?:flex|(?:ultra[^a-z0-9]*)?fast))/i,
    ],
    // Launched 2026-11-17.
    newUntil: new Date('2026-11-22T00:00:00Z'),
  },

  // GA identity with capabilities inherited from GPT-6.1 Sol.
  [ModelID.GPT_6_2_SOL]: {
    id: ModelID.GPT_6_2_SOL,
    name: 'GPT-6.2 Sol',
    shortName: 'GPT-6.2 Sol',
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: {
        pricing: {
          source: 'pending-official-pricing-docs',
          // FSC per 1M tokens, converted from USD at $2.50 per FSC.
          rates: {
            input: '0.8',
            output: '4',
            cacheRead: '0.04',
            cacheWrite: {
              [PromptCacheRetention.ThirtyMinutes]: '1',
              [PromptCacheRetention.TwelveHours]: '2',
            },
          },
          longContext: {
            inputTokenThreshold: 272_000,
            rates: {
              input: '1.6',
              output: '6',
              cacheRead: '0.08',
              cacheWrite: {
                [PromptCacheRetention.ThirtyMinutes]: '2',
                [PromptCacheRetention.TwelveHours]: '4',
              },
            },
          },
        },
      },
    },
    featureFlag: FactoryFeatureFlags.Gpt62Sol,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    compactThroughLatestSignedThinking: true,
    systemPromptReminders: [ModelSystemPromptReminder.SolTask],
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.OPENAI] },
    },
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: false,
    // Standard: $2/M input, $0.10/M cached input, $10/M output.
    // Long-context rates above are provider metadata, not legacy billing weights.
    cost: {
      tokenMultiplier: 0.8,
      cacheReadTokenMultiplier: 0.05,
      outputTokenMultiplier: 5.0,
    },
    matchPatterns: [
      /gpt[^a-z0-9]*6[.-]?2[^a-z0-9]*sol(?![^a-z0-9]*(?:flex|(?:ultra[^a-z0-9]*)?fast))/i,
    ],
    // Launched 2026-11-17.
    newUntil: new Date('2026-11-22T00:00:00Z'),
  },

  [ModelID.GPT_6_2_ASTRA_FAST]: {
    id: ModelID.GPT_6_2_ASTRA_FAST,
    name: 'GPT-6.2 Astra Fast Mode',
    shortName: 'GPT-6.2 Astra Fast Mode',
    baseVariant: ModelID.GPT_6_2_ASTRA,
    provider: ModelProvider.OPENAI,
    systemPromptReminders: [ModelSystemPromptReminder.AstraAutonomy],
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: {
        pricing: {
          source: 'pending-official-pricing-docs',
          rates: {
            input: '6.4',
            output: '32',
            cacheRead: '0.32',
            cacheWrite: {
              [PromptCacheRetention.ThirtyMinutes]: '8',
              [PromptCacheRetention.TwelveHours]: '16',
            },
          },
          longContext: {
            inputTokenThreshold: 272_000,
            rates: {
              input: '12.8',
              output: '48',
              cacheRead: '0.64',
              cacheWrite: {
                [PromptCacheRetention.ThirtyMinutes]: '16',
                [PromptCacheRetention.TwelveHours]: '32',
              },
            },
          },
        },
      },
    },
    featureFlag: FactoryFeatureFlags.Gpt62AstraFast,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    compactThroughLatestSignedThinking: true,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_PRIORITY,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 6.4,
      cacheReadTokenMultiplier: 0.05,
      outputTokenMultiplier: 5.0,
    },
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [] },
    },
    matchPatterns: [/gpt[^a-z0-9]*6[.-]?2[^a-z0-9]*astra[^a-z0-9]*fast/i],
    // Launched 2026-11-17.
    newUntil: new Date('2026-11-22T00:00:00Z'),
  },

  [ModelID.GPT_6_2_ASTRA_ULTRAFAST]: {
    id: ModelID.GPT_6_2_ASTRA_ULTRAFAST,
    name: 'GPT-6.2 Astra Ultra Fast',
    shortName: 'GPT-6.2 Astra Ultra Fast',
    baseVariant: ModelID.GPT_6_2_ASTRA,
    provider: ModelProvider.OPENAI,
    systemPromptReminders: [ModelSystemPromptReminder.AstraAutonomy],
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: {
        pricing: {
          source: 'pending-official-pricing-docs',
          rates: {
            input: '9.6',
            output: '48',
            cacheRead: '0.48',
            cacheWrite: {
              [PromptCacheRetention.ThirtyMinutes]: '12',
              [PromptCacheRetention.TwelveHours]: '24',
            },
          },
          longContext: {
            inputTokenThreshold: 272_000,
            rates: {
              input: '19.2',
              output: '72',
              cacheRead: '0.96',
              cacheWrite: {
                [PromptCacheRetention.ThirtyMinutes]: '24',
                [PromptCacheRetention.TwelveHours]: '48',
              },
            },
          },
        },
      },
    },
    featureFlag: FactoryFeatureFlags.Gpt62AstraUltrafast,
    explicitOptInRequirement: {
      kind: ModelExplicitOptInRequirementKind.HighCost,
      modelFamily: ModelID.GPT_6_2_ASTRA_ULTRAFAST,
      tosVersion: MODEL_HIGH_COST_OPT_IN_TOS_VERSION,
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    compactThroughLatestSignedThinking: true,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_ULTRAFAST,
    disabledForPilots: true,
    cost: {
      tokenMultiplier: 9.6,
      cacheReadTokenMultiplier: 0.05,
      outputTokenMultiplier: 5.0,
    },
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [] },
    },
    matchPatterns: [
      /gpt[^a-z0-9]*6[.-]?2[^a-z0-9]*astra[^a-z0-9]*ultra[^a-z0-9]*fast/i,
    ],
    // Launched 2026-11-17.
    newUntil: new Date('2026-11-22T00:00:00Z'),
  },

  [ModelID.GPT_6_2_SOL_FAST]: {
    id: ModelID.GPT_6_2_SOL_FAST,
    name: 'GPT-6.2 Sol Fast Mode',
    shortName: 'GPT-6.2 Sol Fast Mode',
    baseVariant: ModelID.GPT_6_2_SOL,
    provider: ModelProvider.OPENAI,
    compatibilityGroup: 'gpt5-family',
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: {
        pricing: {
          source: 'pending-official-pricing-docs',
          rates: {
            input: '1.6',
            output: '8',
            cacheRead: '0.08',
            cacheWrite: {
              [PromptCacheRetention.ThirtyMinutes]: '2',
              [PromptCacheRetention.TwelveHours]: '4',
            },
          },
          longContext: {
            inputTokenThreshold: 272_000,
            rates: {
              input: '3.2',
              output: '12',
              cacheRead: '0.16',
              cacheWrite: {
                [PromptCacheRetention.ThirtyMinutes]: '4',
                [PromptCacheRetention.TwelveHours]: '8',
              },
            },
          },
        },
      },
    },
    featureFlag: FactoryFeatureFlags.Gpt62SolFast,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    compactThroughLatestSignedThinking: true,
    systemPromptReminders: [ModelSystemPromptReminder.SolTask],
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_PRIORITY,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 1.6,
      cacheReadTokenMultiplier: 0.05,
      outputTokenMultiplier: 5.0,
    },
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.OPENAI] },
    },
    matchPatterns: [/gpt[^a-z0-9]*6[.-]?2[^a-z0-9]*sol[^a-z0-9]*fast/i],
    // Launched 2026-11-17.
    newUntil: new Date('2026-11-22T00:00:00Z'),
  },

  [ModelID.GPT_6_2_SOL_ULTRAFAST]: {
    id: ModelID.GPT_6_2_SOL_ULTRAFAST,
    name: 'GPT-6.2 Sol Ultra Fast',
    shortName: 'GPT-6.2 Sol Ultra Fast',
    baseVariant: ModelID.GPT_6_2_SOL,
    provider: ModelProvider.OPENAI,
    compatibilityGroup: 'gpt5-family',
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: {
        pricing: {
          source: 'pending-official-pricing-docs',
          rates: {
            input: '2.4',
            output: '12',
            cacheRead: '0.12',
            cacheWrite: {
              [PromptCacheRetention.ThirtyMinutes]: '3',
              [PromptCacheRetention.TwelveHours]: '6',
            },
          },
          longContext: {
            inputTokenThreshold: 272_000,
            rates: {
              input: '4.8',
              output: '18',
              cacheRead: '0.24',
              cacheWrite: {
                [PromptCacheRetention.ThirtyMinutes]: '6',
                [PromptCacheRetention.TwelveHours]: '12',
              },
            },
          },
        },
      },
    },
    featureFlag: FactoryFeatureFlags.Gpt62SolUltrafast,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    compactThroughLatestSignedThinking: true,
    systemPromptReminders: [ModelSystemPromptReminder.SolTask],
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_ULTRAFAST,
    disabledForPilots: true,
    cost: {
      tokenMultiplier: 2.4,
      cacheReadTokenMultiplier: 0.05,
      outputTokenMultiplier: 5.0,
    },
    // GPT-6.2 Sol Ultrafast does not support EU data residency.
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [] },
    },
    matchPatterns: [
      /gpt[^a-z0-9]*6[.-]?2[^a-z0-9]*sol[^a-z0-9]*ultra[^a-z0-9]*fast/i,
    ],
    // Launched 2026-11-17.
    newUntil: new Date('2026-11-22T00:00:00Z'),
  },

  [ModelID.GPT_6_ASTRA]: {
    id: ModelID.GPT_6_ASTRA,
    name: 'GPT-6 Astra',
    shortName: 'GPT-6 Astra',
    provider: ModelProvider.OPENAI,
    systemPromptReminders: [ModelSystemPromptReminder.AstraAutonomy],
    apiProviders: [
      ApiProvider.OPENAI,
      ApiProvider.BEDROCK_OPENAI,
      ApiProvider.SNOWFLAKE,
      ApiProvider.AZURE_OPENAI,
    ],
    apiProviderConfig: {
      [ApiProvider.BEDROCK_OPENAI]: { modelId: 'openai.gpt-6-astra' },
      [ApiProvider.SNOWFLAKE]: { modelId: 'openai-gpt-6-astra' },
    },
    routingConfig: ROUTING_CONFIG_KEYS.GPT6_ASTRA,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    bedrockOpenAIRegion: 'us-east-2',
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: false,
    // Official OpenAI pricing, retrieved 2026-09-03:
    // https://openai.com/api/pricing
    // $10/M input, $1/M cached input, and $50/M output.
    cost: {
      tokenMultiplier: 4.0,
      outputTokenMultiplier: 5.0,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [] },
    },
    matchPatterns: [
      /gpt[^a-z0-9]*6[^a-z0-9]*astra(?![^a-z0-9]*(?:flex|(?:ultra[^a-z0-9]*)?fast))/i,
    ],
    // Launched 2026-09-03.
    newUntil: new Date('2026-09-08T00:00:00Z'),
  },

  [ModelID.GPT_6_ASTRA_ULTRAFAST]: {
    id: ModelID.GPT_6_ASTRA_ULTRAFAST,
    name: 'GPT-6 Astra Ultra Fast',
    shortName: 'GPT-6 Astra Ultra Fast',
    baseVariant: ModelID.GPT_6_ASTRA,
    provider: ModelProvider.OPENAI,
    systemPromptReminders: [ModelSystemPromptReminder.AstraAutonomy],
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: { modelId: 'gpt-6-astra' },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    featureFlag: FactoryFeatureFlags.Gpt6AstraUltrafast,
    explicitOptInRequirement: {
      kind: ModelExplicitOptInRequirementKind.HighCost,
      modelFamily: ModelID.GPT_6_ASTRA_ULTRAFAST,
      tosVersion: MODEL_HIGH_COST_OPT_IN_TOS_VERSION,
    },
    pdf: true,
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_ULTRAFAST,
    disabledForPilots: true,
    // OpenAI Ultrafast, USD per 1M tokens, retrieved 2026-09-29:
    // https://developers.openai.com/api/docs/pricing?latest-pricing=ultrafast
    // Short context: $60 input, $6 cached input, $75 cache writes, $300 output.
    // Long-context pricing requires separate billing support before rollout.
    cost: {
      tokenMultiplier: 24.0,
      outputTokenMultiplier: 5.0,
    },
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [] },
    },
    matchPatterns: [
      /gpt[^a-z0-9]*6[^a-z0-9]*astra[^a-z0-9]*ultra[^a-z0-9]*fast/i,
    ],
    newUntil: new Date('2026-10-05T00:00:00Z'),
  },

  [ModelID.GPT_6_ASTRA_FLEX]: {
    id: ModelID.GPT_6_ASTRA_FLEX,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-6 Astra Flex',
    shortName: 'GPT-6 Astra Flex',
    inheritsPolicyFrom: ModelID.GPT_6_ASTRA,
    provider: ModelProvider.OPENAI,
    systemPromptReminders: [ModelSystemPromptReminder.AstraAutonomy],
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: { modelId: 'gpt-6-astra' },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    availableInCLI: false,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_FLEX,
    disabledForPilots: false,
    // Flex bills at half of Astra: half the input multiplier, same output ratio.
    cost: {
      tokenMultiplier: 2.0,
      outputTokenMultiplier: 5.0,
    },
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [] },
    },
    matchPatterns: [/gpt[^a-z0-9]*6[^a-z0-9]*astra[^a-z0-9]*flex/i],
  },

  [ModelID.GPT_6_1_SOL]: {
    id: ModelID.GPT_6_1_SOL,
    name: 'GPT-6.1 Sol',
    shortName: 'GPT-6.1 Sol',
    provider: ModelProvider.OPENAI,
    apiProviders: [
      ApiProvider.OPENAI,
      ApiProvider.BEDROCK_OPENAI,
      ApiProvider.DATABRICKS,
      ApiProvider.AZURE_OPENAI,
    ],
    apiProviderConfig: {
      [ApiProvider.BEDROCK_OPENAI]: { modelId: 'openai.gpt-6.1-sol' },
      [ApiProvider.DATABRICKS]: { modelId: 'databricks-gpt-6-1-sol' },
    },
    routingConfig: ROUTING_CONFIG_KEYS.GPT61_SOL,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    systemPromptReminders: [ModelSystemPromptReminder.SolTask],
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.OPENAI] },
    },
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: false,
    // OpenAI Standard, USD per 1M tokens, retrieved 2026-09-29:
    // https://developers.openai.com/api/docs/models/gpt-6.1-sol
    // Short context: $2 input, $0.10 cached input, $2.50 writes, $10 output.
    // Long-context pricing requires separate billing support before rollout.
    cost: {
      tokenMultiplier: 0.8,
      cacheReadTokenMultiplier: 0.05,
      outputTokenMultiplier: 5.0,
    },
    matchPatterns: [
      /gpt[^a-z0-9]*6[.-]?1[^a-z0-9]*sol(?![^a-z0-9]*(?:ultra[^a-z0-9]*)?fast)/i,
    ],
    newUntil: new Date('2026-10-05T00:00:00Z'),
  },

  [ModelID.GPT_6_1_TERRA]: {
    id: ModelID.GPT_6_1_TERRA,
    name: 'GPT-6.1 Terra',
    shortName: 'GPT-6.1 Terra',
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    featureFlag: FactoryFeatureFlags.Gpt61Terra,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.4,
      cacheReadTokenMultiplier: 0.05,
      outputTokenMultiplier: 5.0,
    },
    matchPatterns: [
      /gpt[^a-z0-9]*6[.-]?1[^a-z0-9]*terra(?![^a-z0-9]*(?:flex|fast))/i,
    ],
    newUntil: new Date('2026-11-01T00:00:00Z'),
  },

  [ModelID.GPT_6_1_SOL_ULTRAFAST]: {
    id: ModelID.GPT_6_1_SOL_ULTRAFAST,
    name: 'GPT-6.1 Sol Ultra Fast',
    shortName: 'GPT-6.1 Sol Ultra Fast',
    baseVariant: ModelID.GPT_6_1_SOL,
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI, ApiProvider.BEDROCK_OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: { modelId: 'gpt-6.1-sol' },
      [ApiProvider.BEDROCK_OPENAI]: { modelId: 'openai.gpt-6.1-sol' },
    },
    bedrockOpenAIRegion: 'us-east-1',
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.OPENAI] },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    explicitOptInRequirement: {
      kind: ModelExplicitOptInRequirementKind.HighCost,
      modelFamily: ModelID.GPT_6_1_SOL_ULTRAFAST,
      tosVersion: MODEL_HIGH_COST_OPT_IN_TOS_VERSION,
    },
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    systemPromptReminders: [ModelSystemPromptReminder.SolTask],
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_ULTRAFAST,
    disabledForPilots: true,
    // OpenAI Ultrafast, USD per 1M tokens, retrieved 2026-10-13:
    // https://developers.openai.com/api/docs/pricing?latest-pricing=ultrafast
    // Short context: $12 input, $0.60 cached input, $15 cache writes, $60 output.
    // Long-context pricing requires separate billing support before rollout.
    cost: {
      tokenMultiplier: 4.8,
      cacheReadTokenMultiplier: 0.05,
      outputTokenMultiplier: 5.0,
    },
    matchPatterns: [
      /gpt[^a-z0-9]*6[.-]?1[^a-z0-9]*sol[^a-z0-9]*ultra[^a-z0-9]*fast/i,
    ],
    newUntil: new Date('2026-10-18T00:00:00Z'),
  },

  [ModelID.GPT_6_SOL]: {
    id: ModelID.GPT_6_SOL,
    name: 'GPT-6 Sol',
    shortName: 'GPT-6 Sol',
    provider: ModelProvider.OPENAI,
    apiProviders: [
      ApiProvider.OPENAI,
      ApiProvider.BEDROCK_OPENAI,
      ApiProvider.AZURE_OPENAI,
    ],
    apiProviderConfig: {
      [ApiProvider.BEDROCK_OPENAI]: { modelId: 'openai.gpt-6-sol' },
    },
    routingConfig: ROUTING_CONFIG_KEYS.GPT6_SOL,
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.OPENAI] },
    },
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: false,
    // Standard API rates for requests up to 272K input tokens:
    // $2.00/M input, $10.00/M output.
    cost: {
      tokenMultiplier: 0.8,
      outputTokenMultiplier: 5.0,
    },
    matchPatterns: [/gpt[^a-z0-9]*6[^a-z0-9]*sol(?![^a-z0-9]*(?:flex|fast))/i],
    // Launched 2026-09-22.
    newUntil: new Date('2026-09-27T00:00:00Z'),
  },

  [ModelID.GPT_6_SOL_FAST]: {
    id: ModelID.GPT_6_SOL_FAST,
    name: 'GPT-6 Sol Fast Mode',
    shortName: 'GPT-6 Sol Fast Mode',
    baseVariant: ModelID.GPT_6_SOL,
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: { modelId: 'gpt-6-sol' },
    },
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_PRIORITY,
    disabledForPilots: false,
    // OpenAI prices Fast mode at 2x Standard, retrieved 2026-10-13:
    // https://developers.openai.com/api/docs/models/gpt-6-sol
    // Short context: $4 input, $0.40 cached input, $5 cache writes, $20 output.
    // Long-context pricing requires separate billing support before rollout.
    cost: {
      tokenMultiplier: 1.6,
      outputTokenMultiplier: 5.0,
    },
    // GPT-6 Sol Standard supports EU data residency, but Fast does not.
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [] },
    },
    matchPatterns: [/gpt[^a-z0-9]*6[^a-z0-9]*sol[^a-z0-9]*fast/i],
    newUntil: new Date('2026-10-18T00:00:00Z'),
  },

  [ModelID.GPT_6_SOL_FLEX]: {
    id: ModelID.GPT_6_SOL_FLEX,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-6 Sol Flex',
    shortName: 'GPT-6 Sol Flex',
    inheritsPolicyFrom: ModelID.GPT_6_SOL,
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: { modelId: 'gpt-6-sol' },
    },
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Premium,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    availableInCLI: false,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_FLEX,
    disabledForPilots: false,
    // Flex bills at half of Sol: half the input multiplier, same output ratio.
    cost: {
      tokenMultiplier: 0.4,
      outputTokenMultiplier: 5.0,
    },
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [] },
    },
    matchPatterns: [/gpt[^a-z0-9]*6[^a-z0-9]*sol[^a-z0-9]*flex/i],
  },

  [ModelID.GPT_6_LUNA]: {
    id: ModelID.GPT_6_LUNA,
    name: 'GPT-6 Luna',
    shortName: 'GPT-6 Luna',
    provider: ModelProvider.OPENAI,
    apiProviders: [
      ApiProvider.OPENAI,
      ApiProvider.BEDROCK_OPENAI,
      ApiProvider.AZURE_OPENAI,
    ],
    apiProviderConfig: {
      [ApiProvider.BEDROCK_OPENAI]: { modelId: 'openai.gpt-6-luna' },
    },
    routingConfig: ROUTING_CONFIG_KEYS.GPT6_LUNA,
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.OPENAI] },
    },
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW,
    disabledForPilots: false,
    // Standard API rates for requests up to 272K input tokens:
    // $0.10/M input, $0.50/M output.
    cost: {
      tokenMultiplier: 0.04,
      outputTokenMultiplier: 5.0,
    },
    matchPatterns: [/gpt[^a-z0-9]*6[^a-z0-9]*luna(?![^a-z0-9]*(?:flex|fast))/i],
    // Launched 2026-09-22.
    newUntil: new Date('2026-09-27T00:00:00Z'),
  },

  [ModelID.GPT_6_LUNA_FAST]: {
    id: ModelID.GPT_6_LUNA_FAST,
    name: 'GPT-6 Luna Fast Mode',
    shortName: 'GPT-6 Luna Fast Mode',
    baseVariant: ModelID.GPT_6_LUNA,
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: { modelId: 'gpt-6-luna' },
    },
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_PRIORITY,
    disabledForPilots: false,
    // OpenAI Fast, USD per 1M tokens, retrieved 2026-10-13:
    // https://developers.openai.com/api/docs/pricing?latest-pricing=fast
    // Short context: $0.20 input, $0.02 cached input, $0.25 writes, $1 output.
    // Long-context pricing requires separate billing support before rollout.
    cost: {
      tokenMultiplier: 0.08,
      outputTokenMultiplier: 5.0,
    },
    matchPatterns: [/gpt[^a-z0-9]*6[^a-z0-9]*luna[^a-z0-9]*fast/i],
    newUntil: new Date('2026-10-18T00:00:00Z'),
  },

  [ModelID.GPT_6_LUNA_FLEX]: {
    id: ModelID.GPT_6_LUNA_FLEX,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GPT-6 Luna Flex',
    shortName: 'GPT-6 Luna Flex',
    inheritsPolicyFrom: ModelID.GPT_6_LUNA,
    provider: ModelProvider.OPENAI,
    apiProviders: [ApiProvider.OPENAI],
    apiProviderConfig: {
      [ApiProvider.OPENAI]: { modelId: 'gpt-6-luna' },
    },
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    compatibilityGroup: 'gpt5-family',
    supportsVerbosity: true,
    supportsMidConversationToolChanges: true,
    supportsMidConversationEffortChanges: true,
    availableInCLI: false,
    contextLimits: OPENAI_1050K_128K_LIMITS,
    apiRequest: OPENAI_PARALLEL_CACHED_LOW_FLEX,
    disabledForPilots: false,
    // Flex bills at half of Luna: half the input multiplier, same output ratio.
    cost: {
      tokenMultiplier: 0.02,
      outputTokenMultiplier: 5.0,
    },
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [] },
    },
    matchPatterns: [/gpt[^a-z0-9]*6[^a-z0-9]*luna[^a-z0-9]*flex/i],
  },

  // ============ GOOGLE - GEMINI ============

  [ModelID.GEMINI_2_5_FLASH]: {
    id: ModelID.GEMINI_2_5_FLASH,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Gemini 2.5 Flash',
    shortName: 'Gemini 2.5 Flash',
    provider: ModelProvider.GOOGLE,
    systemPromptReminders: GEMINI_SYSTEM_PROMPT_REMINDERS,
    apiProviders: [ApiProvider.GOOGLE],
    reasoningEffort: {
      supported: [RE.Dynamic, RE.Off, RE.Low, RE.Medium, RE.High],
      default: RE.Dynamic,
    },
    tier: LLMModelTier.Standard,
    availableInCLI: false,
    pdf: true,
    contextLimits: geminiLimits(1048576, 8192, { hasThinking: true }),
    thinking: geminiThinking({ supportsDynamic: true }),
    // Gemini 2.5 Flash uses explicit token budgets for thinking
    apiRequest: geminiRequest({ useBudget: true }),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.12 },
  },

  [ModelID.GEMINI_2_5_PRO]: {
    id: ModelID.GEMINI_2_5_PRO,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Gemini 2.5 Pro',
    shortName: 'Gemini 2.5 Pro',
    provider: ModelProvider.GOOGLE,
    systemPromptReminders: GEMINI_SYSTEM_PROMPT_REMINDERS,
    apiProviders: [ApiProvider.GOOGLE],
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    availableInCLI: false,
    pdf: true,
    contextLimits: geminiLimits(1048576, 8192),
    thinking: geminiThinking(),
    apiRequest: geminiRequest(),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.5 },
  },

  [ModelID.GEMINI_3_PRO]: {
    id: ModelID.GEMINI_3_PRO,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Gemini 3 Pro',
    shortName: 'Gemini 3 Pro',
    provider: ModelProvider.GOOGLE,
    systemPromptReminders: GEMINI_SYSTEM_PROMPT_REMINDERS,
    apiProviders: [ApiProvider.GOOGLE],
    reasoningEffort: {
      supported: [RE.None, RE.Low, RE.Medium, RE.High],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    availableInCLI: false,
    contextLimits: geminiLimits(1000000, 65536),
    thinking: geminiThinking(),
    apiRequest: geminiRequest(),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.8 },
    // Google documents no US multi-region serving for this model.
    regionOverrides: {
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
    matchPatterns: [/gemini[^a-z0-9]*3[^a-z0-9]*pro/i],
  },

  [ModelID.GEMINI_3_1_PRO]: {
    id: ModelID.GEMINI_3_1_PRO,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Gemini 3.1 Pro',
    shortName: 'Gemini 3.1 Pro',
    provider: ModelProvider.GOOGLE,
    systemPromptReminders: GEMINI_SYSTEM_PROMPT_REMINDERS,
    apiProviders: [ApiProvider.GOOGLE],
    apiProviderConfig: {
      [ApiProvider.GOOGLE]: {
        pricing: {
          source: 'https://cloud.google.com/model-garden/pricing',
          rates: { input: '0.8', output: '4.8', cacheRead: '0.08' },
          // The preview's published table lists global prices only.
          regionalMultipliers: {
            [InferenceRegion.Eu]: undefined,
            [InferenceRegion.Us]: undefined,
            [InferenceRegion.In]: undefined,
          },
          longContext: {
            inputTokenThreshold: 200_000,
            rates: { input: '1.6', output: '7.2', cacheRead: '0.16' },
          },
        },
      },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    contextLimits: geminiLimits(1000000, 65536),
    thinking: geminiThinking(),
    apiRequest: geminiRequest({ supportsMedium: true }),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.8 },
    // Google documents no US multi-region serving for this model.
    regionOverrides: {
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
    matchPatterns: [/gemini[^a-z0-9]*3\.?1[^a-z0-9]*pro/i],
  },

  [ModelID.GEMINI_3_FLASH]: {
    id: ModelID.GEMINI_3_FLASH,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Gemini 3 Flash',
    shortName: 'Gemini 3 Flash',
    provider: ModelProvider.GOOGLE,
    systemPromptReminders: GEMINI_SYSTEM_PROMPT_REMINDERS,
    apiProviders: [ApiProvider.GOOGLE],
    reasoningEffort: {
      supported: [RE.Minimal, RE.Low, RE.Medium, RE.High],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    contextLimits: geminiLimits(1000000, 65536),
    thinking: geminiThinking(),
    apiRequest: geminiRequest(),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.2 },
    // Google documents no US multi-region serving for this model.
    regionOverrides: {
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
    matchPatterns: [/gemini[^a-z0-9]*3[^a-z0-9]*flash/i],
  },

  [ModelID.GEMINI_3_5_FLASH]: {
    id: ModelID.GEMINI_3_5_FLASH,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Gemini 3.5 Flash',
    shortName: 'Gemini 3.5 Flash',
    provider: ModelProvider.GOOGLE,
    systemPromptReminders: GEMINI_SYSTEM_PROMPT_REMINDERS,
    apiProviders: [ApiProvider.GOOGLE],
    apiProviderConfig: {
      [ApiProvider.GOOGLE]: {
        pricing: {
          source: 'https://cloud.google.com/model-garden/pricing',
          rates: { input: '0.6', output: '3.6', cacheRead: '0.06' },
        },
      },
    },
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.GOOGLE] },
    },
    reasoningEffort: {
      supported: [RE.Minimal, RE.Low, RE.Medium, RE.High],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    contextLimits: geminiLimits(1000000, 65536),
    thinking: geminiThinking(),
    apiRequest: geminiRequest(),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.6 },
    matchPatterns: [/gemini[^a-z0-9]*3\.?5[^a-z0-9]*flash/i],
  },

  [ModelID.GEMINI_3_6_FLASH]: {
    id: ModelID.GEMINI_3_6_FLASH,
    name: 'Gemini 3.6 Flash',
    shortName: 'Gemini 3.6 Flash',
    provider: ModelProvider.GOOGLE,
    systemPromptReminders: GEMINI_SYSTEM_PROMPT_REMINDERS,
    apiProviders: [ApiProvider.GOOGLE],
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.GOOGLE] },
    },
    // Google rejects THINKING_LEVEL_MINIMAL for this model
    // (400 "Thinking level MINIMAL is not supported for this model").
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    contextLimits: geminiLimits(1000000, 65536),
    thinking: geminiThinking(),
    apiRequest: geminiRequest(),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.6, outputTokenMultiplier: 5.0 },
    matchPatterns: [/gemini[^a-z0-9]*3[.-]?6[^a-z0-9]*flash/i],
    // Launched 2026-07-24.
    newUntil: new Date('2026-07-29T00:00:00Z'),
    deprecation: {
      // Vertex AI retirement date for the Factory-managed route.
      date: '2026-11-19',
      hard: {
        featureFlag: FactoryFeatureFlags.DeprecateGemini36Flash,
        fallbackModelId: ModelID.GEMINI_3_8_FLASH,
      },
    },
  },

  [ModelID.GEMINI_3_7_FLASH]: {
    id: ModelID.GEMINI_3_7_FLASH,
    name: 'Gemini 3.7 Flash',
    shortName: 'Gemini 3.7 Flash',
    provider: ModelProvider.GOOGLE,
    systemPromptReminders: GEMINI_SYSTEM_PROMPT_REMINDERS,
    apiProviders: [ApiProvider.GOOGLE],
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.GOOGLE] },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    contextLimits: geminiLimits(1000000, 65536),
    thinking: geminiThinking(),
    apiRequest: geminiRequest({ supportsMedium: true }),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.6,
      outputTokenMultiplier: 5.0,
      promotions: [GEMINI_FLASH_PROMOTION],
    },
    matchPatterns: [/gemini[^a-z0-9]*3[.-]?7[^a-z0-9]*flash/i],
    // Launched 2026-08-13.
    newUntil: new Date('2026-08-18T00:00:00Z'),
  },

  [ModelID.GEMINI_4_NEON]: {
    id: ModelID.GEMINI_4_NEON,
    name: 'Gemini 4 Neon',
    shortName: 'Gemini 4 Neon',
    provider: ModelProvider.GOOGLE,
    featureFlag: FactoryFeatureFlags.Gemini4Neon,
    systemPromptReminders: GEMINI_SYSTEM_PROMPT_REMINDERS,
    apiProviders: [ApiProvider.GOOGLE],
    apiProviderConfig: {
      [ApiProvider.GOOGLE]: {
        pricing: {
          source: 'pending-official-pricing-docs',
          // $3/$15/$0.15 per million tokens, divided by $2.50 per FSC.
          rates: { input: '1.2', output: '6', cacheRead: '0.06' },
          regionalMultipliers: {
            [InferenceRegion.Eu]: undefined,
            [InferenceRegion.Us]: undefined,
            [InferenceRegion.In]: undefined,
          },
        },
      },
    },
    // The Global route does not establish regional availability.
    regionOverrides: { [InferenceRegion.Us]: UNAVAILABLE_IN_US },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    images: true,
    pdf: true,
    // Foreground GenerateContent uses one segment within the unified window.
    contextLimits: combinedWindowLimits(1_048_576, 65_536),
    thinking: geminiThinking(),
    apiRequest: geminiRequest({
      supportsMedium: true,
      supportsExtraHigh: true,
      omitSamplingParameters: true,
      maxOutputTokens: 65_536,
      preserveNativeContent: true,
    }),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 1.2,
      outputTokenMultiplier: 5,
      cacheReadTokenMultiplier: 0.05,
      promotions: [
        {
          discount: 0.3,
          // Through Sunday, December 6, 2026, Pacific time (midnight PST).
          startsAt: new Date('2026-11-30T23:00:00Z'),
          expiresAt: new Date('2026-12-07T08:00:00Z'),
          label: '30% off',
        },
      ],
    },
    matchPatterns: [/gemini[^a-z0-9]*4[^a-z0-9]*neon/i],
    // Scheduled launch: 2026-11-18 13:00 Pacific.
    newUntil: new Date('2026-11-23T21:00:00Z'),
  },

  [ModelID.GEMINI_4_HYDROGEN]: {
    id: ModelID.GEMINI_4_HYDROGEN,
    name: 'Gemini 4 Hydrogen',
    shortName: 'Gemini 4 Hydrogen',
    provider: ModelProvider.GOOGLE,
    systemPromptReminders: GEMINI_SYSTEM_PROMPT_REMINDERS,
    apiProviders: [ApiProvider.GOOGLE],
    apiProviderConfig: {
      [ApiProvider.GOOGLE]: {
        pricing: {
          source: 'pending-official-pricing-docs',
          // $1.50/$7.50/$0.075 per million tokens, divided by $2.50 per FSC.
          rates: { input: '0.6', output: '3', cacheRead: '0.03' },
          regionalMultipliers: {
            [InferenceRegion.Eu]: undefined,
            [InferenceRegion.Us]: undefined,
            [InferenceRegion.In]: undefined,
          },
        },
      },
    },
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.GOOGLE] },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    featureFlag: FactoryFeatureFlags.Gemini4Hydrogen,
    pdf: true,
    // Provisional GA contract follows 3.8 Flash; verify before opening the gate.
    contextLimits: geminiLimits(1000000, 65536),
    thinking: geminiThinking(),
    apiRequest: geminiRequest({
      supportsMedium: true,
      supportsExtraHigh: true,
    }),
    disabledForPilots: false,
    cost: {
      // RSI-2614 partner quote: $1.50/M input, $7.50/M output; $2.50/M baseline.
      tokenMultiplier: 0.6,
      outputTokenMultiplier: 5.0,
      cacheReadTokenMultiplier: 0.05,
    },
    matchPatterns: [/gemini[^a-z0-9]*4[^a-z0-9]*hydrogen/i],
    // Announced launch date: 2026-11-12; date-only UTC convention, plus five days.
    newUntil: new Date('2026-11-17T00:00:00Z'),
  },

  [ModelID.GEMINI_3_8_FLASH]: {
    id: ModelID.GEMINI_3_8_FLASH,
    name: 'Gemini 3.8 Flash',
    shortName: 'Gemini 3.8 Flash',
    provider: ModelProvider.GOOGLE,
    systemPromptReminders: GEMINI_SYSTEM_PROMPT_REMINDERS,
    apiProviders: [ApiProvider.GOOGLE],
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.GOOGLE] },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    contextLimits: geminiLimits(1000000, 65536),
    thinking: geminiThinking(),
    apiRequest: geminiRequest({ supportsMedium: true }),
    disabledForPilots: false,
    cost: {
      // $1.50/M input at the $2.50/M Factory baseline.
      tokenMultiplier: 0.6,
      outputTokenMultiplier: 5.0,
      promotions: [GEMINI_FLASH_PROMOTION],
    },
    matchPatterns: [/gemini[^a-z0-9]*3[.-]?8[^a-z0-9]*flash/i],
    // Launched 2026-09-02.
    newUntil: new Date('2026-09-07T00:00:00Z'),
  },

  [ModelID.GEMINI_4_CARBON]: {
    id: ModelID.GEMINI_4_CARBON,
    name: 'Gemini 4 Carbon',
    shortName: 'Gemini 4 Carbon',
    provider: ModelProvider.GOOGLE,
    systemPromptReminders: GEMINI_SYSTEM_PROMPT_REMINDERS,
    apiProviders: [ApiProvider.GOOGLE],
    apiProviderConfig: {
      [ApiProvider.GOOGLE]: {
        pricing: {
          // Google email quote: $4 input / $20 output / $0.20 cached input per million.
          // TODO: Replace this placeholder with the official Carbon pricing URL when published.
          source: 'pending-official-pricing-docs',
          rates: { input: '1.6', output: '8', cacheRead: '0.08' },
        },
      },
    },
    regionOverrides: {
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    featureFlag: FactoryFeatureFlags.Gemini4Carbon,
    unreleased: true,
    images: true,
    pdf: true,
    // Thinking and output share the 1M window with input.
    contextLimits: combinedWindowLimits(1000000, 65536),
    thinking: geminiThinking(),
    apiRequest: geminiRequest({
      supportsMedium: true,
      omitSamplingParameters: true,
      maxOutputTokens: 65536,
      preserveNativeContent: true,
    }),
    disabledForPilots: false,
    cost: {
      // Legacy billing weights; provider list prices are recorded separately above.
      tokenMultiplier: 1.6,
      outputTokenMultiplier: 5,
      cacheReadTokenMultiplier: 0.05,
      promotions: [
        {
          discount: 0.5,
          startsAt: new Date('2026-11-10T16:00:00Z'),
          // Through November 30, 2026, Pacific time (Google Cloud billing).
          expiresAt: new Date('2026-12-01T08:00:00Z'),
          label: '50% off',
        },
      ],
    },
    // Launches 2026-11-10 at 08:00 Pacific; independent of gate activation.
    newUntil: new Date('2026-11-15T16:00:00Z'),
  },

  [ModelID.GEMINI_4_ARGON]: {
    id: ModelID.GEMINI_4_ARGON,
    name: 'Gemini 4 Argon',
    shortName: 'Gemini 4 Argon',
    provider: ModelProvider.GOOGLE,
    systemPromptReminders: GEMINI_SYSTEM_PROMPT_REMINDERS,
    apiProviders: [ApiProvider.GOOGLE],
    // Launches Global-only; EU stays off by omitting a Google EU override.
    regionOverrides: {
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    featureFlag: FactoryFeatureFlags.Gemini4Argon,
    unreleased: true,
    images: true,
    pdf: true,
    // Thinking and output share the 1M window with input.
    contextLimits: combinedWindowLimits(1000000, 65536),
    thinking: geminiThinking(),
    apiRequest: geminiRequest({
      supportsMedium: true,
      omitSamplingParameters: true,
      maxOutputTokens: 65536,
      preserveNativeContent: true,
    }),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 1.6,
      outputTokenMultiplier: 5,
      cacheReadTokenMultiplier: 0.05,
      promotions: [
        {
          discount: 0.5,
          startsAt: new Date('2026-10-13T16:00:00Z'),
          // Through November 30, 2026, Pacific time (Google Cloud billing).
          expiresAt: new Date('2026-12-01T08:00:00Z'),
          label: '50% off',
        },
      ],
    },
    newUntil: new Date('2026-10-18T16:00:00Z'),
  },

  [ModelID.GARNET_0715]: {
    id: ModelID.GARNET_0715,
    name: 'Garnet 07/15 (Preview)',
    shortName: 'Garnet 07/15',
    provider: ModelProvider.GOOGLE,
    systemPromptReminders: GEMINI_SYSTEM_PROMPT_REMINDERS,
    apiProviders: [ApiProvider.GOOGLE],
    reasoningEffort: {
      supported: [RE.Medium, RE.High],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    pdf: true,
    featureFlag: FactoryFeatureFlags.Garnet0715,
    unreleased: true,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    contextLimits: geminiLimits(1000000, 65536),
    thinking: geminiThinking(),
    apiRequest: geminiRequest(),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.6 },
    // Private preview: US geography is not established for this build.
    regionOverrides: {
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
  },

  // ============ XAI - GROK ============

  [ModelID.GROK_4_5]: {
    id: ModelID.GROK_4_5,
    name: 'Grok 4.5',
    shortName: 'Grok 4.5',
    provider: ModelProvider.XAI,
    apiProviders: [ApiProvider.XAI],
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    images: true,
    pdf: false,
    contextLimits: fixedLimits({
      maxInputTokens: 200000,
      maxOutputTokens: 63356,
    }),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.8,
      cacheReadTokenMultiplier: 0.15,
      outputTokenMultiplier: 3.0,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    // xAI's US-region endpoint does not serve Grok 4.5.
    regionOverrides: {
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
    // Launched 2026-07-08.
    newUntil: new Date('2026-07-13T00:00:00Z'),
  },

  [ModelID.GROK_4_6]: {
    id: ModelID.GROK_4_6,
    name: 'Grok 4.6',
    shortName: 'Grok 4.6',
    provider: ModelProvider.XAI,
    apiProviders: [ApiProvider.XAI],
    routingConfig: ROUTING_CONFIG_KEYS.GROK_4_6,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    images: true,
    pdf: false,
    contextLimits: fixedLimits({
      maxInputTokens: 200000,
      maxOutputTokens: 63356,
    }),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.8,
      cacheReadTokenMultiplier: 0.25,
      outputTokenMultiplier: 3.0,
      promotions: [OPENAI_GROK_PROMOTION],
    },
    newUntil: new Date('2026-08-17T00:00:00Z'),
  },

  [ModelID.GROK_4_7]: {
    id: ModelID.GROK_4_7,
    name: 'Grok 4.7',
    shortName: 'Grok 4.7',
    provider: ModelProvider.XAI,
    apiProviders: [ApiProvider.XAI],
    routingConfig: ROUTING_CONFIG_KEYS.GROK_4_7,
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.High,
    },
    tier: LLMModelTier.Premium,
    images: true,
    pdf: false,
    contextLimits: combinedWindowLimits(500000, 63356),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.8,
      cacheReadTokenMultiplier: 0.25,
      outputTokenMultiplier: 3.0,
    },
    // Launched 2026-09-21.
    newUntil: new Date('2026-09-26T00:00:00Z'),
  },

  // ============ FACTORY - GLM ============

  [ModelID.GLM_4_6]: {
    id: ModelID.GLM_4_6,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GLM-4.6',
    shortName: 'GLM-4.6',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.BASETEN],
    apiProviderConfig: {
      [ApiProvider.BASETEN]: { modelId: 'zai-org/GLM-4.6' },
    },
    reasoningEffort: { supported: [RE.None], default: RE.None },
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: false,
    pdf: false,
    contextLimits: fixedLimits({
      maxInputTokens: 200000,
      maxOutputTokens: 128000,
    }),
    availableInCLI: false,
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.25 },
    usesUSBasedInference: true,
  },

  [ModelID.GLM_4_7]: {
    id: ModelID.GLM_4_7,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GLM-4.7',
    shortName: 'GLM-4.7',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.FIREWORKS],
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        modelId: 'accounts/fireworks/models/glm-4p7',
      },
      [ApiProvider.BASETEN]: { modelId: 'zai-org/GLM-4.7' },
    },
    reasoningEffort: { supported: [RE.None], default: RE.None },
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: false,
    pdf: false,
    deprecation: {
      date: '2026-05-14',
      hard: {
        fallbackModelId: ModelID.GLM_5_2,
      },
    },
    contextLimits: fixedLimits({
      maxInputTokens: 198000,
      maxOutputTokens: 25344,
    }),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.25 },
    usesUSBasedInference: true,
  },

  [ModelID.KIMI_K2_5]: {
    id: ModelID.KIMI_K2_5,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Kimi K2.5',
    shortName: 'Kimi K2.5',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.FIREWORKS, ApiProvider.BASETEN],
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...KIMI_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/kimi-k2p5',
      },
      [ApiProvider.BASETEN]: {
        ...BASETEN_OPT_IN_THINKING,
        modelId: 'moonshotai/Kimi-K2.5',
      },
    },
    // Kimi exposes thinking as a binary toggle (see Kimi K2.6 model card,
    // section "Model Usage"). We use `High` for the "on" slot so it maps
    // cleanly to Fireworks' `reasoning_effort: 'high'`.
    reasoningEffort: { supported: [RE.Off, RE.High], default: RE.High },
    // Accept replayed `reasoning_content` across turns and ask Fireworks to
    // preserve reasoning history — required for agentic eval performance
    // parity with Moonshot's native preserve_thinking mode.
    chatCompletionRequest: kimiReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: true,
    pdf: false,
    deprecation: {
      date: '2026-06-26',
      hard: {},
    },
    contextLimits: fixedLimits({
      maxInputTokens: 256000,
      maxOutputTokens: 32768,
    }),
    disabledForPilots: false,
    // Fireworks serverless: $0.60 input per 1M tokens.
    cost: {
      tokenMultiplier: 0.25,
      outputTokenMultiplier: 5.0,
    },
    usesUSBasedInference: true,
    matchPatterns: [/(?:^|[^a-z0-9])kimi[^a-z0-9]*k2(?:[._-]|p)5(?!\d)/i],
  },
  [ModelID.KIMI_K2_6]: {
    id: ModelID.KIMI_K2_6,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Kimi K2.6',
    shortName: 'Kimi K2.6',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.FIREWORKS, ApiProvider.BASETEN],
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...KIMI_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/kimi-k2p6',
      },
      [ApiProvider.BASETEN]: {
        ...BASETEN_OPT_IN_THINKING,
        modelId: 'moonshotai/Kimi-K2.6',
      },
    },
    reasoningEffort: { supported: [RE.Off, RE.High], default: RE.High },
    chatCompletionRequest: kimiReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    deprecation: {
      date: '2026-09-25',
      hard: {},
    },
    availableInCLI: false,
    images: true,
    pdf: false,
    // Kimi K2.6 context length = 262,144 tokens (see model card:
    // https://huggingface.co/moonshotai/Kimi-K2.6).
    contextLimits: combinedWindowLimits(262144, 65536),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.4,
      outputTokenMultiplier: 4.0,
    },
    usesUSBasedInference: true,
    matchPatterns: [/(?:^|[^a-z0-9])kimi[^a-z0-9]*k2(?:[._-]|p)6(?!\d)/i],
  },
  [ModelID.KIMI_K2_7_CODE]: {
    id: ModelID.KIMI_K2_7_CODE,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Kimi K2.7 Code',
    shortName: 'Kimi K2.7 Code',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.FIREWORKS, ApiProvider.BASETEN],
    routingConfig: ROUTING_CONFIG_KEYS.KIMI_K2_7_CODE,
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...KIMI_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/kimi-k2p7-code',
      },
      [ApiProvider.BASETEN]: {
        ...BASETEN_OPT_IN_THINKING,
        modelId: 'moonshotai/Kimi-K2.7-Code',
      },
    },
    reasoningEffort: { supported: [RE.Off, RE.High], default: RE.High },
    chatCompletionRequest: kimiReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    deprecation: {
      date: '2026-09-25',
      hard: {},
    },
    availableInCLI: false,
    images: true,
    pdf: false,
    contextLimits: combinedWindowLimits(262144, 65536),
    disabledForPilots: false,
    // List price: $0.95/M input (cache miss), $4.00/M output. Multipliers vs
    // the $2.50/M base: 0.95/2.50 = 0.38; output 4.00/0.95 ≈ 4.21.
    cost: {
      tokenMultiplier: 0.38,
      outputTokenMultiplier: 4.21,
    },
    usesUSBasedInference: true,
    matchPatterns: [
      /(?:^|[^a-z0-9])kimi[^a-z0-9]*k2(?:[._-]|p)7[^a-z0-9]*code/i,
    ],
  },
  [ModelID.KIMI_K3_1_PRO]: {
    id: ModelID.KIMI_K3_1_PRO,
    name: 'Kimi K3.1 Pro',
    shortName: 'Kimi K3.1 Pro',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [
      ApiProvider.FIREWORKS,
      ApiProvider.BASETEN,
      ApiProvider.DATABRICKS,
    ],
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...KIMI_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/kimi-k3p1-pro',
      },
      [ApiProvider.BASETEN]: {
        ...KIMI_BASETEN_REASONING_PARAMS,
        modelId: 'moonshotai/Kimi-K3.1-Pro',
      },
      [ApiProvider.DATABRICKS]: {
        ...KIMI_REASONING_PARAMS,
        modelId: 'system.ai.kimi-k3-1-pro',
      },
    },
    featureFlag: FactoryFeatureFlags.KimiK31Pro,
    reasoningEffort: {
      supported: [RE.Low, RE.High, RE.Max],
      default: RE.Max,
    },
    chatCompletionRequest: kimiReasoningReplayConfig({
      toolMessageIncludesName: true,
    }),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: true,
    pdf: false,
    systemPromptReminders: [ModelSystemPromptReminder.BoundedValidation],
    // Baseten's served context is 1000k, below the native 1,048,576.
    // Fireworks' Pro example reserves 131,072 output tokens. Keep that
    // reserve inside the shared window rather than advertising it as input.
    contextLimits: combinedWindowLimits(1_000_000, 131_072),
    disabledForPilots: false,
    // Fireworks and Baseten standard USD/M prices, verified 2026-11-04:
    // $2 input, $0.20 cached input, $10 output. Against the $2.50 base:
    // 2/2.5 = 0.8, 10/2 = 5, and 0.20/2 = 0.1.
    cost: {
      tokenMultiplier: 0.8,
      outputTokenMultiplier: 5.0,
    },
    // Global Fireworks/Databricks routes do not guarantee US-only inference.
    // US-region admission remains governed by provider-regions.
    usesUSBasedInference: false,
    // Deployments also name this checkpoint without "Pro": Baseten's Pro route
    // reports `moonshotai/Kimi-K3.1` as its response model. Custom endpoints
    // also serve it as `kimi-k31`, `kimi-k3_1` or a bare `k3.1-pro`; the
    // bare form needs `pro` so an unrelated `k3.1` stays unmatched.
    matchPatterns: [
      /kimi[^a-z0-9]*k3(?:[._-]?1|p1)(?!\d)/i,
      /(?:^|[^a-z0-9])k3(?:[._-]?1|p1)[^a-z0-9]*pro(?![a-z0-9])/i,
    ],
    // Native API launch: 2026-10-24, not the later hosted rollout.
    newUntil: new Date('2026-10-29T00:00:00Z'),
  },
  [ModelID.KIMI_K3]: {
    id: ModelID.KIMI_K3,
    name: 'Kimi K3',
    shortName: 'Kimi K3',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [
      ApiProvider.FIREWORKS,
      ApiProvider.BASETEN,
      ApiProvider.DATABRICKS,
      // Together cannot sign a BAA yet, so keep it out of live routing.
      // ApiProvider.TOGETHER,
    ],
    routingConfig: ROUTING_CONFIG_KEYS.KIMI_K3,
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...KIMI_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/kimi-k3',
        pricing: {
          source: FIREWORKS_PRICING_SOURCE,
          rates: { input: '1.2', output: '6', cacheRead: '0.12' },
          regionalMultipliers: { [InferenceRegion.Us]: '1.5' },
        },
      },
      [ApiProvider.BASETEN]: {
        ...KIMI_BASETEN_REASONING_PARAMS,
        modelId: 'moonshotai/Kimi-K3',
        pricing: {
          source: BASETEN_PRICING_SOURCE,
          rates: { input: '1.2', output: '6', cacheRead: '0.12' },
        },
      },
      [ApiProvider.TOGETHER]: {
        ...KIMI_TOGETHER_REASONING_PARAMS,
        modelId: 'moonshotai/Kimi-K3',
      },
      [ApiProvider.DATABRICKS]: {
        ...DATABRICKS_KIMI_REASONING_PARAMS,
        modelId: 'databricks-kimi-k3',
      },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.High, RE.Max],
      default: RE.High,
    },
    chatCompletionRequest: kimiReasoningReplayConfig({
      toolMessageIncludesName: true,
    }),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: true,
    pdf: false,
    contextLimits: combinedWindowLimits(262144, 65536),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 1.2,
      outputTokenMultiplier: 5.0,
    },
    usesUSBasedInference: true,
    // Launched 2026-07-27.
    newUntil: new Date('2026-08-01T00:00:00Z'),
  },
  [ModelID.QWEN_3_8_MAX]: {
    id: ModelID.QWEN_3_8_MAX,
    name: 'Qwen3.8 Max',
    shortName: 'Qwen3.8 Max',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.FIREWORKS],
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...QWEN_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/qwen3p8-max',
        pricing: {
          source: FIREWORKS_PRICING_SOURCE,
          rates: { input: '0.8', output: '2.4', cacheRead: '0.1' },
        },
      },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.ExtraHigh],
      default: RE.ExtraHigh,
    },
    chatCompletionRequest: {
      ...qwenReasoningReplayConfig(),
      systemMessageOnlyAtBeginning: true,
    },
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: false,
    pdf: false,
    // Fireworks serves the open checkpoint with a 262,144-token combined
    // context window and up to 131,072 output tokens.
    contextLimits: combinedWindowLimits(262_144, 131_072),
    disabledForPilots: false,
    // Fireworks serverless standard pricing, retrieved 2026-09-03:
    // $2.00/M input and $6.00/M output. Multipliers against the $2.50/M base
    // are 0.8 input and 3 output. Cached input uses the global 0.1 policy.
    cost: {
      tokenMultiplier: 0.8,
      outputTokenMultiplier: 3.0,
    },
    usesUSBasedInference: true,
    matchPatterns: [/qwen[^a-z0-9]*3[.-]?8[^a-z0-9]*max/i, /qwen3p8-max/i],
    // Launched in Droid Core 2026-09-03.
    newUntil: new Date('2026-09-08T00:00:00Z'),
  },

  [ModelID.DEEPSEEK_V4_FLASH_0731]: {
    id: ModelID.DEEPSEEK_V4_FLASH_0731,
    name: 'DeepSeek V4 Flash 0731',
    shortName: 'DeepSeek V4 Flash 0731',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.FIREWORKS, ApiProvider.BASETEN],
    routingConfig: ROUTING_CONFIG_KEYS.DEEPSEEK_V4_FLASH_0731,
    apiProviderConfig: {
      // Keep the legacy Factory model ID routable for shipped clients while
      // the hard-deprecation gate is off, but dispatch it to V4.1 Flash.
      [ApiProvider.FIREWORKS]: {
        ...DEEPSEEK_REASONING_PARAMS,
        pricing: FIREWORKS_DEEPSEEK_FLASH_PRICING,
        modelId: 'accounts/fireworks/models/deepseek-v4p1-flash',
      },
      [ApiProvider.BASETEN]: {
        ...DEEPSEEK_REASONING_PARAMS,
        pricing: BASETEN_DEEPSEEK_FLASH_PRICING,
        modelId: 'deepseek-ai/DeepSeek-V4.1-Flash',
      },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.High, RE.Max],
      default: RE.High,
    },
    chatCompletionRequest: deepSeekReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    deprecation: {
      date: '2026-09-25',
      hard: {
        featureFlag: FactoryFeatureFlags.DeprecateDeepSeekV4Flash0731,
        fallbackModelId: ModelID.DEEPSEEK_V4_1_FLASH,
      },
    },
    images: false,
    pdf: false,
    contextLimits: combinedWindowLimits(1_040_000, 131072),
    disabledForPilots: false,
    // Fireworks quoted pricing, received 2026-08-27: $0.44 input, $0.014 cached
    // input, and $1.32 output per 1M tokens. The cache ratio is rounded up from
    // 7/220 to 0.032.
    cost: {
      tokenMultiplier: 0.176,
      cacheReadTokenMultiplier: 0.032,
      outputTokenMultiplier: 3.0,
    },
    usesUSBasedInference: true,
    matchPatterns: [/deepseek[^a-z0-9]*v?4[^a-z0-9]*flash(?:[^a-z0-9]*0731)?/i],
    // Launched 2026-07-31.
    newUntil: new Date('2026-08-05T00:00:00Z'),
  },

  [ModelID.DEEPSEEK_V4_1_FLASH_1017]: {
    id: ModelID.DEEPSEEK_V4_1_FLASH_1017,
    name: 'DeepSeek V4.1 Flash 1017',
    shortName: 'DeepSeek V4.1 Flash 1017',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    featureFlag: FactoryFeatureFlags.DeepSeekV41Flash1017,
    apiProviders: [
      ApiProvider.FIREWORKS,
      ApiProvider.BASETEN,
      ApiProvider.DATABRICKS,
    ],
    routingConfig: ROUTING_CONFIG_KEYS.DEEPSEEK_V4_1_FLASH_1017,
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...DEEPSEEK_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/deepseek-v4p1-flash-1017',
        pricing: FIREWORKS_DEEPSEEK_FLASH_PRICING,
      },
      [ApiProvider.BASETEN]: {
        ...DEEPSEEK_REASONING_PARAMS,
        modelId: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
        pricing: BASETEN_DEEPSEEK_FLASH_PRICING,
        chatCompletions: {
          ...DEEPSEEK_REASONING_PARAMS.chatCompletions,
          thinkingMode: 'reasoning-effort',
        },
      },
      [ApiProvider.DATABRICKS]: {
        ...DATABRICKS_DEEPSEEK_REASONING_PARAMS,
        modelId: 'system.ai.deepseek-v4-1-flash-1017',
      },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.High, RE.Max],
      default: RE.High,
    },
    chatCompletionRequest: deepSeekReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: true,
    pdf: false,
    contextLimits: combinedWindowLimits(1_040_000, 131072),
    disabledForPilots: false,
    // The rates match Flash's Baseten and Fireworks routes, verified
    // 2026-10-18: $0.30 input, at most $0.007 cache, $1.20 output per 1M.
    // https://www.baseten.co/library/deepseek-v41-flash-1017/
    // https://fireworks.ai/models/deepseek-ai/deepseek-v4p1-flash-1017
    cost: {
      tokenMultiplier: 0.12,
      cacheReadTokenMultiplier: 0.024,
      outputTokenMultiplier: 4.0,
    },
    usesUSBasedInference: true,
    matchPatterns: [
      /deepseek[^a-z0-9]*v?4(?:[^a-z0-9]*1|p1)[^a-z0-9]*flash[^a-z0-9]*1017/i,
    ],
    // Launched 2026-10-17.
    newUntil: new Date('2026-10-22T00:00:00Z'),
  },
  [ModelID.DEEPSEEK_V4_1_FLASH]: {
    id: ModelID.DEEPSEEK_V4_1_FLASH,
    name: 'DeepSeek V4.1 Flash',
    shortName: 'DeepSeek V4.1 Flash',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.FIREWORKS, ApiProvider.BASETEN],
    routingConfig: ROUTING_CONFIG_KEYS.DEEPSEEK_V4_1_FLASH,
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...DEEPSEEK_REASONING_PARAMS,
        pricing: FIREWORKS_DEEPSEEK_FLASH_PRICING,
        modelId: 'accounts/fireworks/models/deepseek-v4p1-flash',
      },
      [ApiProvider.BASETEN]: {
        ...DEEPSEEK_REASONING_PARAMS,
        pricing: BASETEN_DEEPSEEK_FLASH_PRICING,
        modelId: 'deepseek-ai/DeepSeek-V4.1-Flash',
      },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.High, RE.Max],
      default: RE.High,
    },
    chatCompletionRequest: deepSeekReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: true,
    pdf: false,
    contextLimits: combinedWindowLimits(1_040_000, 131072),
    disabledForPilots: false,
    // Baseten Model API pricing, retrieved 2026-09-25: $0.30 input,
    // $0.007 cached input, and $1.20 output per 1M tokens. Fireworks lists
    // $0.22 input, $0.007 cached input, and $0.66 output per 1M tokens, so
    // billing uses Baseten's higher input and output rates. Multipliers use
    // Factory's $2.50/M input base; the 7/300 cache ratio rounds up to 0.024.
    // https://www.baseten.co/library/deepseek-v41-flash/
    // https://fireworks.ai/models/deepseek-ai/deepseek-v4p1-flash
    cost: {
      tokenMultiplier: 0.12,
      cacheReadTokenMultiplier: 0.024,
      outputTokenMultiplier: 4.0,
    },
    usesUSBasedInference: true,
    matchPatterns: [/deepseek[^a-z0-9]*v?4(?:[^a-z0-9]*1|p1)[^a-z0-9]*flash/i],
    // Launched 2026-09-11.
    newUntil: new Date('2026-09-21T00:00:00Z'),
  },

  [ModelID.DEEPSEEK_V4_PRO]: {
    id: ModelID.DEEPSEEK_V4_PRO,
    name: 'DeepSeek V4 Pro',
    shortName: 'DeepSeek V4 Pro',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.FIREWORKS, ApiProvider.BASETEN],
    routingConfig: ROUTING_CONFIG_KEYS.DEEPSEEK_V4_PRO,
    apiProviderConfig: {
      // Keep the legacy Factory model ID routable for shipped clients while
      // the hard-deprecation gate is off, but dispatch it to V4.1 Flash.
      [ApiProvider.FIREWORKS]: {
        ...DEEPSEEK_REASONING_PARAMS,
        pricing: FIREWORKS_DEEPSEEK_FLASH_PRICING,
        modelId: 'accounts/fireworks/models/deepseek-v4p1-flash',
      },
      [ApiProvider.BASETEN]: {
        ...DEEPSEEK_REASONING_PARAMS,
        pricing: BASETEN_DEEPSEEK_FLASH_PRICING,
        modelId: 'deepseek-ai/DeepSeek-V4.1-Flash',
      },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.Low, RE.High, RE.Max],
      default: RE.High,
    },
    chatCompletionRequest: deepSeekReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    deprecation: {
      date: '2026-09-25',
      hard: {
        featureFlag: FactoryFeatureFlags.DeprecateDeepSeekV4Pro,
        fallbackModelId: ModelID.DEEPSEEK_V4_1_FLASH,
      },
    },
    images: false,
    pdf: false,
    contextLimits: combinedWindowLimits(1_040_000, 131072),
    disabledForPilots: false,
    // Fireworks serverless pricing, retrieved 2026-08-27: $1.32 input,
    // $0.044 cached input, and $3.96 output per 1M tokens. The cache ratio is
    // rounded up from 1/30 to 0.034. Historical billing retains this rate;
    // the replacement model has its own pricing.
    // https://fireworks.ai/models/deepseek-ai/deepseek-v4-pro-0813
    cost: {
      tokenMultiplier: 0.528,
      cacheReadTokenMultiplier: 0.034,
      outputTokenMultiplier: 3.0,
    },
    usesUSBasedInference: true,
    matchPatterns: [/deepseek[^a-z0-9]*v?4[^a-z0-9]*pro/i],
    // Upgraded to the 0813 checkpoint on 2026-08-25.
    newUntil: new Date('2026-09-08T00:00:00Z'),
    newBadgeLabel: 'VER 0813',
  },

  [ModelID.MINIMAX_M2_5]: {
    id: ModelID.MINIMAX_M2_5,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'MiniMax M2.5',
    shortName: 'MiniMax M2.5',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.ANTHROPIC,
    apiProviders: [ApiProvider.FIREWORKS],
    apiProviderConfig: {
      // Fireworks removed the older MiniMax routes, so clients that still
      // ship M2.5 or M2.7 are served M3 instead of a 404.
      // Same provider, same multipliers, so the swap is price-neutral.
      [ApiProvider.FIREWORKS]: {
        pricing: FIREWORKS_MINIMAX_M3_PRICING,
        modelId: 'accounts/fireworks/models/minimax-m3',
      },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High],
      default: RE.High,
    },
    thinking: minimaxEffortThinking,
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: false,
    pdf: false,
    // Fireworks removed the minimax-m2p5 serverless route with no announcement,
    // so requests 404 at the provider and there is no sunset date to stage a
    // rollout against. Dropping it from CLI_MODEL_ORDER is what retires it:
    // SessionService migrates persisted sessions off registry-only models, and
    // request routing refuses to send an id that is no longer selectable. The
    // entry itself stays because MODEL_REGISTRY is total over ModelID and the id
    // still appears in stored sessions and the recorded llm-streaming fixtures.
    deprecation: { date: '2026-08-08' },
    availableInCLI: false,
    contextLimits: fixedLimits({
      maxInputTokens: 204800,
      maxOutputTokens: 64000,
    }),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.12, outputTokenMultiplier: 4.0 },
    usesUSBasedInference: true,
  },
  [ModelID.MINIMAX_M2_7]: {
    id: ModelID.MINIMAX_M2_7,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'MiniMax M2.7',
    shortName: 'MiniMax M2.7',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.ANTHROPIC,
    apiProviders: [ApiProvider.FIREWORKS],
    apiProviderConfig: {
      // Fireworks removed the older MiniMax routes, so clients that still
      // ship M2.5 or M2.7 are served M3 instead of a 404.
      // Same provider, same multipliers, so the swap is price-neutral.
      [ApiProvider.FIREWORKS]: {
        pricing: FIREWORKS_MINIMAX_M3_PRICING,
        modelId: 'accounts/fireworks/models/minimax-m3',
      },
    },
    // TODO: public docs only mention generic thinking support without reasoning effort, with another contradictory note saying thinking is ignored.
    reasoningEffort: { supported: [RE.High], default: RE.High },
    thinking: minimaxEffortThinking,
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: false,
    pdf: false,
    deprecation: { date: '2026-08-27' },
    contextLimits: fixedLimits({
      maxInputTokens: 196600,
      maxOutputTokens: 64000,
    }),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.12,
      outputTokenMultiplier: 4.0,
    },
    usesUSBasedInference: true,
  },
  [ModelID.MINIMAX_M3_1_FLASH]: {
    id: ModelID.MINIMAX_M3_1_FLASH,
    newUntil: new Date('2026-10-28T00:00:00Z'),
    name: 'MiniMax M3.1 Flash',
    shortName: 'MiniMax M3.1 Flash',
    matchPatterns: [/minimax-m3p1-flash/i],
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.FIREWORKS, ApiProvider.TOGETHER],
    // Keep Together's public BYOK pairing without admitting hosted traffic
    // before provider approval and BAA readiness are verified.
    regionOverrides: {
      [InferenceRegion.Global]: { apiProviders: [ApiProvider.FIREWORKS] },
    },
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...MINIMAX_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/minimax-m3p1-flash',
      },
      [ApiProvider.TOGETHER]: {
        ...MINIMAX_REASONING_PARAMS,
        modelId: 'MiniMaxAI/MiniMax-M3.1-Flash',
      },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Max,
    },
    thinking: (effort) =>
      isAnthropicReasoningEffort(effort)
        ? { output_config: { effort }, betaFlags: [] }
        : undefined,
    chatCompletionRequest: minimaxReasoningReplayConfig(),
    systemPromptAdditions: { batchTodoWrite: true },
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    featureFlag: FactoryFeatureFlags.MinimaxM31Flash,
    images: true,
    pdf: false,
    // Recording caps belong to fixture overrides, not the runtime output limit.
    // Verify Fireworks limits before enabling the launch gate (RSI-2434).
    contextLimits: combinedWindowLimits(1_000_000, 131072),
    disabledForPilots: false,
    // Lab USD/MTok, checked 2026-10-19:
    // https://platform.minimax.io/docs/pricing/overview
    // Draft only: reconcile Fireworks effective rates before launch (RSI-2434).
    cost: {
      tokenMultiplier: 0.15 / 2.5,
      outputTokenMultiplier: 0.6 / 0.15,
    },
    usesUSBasedInference: true,
  },
  [ModelID.MINIMAX_M3]: {
    id: ModelID.MINIMAX_M3,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'MiniMax M3',
    shortName: 'MiniMax M3',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [
      ApiProvider.FIREWORKS,
      // Together cannot sign a BAA yet, so keep it out of live routing.
      // ApiProvider.TOGETHER,
    ],
    routingConfig: ROUTING_CONFIG_KEYS.MINIMAX_M3,
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...MINIMAX_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/minimax-m3',
        pricing: FIREWORKS_MINIMAX_M3_PRICING,
      },
      [ApiProvider.TOGETHER]: {
        ...MINIMAX_TOGETHER_REASONING_PARAMS,
        modelId: 'MiniMaxAI/MiniMax-M3',
      },
    },
    reasoningEffort: { supported: [RE.High], default: RE.High },
    chatCompletionRequest: minimaxReasoningReplayConfig(),
    systemPromptAdditions: { batchTodoWrite: true },
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: true,
    pdf: false,
    // Early-access endpoint supports 512k context (1M not yet available).
    contextLimits: combinedWindowLimits(512000, 64000),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.12,
      outputTokenMultiplier: 4.0,
    },
    usesUSBasedInference: true,
  },
  [ModelID.MISTRAL_LARGE_4]: {
    id: ModelID.MISTRAL_LARGE_4,
    name: 'Mistral Large 4',
    shortName: 'Mistral Large 4',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.MISTRAL],
    apiProviderConfig: {
      [ApiProvider.MISTRAL]: {
        ...MISTRAL_REASONING_PARAMS,
        modelId: 'mistral-large-4',
        pricing: {
          source: MISTRAL_PRICING_SOURCE,
          rates: { input: '0.28', output: '0.84', cacheRead: '0.028' },
        },
      },
    },
    reasoningEffort: { supported: [RE.Off, RE.High], default: RE.High },
    chatCompletionRequest: mistralReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    featureFlag: FactoryFeatureFlags.MistralLarge4,
    images: true,
    pdf: false,
    // Native prompt admission caps input at 524,288 tokens; output cap is a conservative estimate.
    contextLimits: fixedLimits({
      maxInputTokens: 524_288,
      maxOutputTokens: 64_000,
    }),
    disabledForPilots: false,
    // Standard list-price ceiling; cache/output ratios round upward.
    cost: {
      tokenMultiplier: 0.544,
      cacheReadTokenMultiplier: 0.103,
      outputTokenMultiplier: 3.08,
      promotions: [
        {
          discount: 0.5,
          startsAt: new Date('2026-10-06T00:00:00Z'),
          expiresAt: new Date('2026-10-20T00:00:00Z'),
          label: '50% off, launch discount',
        },
      ],
    },
    usesUSBasedInference: false,
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [ApiProvider.MISTRAL] },
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
    matchPatterns: [/mistral[^a-z0-9]*large[^a-z0-9]*4(?![.\d])/i],
    // Public launch: 2026-10-06.
    newUntil: new Date('2026-10-11T00:00:00Z'),
  },
  [ModelID.MISTRAL_MEDIUM_3_5]: {
    id: ModelID.MISTRAL_MEDIUM_3_5,
    name: 'Mistral Medium 3.5',
    shortName: 'Mistral Medium 3.5',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.MISTRAL],
    apiProviderConfig: {
      [ApiProvider.MISTRAL]: {
        ...MISTRAL_REASONING_PARAMS,
        modelId: 'mistral-medium-3-5',
      },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.High],
      default: RE.High,
    },
    chatCompletionRequest: mistralReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: true,
    pdf: false,
    contextLimits: combinedWindowLimits(256_000, 64_000),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.6,
      outputTokenMultiplier: 5.0,
    },
    usesUSBasedInference: true,
    matchPatterns: [/mistral[^a-z0-9]*medium[^a-z0-9]*3[.-]?5/i],
    regionOverrides: {
      [InferenceRegion.Eu]: {
        apiProviders: [ApiProvider.MISTRAL],
      },
    },
    // Launched 2026-09-17.
    newUntil: new Date('2026-09-22T00:00:00Z'),
  },
  [ModelID.GLM_5]: {
    id: ModelID.GLM_5,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GLM-5',
    shortName: 'GLM-5',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.FIREWORKS],
    reasoningEffort: { supported: [RE.None], default: RE.None },
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: false,
    pdf: false,
    deprecation: {
      date: '2026-04-24',
      hard: {
        fallbackModelId: ModelID.GLM_5_2,
      },
    },
    contextLimits: fixedLimits({
      maxInputTokens: 190000,
      maxOutputTokens: 32000,
    }),
    disabledForPilots: false,
    cost: { tokenMultiplier: 0.4, outputTokenMultiplier: 3.2 },
    usesUSBasedInference: true,
  },
  [ModelID.GLM_5_1]: {
    id: ModelID.GLM_5_1,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GLM-5.1',
    shortName: 'GLM-5.1',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.FIREWORKS, ApiProvider.BASETEN],
    routingConfig: ROUTING_CONFIG_KEYS.GLM_5_1,
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...GLM_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/glm-5p1',
      },
      [ApiProvider.BASETEN]: {
        ...BASETEN_OPT_IN_THINKING,
        modelId: 'zai-org/GLM-5.1',
      },
    },
    reasoningEffort: { supported: [RE.Off, RE.High], default: RE.High },
    chatCompletionRequest: glmReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: false,
    pdf: false,
    deprecation: {
      date: '2026-07-27',
      hard: {
        fallbackModelId: ModelID.GLM_5_2,
      },
    },
    contextLimits: combinedWindowLimits(200000, 65536),
    disabledForPilots: false,
    // Fireworks serverless: $1.40 input per 1M tokens.
    cost: {
      tokenMultiplier: 0.55,
      outputTokenMultiplier: 3.2,
    },
    usesUSBasedInference: true,
    // Fireworks spells 5.1 as 5p1.
    matchPatterns: [/glm[^a-z0-9]*5p1(?!\d)/i],
  },
  [ModelID.GLM_5_2]: {
    id: ModelID.GLM_5_2,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'GLM-5.2',
    shortName: 'GLM-5.2',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [
      ApiProvider.BASETEN,
      // Together cannot sign a BAA yet, so keep it out of live routing.
      // ApiProvider.TOGETHER,
    ],
    routingConfig: ROUTING_CONFIG_KEYS.GLM_5_2,
    apiProviderConfig: {
      [ApiProvider.BASETEN]: {
        ...GLM_BASETEN_REASONING_PARAMS,
        modelId: 'zai-org/GLM-5.2',
        pricing: {
          source: BASETEN_PRICING_SOURCE,
          rates: { input: '0.56', output: '1.76', cacheRead: '0.056' },
        },
      },
      [ApiProvider.TOGETHER]: {
        ...GLM_TOGETHER_REASONING_PARAMS,
        modelId: 'zai-org/GLM-5.2',
      },
    },
    reasoningEffort: {
      supported: [RE.Off, RE.High, RE.Max],
      default: RE.High,
    },
    chatCompletionRequest: glmReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: false,
    pdf: false,
    contextLimits: combinedWindowLimits(1_040_000, 131_072),
    disabledForPilots: false,
    // Fireworks serverless: $1.40/M input and $4.40/M output. Multipliers
    // against the $2.50/M base are 0.56 and ≈3.1429; round output up to 3.15
    // so the composed multiplier does not underbill the provider rate.
    // Cached input uses the global cache-read multiplier policy.
    cost: {
      tokenMultiplier: 0.56,
      outputTokenMultiplier: 3.15,
    },
    usesUSBasedInference: true,
    regionOverrides: {
      [InferenceRegion.Global]: {
        apiProviders: [ApiProvider.BASETEN],
      },
      [InferenceRegion.Eu]: { apiProviders: [] },
    },
    // Fireworks spells 5.2 as 5p2.
    matchPatterns: [/glm[^a-z0-9]*5p2(?!\d)(?![^a-z0-9]*fast)/i],
  },
  [ModelID.GLM_5_2_FAST]: {
    id: ModelID.GLM_5_2_FAST,
    name: 'GLM-5.2 Fast',
    shortName: 'GLM-5.2 Fast',
    baseVariant: ModelID.GLM_5_2,
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.BASETEN],
    apiProviderConfig: {
      [ApiProvider.BASETEN]: {
        ...GLM_BASETEN_REASONING_PARAMS,
        modelId: 'zai-org/GLM-5.2-Fast',
        pricing: {
          source: BASETEN_PRICING_SOURCE,
          rates: { input: '0.84', output: '2.64', cacheRead: '0.084' },
        },
      },
    },
    routingConfig: ROUTING_CONFIG_KEYS.GLM_5_2_FAST,
    reasoningEffort: {
      supported: [RE.Off, RE.High, RE.Max],
      default: RE.High,
    },
    chatCompletionRequest: glmReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    featureFlag: FactoryFeatureFlags.Glm52Fast,
    images: false,
    pdf: false,
    // Baseten's fast deployment enforces a 512Ki total window (unlike the base
    // variant, which Baseten serves at the full ~1M window), so cap the fast
    // limits to the smaller served window.
    contextLimits: combinedWindowLimits(524_288, 131_072),
    disabledForPilots: false,
    // Fireworks glm-5p2-fast router: $2.14 input / $8.80 output per 1M tokens.
    // Cached input uses the global cache-read multiplier policy.
    cost: {
      tokenMultiplier: 0.84,
      outputTokenMultiplier: 3.2,
    },
    usesUSBasedInference: true,
    // Launched 2026-07-02.
    newUntil: new Date('2026-07-07T00:00:00Z'),
    matchPatterns: [/glm[^a-z0-9]*5[.-]?2[^a-z0-9]*fast/i, /glm-5p2-fast/i],
  },
  [ModelID.GLM_5_3]: {
    id: ModelID.GLM_5_3,
    name: 'GLM-5.3',
    shortName: 'GLM-5.3',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [
      ApiProvider.FIREWORKS,
      ApiProvider.BASETEN,
      ApiProvider.MISTRAL,
      ApiProvider.DATABRICKS,
    ],
    routingConfig: ROUTING_CONFIG_KEYS.GLM_5_3,
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...GLM_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/glm-5p3',
        pricing: {
          source: FIREWORKS_PRICING_SOURCE,
          rates: { input: '0.56', output: '1.76', cacheRead: '0.104' },
          regionalMultipliers: { [InferenceRegion.Us]: '1.5' },
        },
      },
      [ApiProvider.BASETEN]: {
        ...GLM_BASETEN_REASONING_PARAMS,
        modelId: 'zai-org/GLM-5.3',
        pricing: {
          source: BASETEN_PRICING_SOURCE,
          rates: { input: '0.56', output: '1.76', cacheRead: '0.056' },
        },
      },
      [ApiProvider.MISTRAL]: {
        ...GLM_REASONING_PARAMS,
        modelId: 'zai-glm-5-3',
        pricing: {
          source: MISTRAL_PRICING_SOURCE,
          rates: { input: '0.56', output: '1.76', cacheRead: '0.056' },
        },
      },
      [ApiProvider.DATABRICKS]: {
        ...DATABRICKS_GLM_REASONING_PARAMS,
        modelId: 'databricks-glm-5-3',
      },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.High, RE.Max],
      default: RE.Max,
    },
    chatCompletionRequest: glmReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: false,
    pdf: false,
    systemPromptReminders: [
      ModelSystemPromptReminder.ParallelToolCalls,
      ModelSystemPromptReminder.BoundedValidation,
    ],
    contextLimits: combinedWindowLimits(1_040_000, 131_072),
    disabledForPilots: false,
    // Fireworks: $1.40/M input and $4.40/M output
    // (https://docs.fireworks.ai/serverless/pricing, retrieved 2026-08-28).
    cost: {
      tokenMultiplier: 0.56,
      outputTokenMultiplier: 3.15,
    },
    usesUSBasedInference: true,
    // Provider slugs spell 5.3 as 5p3 (Fireworks) or 5-3 (Mistral, Databricks).
    matchPatterns: [/glm[^a-z0-9]*5(?:[._-]|p)3(?!\d)(?![^a-z0-9]*flash)/i],
    regionOverrides: {
      [InferenceRegion.Global]: {
        apiProviders: [
          ApiProvider.FIREWORKS,
          ApiProvider.BASETEN,
          ApiProvider.DATABRICKS,
        ],
      },
      [InferenceRegion.Eu]: {
        apiProviders: [ApiProvider.MISTRAL],
      },
    },
    // Launched 2026-08-31.
    newUntil: new Date('2026-09-05T00:00:00Z'),
  },
  [ModelID.GLM_5_3_FLASH]: {
    id: ModelID.GLM_5_3_FLASH,
    name: 'GLM-5.3-Flash',
    shortName: 'GLM-5.3-Flash',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [
      ApiProvider.FIREWORKS,
      ApiProvider.BASETEN,
      ApiProvider.DATABRICKS,
    ],
    routingConfig: ROUTING_CONFIG_KEYS.GLM_5_3_FLASH,
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...GLM_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/glm-5p3-flash',
        pricing: {
          source: FIREWORKS_PRICING_SOURCE,
          rates: { input: '0.06', output: '0.2', cacheRead: '0.012' },
          regionalMultipliers: { [InferenceRegion.Us]: '1.5' },
        },
      },
      [ApiProvider.BASETEN]: {
        ...GLM_BASETEN_REASONING_PARAMS,
        modelId: 'zai-org/GLM-5.3-Flash',
        pricing: {
          source: BASETEN_PRICING_SOURCE,
          rates: { input: '0.06', output: '0.2', cacheRead: '0.012' },
        },
      },
      [ApiProvider.DATABRICKS]: {
        ...DATABRICKS_GLM_REASONING_PARAMS,
        modelId: 'databricks-glm-5-3-flash',
      },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.High, RE.Max],
      default: RE.High,
    },
    chatCompletionRequest: glmReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: true,
    pdf: false,
    contextLimits: combinedWindowLimits(1_048_576, 131_072),
    disabledForPilots: false,
    // Source: https://app.baseten.co/model-apis/zai-org/GLM-5.3-Flash
    // (retrieved 2026-08-26). USD per 1M tokens: $0.15 input, $0.03 cached
    // input, and $0.50 output. Multipliers against the $2.50/M base are 0.06
    // input and ≈3.3334 output; round output up to 3.34. Cached input is 20%
    // of input.
    cost: {
      tokenMultiplier: 0.06,
      cacheReadTokenMultiplier: 0.2,
      outputTokenMultiplier: 3.34,
    },
    usesUSBasedInference: true,
    matchPatterns: [/glm[^a-z0-9]*5(?:[._-]|p)3[^a-z0-9]*flash/i],
    // Launched 2026-08-26.
    newUntil: new Date('2026-08-31T00:00:00Z'),
  },
  [ModelID.INKLING]: {
    id: ModelID.INKLING,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Inkling',
    shortName: 'Inkling',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.FIREWORKS],
    routingConfig: ROUTING_CONFIG_KEYS.INKLING,
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...INKLING_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/inkling',
      },
    },
    reasoningEffort: {
      supported: [
        RE.Off,
        RE.Minimal,
        RE.Low,
        RE.Medium,
        RE.High,
        RE.ExtraHigh,
        RE.Max,
      ],
      default: RE.High,
    },
    chatCompletionRequest: inklingReasoningReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: true,
    pdf: false,
    contextLimits: combinedWindowLimits(1_040_000, 32_768),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.4,
      cacheReadTokenMultiplier: 0.17,
      outputTokenMultiplier: 4.05,
    },
    usesUSBasedInference: true,
    matchPatterns: [/inkling/i],
  },
  [ModelID.NEMOTRON_3_5_SUPER]: {
    id: ModelID.NEMOTRON_3_5_SUPER,
    // Expected launch 2026-10-15; highlight for five days.
    newUntil: new Date('2026-10-20T00:00:00Z'),
    name: 'Nemotron 3.5 Super',
    shortName: 'Nemotron 3.5 Super',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    // Baseten supplied the model slug and pricing. Fireworks remains deferred.
    apiProviders: [ApiProvider.BASETEN],
    apiProviderConfig: {
      // Baseten's default reasoning policy rejects enable_thinking toggles.
      [ApiProvider.BASETEN]: GLM_BASETEN_REASONING_PARAMS,
    },
    featureFlag: FactoryFeatureFlags.Nemotron35Super,
    unreleased: true,
    inferCustomModelCapabilities: false,
    reasoningEffort: { supported: [RE.Off, RE.High], default: RE.High },
    chatCompletionRequest: reasoningContentReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    // Provisional capabilities/limits from the NVIDIA BYOK preset. Confirm
    // these on Baseten before enabling the launch gate.
    images: true,
    pdf: false,
    contextLimits: combinedWindowLimits(1_000_000, 65_536),
    disabledForPilots: false,
    // Baseten quote: $0.20/M input, $0.04/M cached input, $0.50/M output.
    cost: {
      tokenMultiplier: 0.08,
      cacheReadTokenMultiplier: 0.2,
      outputTokenMultiplier: 2.5,
    },
    usesUSBasedInference: true,
  },
  [ModelID.NEMOTRON_3_ULTRA]: {
    id: ModelID.NEMOTRON_3_ULTRA,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    name: 'Nemotron 3 Ultra',
    shortName: 'Nemotron 3 Ultra',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    // Fireworks is decommissioning Nemotron 3 Ultra on serverless (2026-07-31);
    // Baseten is the ongoing serverless target. List Baseten first so it is the
    // primary in fallback selection paths (and the Droid Core family routing
    // default already prefers Baseten), keeping Fireworks as a fallback until it
    // is retired.
    apiProviders: [ApiProvider.BASETEN, ApiProvider.FIREWORKS],
    routingConfig: ROUTING_CONFIG_KEYS.NEMOTRON_3_ULTRA,
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...GLM_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/nemotron-3-ultra-nvfp4',
        pricing: {
          source: FIREWORKS_PRICING_SOURCE,
          rates: { input: '0.24', output: '0.96', cacheRead: '0.048' },
        },
      },
      [ApiProvider.BASETEN]: {
        ...BASETEN_OPT_IN_THINKING,
        modelId: 'nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B',
        pricing: {
          source: BASETEN_PRICING_SOURCE,
          rates: { input: '0.24', output: '0.96', cacheRead: '0.048' },
        },
      },
    },
    reasoningEffort: { supported: [RE.Off, RE.High], default: RE.High },
    chatCompletionRequest: reasoningContentReplayConfig(),
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    images: false,
    pdf: false,
    // Baseten serves Nemotron Ultra with a 202k total sequence window;
    // Fireworks Nemotron (262k) is being decommissioned. Cap the combined
    // input+output budget at the Baseten window so requests can't exceed it.
    contextLimits: combinedWindowLimits(202000, 65536),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.24,
      outputTokenMultiplier: 4.0,
    },
    usesUSBasedInference: true,
  },

  [ModelID.MUSE_SPARK_1_3]: {
    id: ModelID.MUSE_SPARK_1_3,
    name: 'Muse Spark 1.3',
    shortName: 'Muse Spark 1.3',
    provider: ModelProvider.FACTORY,
    // Vertex serves Muse Spark 1.3 only through Responses; its Chat
    // Completions endpoint does not know the model.
    apiEndpoint: ModelApiEndpoint.Responses,
    apiProviders: [ApiProvider.GOOGLE],
    apiProviderConfig: {
      // A Model Garden partner model: the Gemini API, Google's public BYOK
      // endpoint, does not serve it.
      [ApiProvider.GOOGLE]: { publisher: 'meta', publicEndpoint: false },
    },
    // Vertex rejects "none" and "max" for 1.3.
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    newUntil: new Date('2026-10-27T00:00:00Z'),
    // Vertex's Responses endpoint accepts input_image and input_file (PDF)
    // parts, though the Model Garden card lists text input only.
    images: true,
    pdf: true,
    contextLimits: combinedWindowLimits(1_040_000, 131_072),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.5,
      cacheReadTokenMultiplier: 0.12,
      outputTokenMultiplier: 3.4,
    },
    // Vertex publishes the model only on its global endpoint.
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [] },
      [InferenceRegion.Us]: UNAVAILABLE_IN_US,
    },
  },

  [ModelID.MUSE_SPARK_OPEN]: {
    id: ModelID.MUSE_SPARK_OPEN,
    name: 'Muse Spark Open',
    shortName: 'Muse Spark Open',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.BASETEN],
    apiProviderConfig: {
      [ApiProvider.BASETEN]: {
        modelId: 'meta-models/muse-spark-open',
        pricing: {
          source: BASETEN_PRICING_SOURCE,
          rates: { input: '0.5', output: '1.7', cacheRead: '0.06' },
        },
        chatCompletions: {
          thinkingMode: 'reasoning-effort',
          buildRequestParams: glmReasoningBodyParams({ emitNone: true }),
        },
      },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    chatCompletionRequest: reasoningContentReplayConfig(),
    tier: LLMModelTier.Standard,
    featureFlag: FactoryFeatureFlags.MuseSparkOpen,
    // Live on Baseten 2026-10-15; highlight for five days.
    newUntil: new Date('2026-10-20T00:00:00Z'),
    // Baseten accepts image_url parts but rejects PDF file parts.
    images: true,
    pdf: false,
    contextLimits: combinedWindowLimits(1_040_000, 131_072),
    disabledForPilots: false,
    // https://www.baseten.co/library/muse-spark-open/ (retrieved 2026-10-15):
    // $1.25/M input, $0.15/M cached input, $4.25/M output, the same as Muse
    // Spark 1.2.
    cost: {
      tokenMultiplier: 0.5,
      cacheReadTokenMultiplier: 0.12,
      outputTokenMultiplier: 3.4,
    },
    usesUSBasedInference: true,
  },

  [ModelID.MUSE_SPARK_1_2]: {
    id: ModelID.MUSE_SPARK_1_2,
    name: 'Muse Spark 1.2',
    shortName: 'Muse Spark 1.2',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.FIREWORKS],
    apiProviderConfig: {
      [ApiProvider.FIREWORKS]: {
        ...GLM_REASONING_PARAMS,
        modelId: 'accounts/fireworks/models/muse-spark-1p2-open',
      },
    },
    // Meta reserves "max" for Muse Spark 1.3; 1.2 tops out at "xhigh". Fireworks
    // accepts "max" for this checkpoint but reasons no deeper than "xhigh".
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh],
      default: RE.High,
    },
    chatCompletionRequest: reasoningContentReplayConfig(),
    tier: LLMModelTier.Standard,
    newUntil: new Date('2026-10-18T00:00:00Z'),
    // Fireworks accepts image_url parts but rejects PDF file parts.
    images: true,
    pdf: false,
    contextLimits: combinedWindowLimits(1_040_000, 131_072),
    disabledForPilots: false,
    cost: {
      tokenMultiplier: 0.5,
      cacheReadTokenMultiplier: 0.12,
      outputTokenMultiplier: 3.4,
    },
  },

  [ModelID.BEAM_1_0]: {
    id: ModelID.BEAM_1_0,
    name: 'Beam 1.0',
    shortName: 'Beam 1.0',
    provider: ModelProvider.FACTORY,
    apiModelProvider: ModelProvider.GENERIC_CHAT_COMPLETION_API,
    apiProviders: [ApiProvider.BASETEN],
    featureFlag: FactoryFeatureFlags.Beam10,
    matchPatterns: [/^(?:reflection\/)?beam[- ]1\.0$/i],
    chatCompletionRequest: reasoningContentReplayConfig(),
    apiProviderConfig: {
      [ApiProvider.BASETEN]: {
        modelId: 'reflection/Beam-1.0',
        chatCompletions: {
          thinkingMode: 'reasoning-effort',
          // Some tool-call turns emit no reasoning. Keep all reasoning that
          // arrives, but allow those empty turns without inventing a placeholder.
          buildRequestParams: ({ effort }) => ({
            reasoning_effort: effort,
            allow_missing_thinking: true,
          }),
        },
      },
    },
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.High,
    },
    tier: LLMModelTier.Standard,
    billingPool: BillingPool.Core,
    // User-confirmed GA date 2026-10-16; date-only highlight uses UTC.
    newUntil: new Date('2026-10-21T00:00:00Z'),
    images: false,
    pdf: false,
    // Provisional local output reserve, not a confirmed provider maximum.
    contextLimits: combinedWindowLimits(1_048_576, 32_768),
    disabledForPilots: false,
    // User-supplied Baseten quote (USD/M): $1.30 input, $0.13 cached input,
    // $4.30 output. Standard 0.1 cache ratio; no promotion assumed.
    cost: {
      tokenMultiplier: 1.3 / 2.5,
      outputTokenMultiplier: 4.3 / 1.3,
    },
    usesUSBasedInference: true,
  },

  [ModelID.ERGO_1_0]: {
    id: ModelID.ERGO_1_0,
    name: 'Amazon Ergo 1.0',
    shortName: 'Ergo 1.0',
    provider: ModelProvider.FACTORY,
    // Amazon Ergo 1.0 speaks the OpenAI Responses API on Bedrock Runtime only
    // (not Bedrock Mantle).
    apiEndpoint: ModelApiEndpoint.Responses,
    apiProviders: [ApiProvider.BEDROCK_OPENAI],
    bedrockOpenAIEndpoint: 'runtime',
    featureFlag: FactoryFeatureFlags.AmazonErgo10,
    matchPatterns: [/ergo[^a-z0-9]*1[.-]?0/i, /amazon[./ -]ergo\b/i],
    apiProviderConfig: {
      [ApiProvider.BEDROCK_OPENAI]: {
        modelId: 'amazon.ergo-1.0',
        pricing: {
          source:
            'https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html',
          // FSC per 1M tokens, converted from USD at $2.50 per FSC:
          // Global CRIS: $1.00 input, $3.00 output, $0.03 cache read, $1.25 cache write (30m).
          // US CRIS: $1.10 input, $3.30 output, $0.033 cache read, $1.375 cache write (1.1x).
          rates: {
            input: '0.4',
            output: '1.2',
            cacheRead: '0.012',
            cacheWrite: {
              [PromptCacheRetention.ThirtyMinutes]: '0.5',
            },
          },
          regionalMultipliers: {
            [InferenceRegion.Global]: '1',
            [InferenceRegion.Us]: '1.1',
          },
        },
      },
    },
    // Always-on reasoning; Bedrock accepts low/medium/high/xhigh/max and rejects none.
    reasoningEffort: {
      supported: [RE.Low, RE.Medium, RE.High, RE.ExtraHigh, RE.Max],
      default: RE.Medium,
    },
    tier: LLMModelTier.Standard,
    // Launched 2026-12-01; highlight for 5 days.
    newUntil: new Date('2026-12-06T00:00:00Z'),
    images: false,
    pdf: false,
    // AWS onboarding guide documents an exact 1,048,568-token combined window
    // (max output 131,072). Cap output at 32,768 because Bedrock reserves 10x
    // max_output_tokens against the 10M TPM quota at request start (~328K vs
    // ~1.31M TPM per concurrent request).
    contextLimits: combinedWindowLimits(1_048_568, 32_768),
    disabledForPilots: false,
    // Official Amazon Bedrock Global CRIS pricing (published 2026-12-01):
    // $1.00/M input ($2.50 base), $0.03/M cached input (relative to input),
    // $3.00/M output (relative to input).
    cost: {
      tokenMultiplier: 1.0 / 2.5,
      cacheReadTokenMultiplier: 0.03 / 1.0,
      outputTokenMultiplier: 3.0 / 1.0,
    },
    // AWS publishes only us.amazon.ergo-1.0 and global.amazon.ergo-1.0 profiles
    // (no eu.* or in.* inference profiles).
    regionOverrides: {
      [InferenceRegion.Eu]: { apiProviders: [] },
    },
  },

  // Router; provider/apiProviders/cost/contextLimits are synthetic safe defaults.
  [ModelID.FACTORY_ROUTER]: {
    id: ModelID.FACTORY_ROUTER,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    kind: ModelKind.Router,
    name: FACTORY_ROUTER_DISPLAY_NAME,
    shortName: FACTORY_ROUTER_DISPLAY_NAME,
    provider: ModelProvider.FACTORY,
    apiProviders: ANTHROPIC_BASE_PROVIDERS,
    reasoningEffort: { supported: [RE.None], default: RE.None },
    tier: LLMModelTier.Standard,
    pdf: false,
    contextLimits: fixedLimits({
      maxInputTokens: 1_000_000,
      maxOutputTokens: 64_000,
    }),
    disabledForPilots: false,
    cost: { tokenMultiplier: 1 },
  },

  // Fast-tier router: routes to the fast variant of each candidate when one
  // exists and is allowed. `baseVariant` wires it into /fast, the fast-model
  // org-policy group, and the fast indicator, exactly like concrete fast
  // models. Synthetic defaults mirror FACTORY_ROUTER; billing follows the
  // routed pick.
  [ModelID.FACTORY_ROUTER_FAST]: {
    id: ModelID.FACTORY_ROUTER_FAST,
    newUntil: new Date('2000-01-01T00:00:00Z'),
    kind: ModelKind.Router,
    name: FACTORY_ROUTER_FAST_DISPLAY_NAME,
    shortName: FACTORY_ROUTER_FAST_DISPLAY_NAME,
    baseVariant: ModelID.FACTORY_ROUTER,
    provider: ModelProvider.FACTORY,
    apiProviders: ANTHROPIC_BASE_PROVIDERS,
    reasoningEffort: { supported: [RE.None], default: RE.None },
    tier: LLMModelTier.Standard,
    featureFlag: FactoryFeatureFlags.FactoryRouterFast,
    pdf: false,
    contextLimits: fixedLimits({
      maxInputTokens: 1_000_000,
      maxOutputTokens: 64_000,
    }),
    disabledForPilots: false,
    cost: { tokenMultiplier: 1 },
  },
});

const compiledModelRegistry = Object.freeze({ ...MODEL_REGISTRY });

function isTierAlias(
  modelId: string
): modelId is keyof typeof MODEL_TIER_ALIASES {
  return Object.hasOwn(MODEL_TIER_ALIASES, modelId);
}

const MODEL_WILDCARD = '*';
/** Trailing snapshot date on older ids, e.g. `claude-opus-4-5-20251101`. */
const SNAPSHOT_DATE_PATTERN = /^\d{8}$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Version components of a wildcard match, without a snapshot date: the date
 * orders snapshots of one version, so comparing it as a version component
 * would rank `claude-sonnet-4-20250514` above `claude-sonnet-4-5-20250929`.
 */
function parseWildcardVersion(version: string): number[] {
  const parts = version.split(/[.-]/);
  if (parts.length > 1 && SNAPSHOT_DATE_PATTERN.test(parts.at(-1) ?? '')) {
    parts.pop();
  }
  return parts.map(Number);
}

function compareVersionsNewestFirst(
  a: readonly number[],
  b: readonly number[]
): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (b[i] ?? -1) - (a[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Released CLI models matching a version wildcard such as `claude-opus-*` or
 * `gpt-*-sol`, newest version first. `*` stands for exactly one version token
 * (numbers joined by `.` or `-`), so a pattern never crosses into a variant
 * (`claude-opus-5-5-fast`) or a sibling line (`glm-5.3-flash`). Unreleased
 * models are excluded even for callers whose flags would unlock them: pinned
 * integrations should not move onto a preview.
 */
function getModelWildcardCandidates(pattern: string): ModelID[] {
  const [prefix, suffix, ...rest] = pattern.split(MODEL_WILDCARD);
  if (prefix === undefined || suffix === undefined || rest.length > 0) {
    return [];
  }
  const matcher = new RegExp(
    `^${escapeRegExp(prefix)}(\\d+(?:[.-]\\d+)*)${escapeRegExp(suffix)}$`
  );
  const matches: { id: ModelID; version: number[] }[] = [];
  // Runtime additions must not capture a compiled moving alias.
  for (const config of Object.values(compiledModelRegistry)) {
    if (config.availableInCLI === false) continue;
    if (config.unreleased || config.kind === ModelKind.Router) continue;
    const { id } = config;
    // Flag-gated hard deprecations are left to the caller's catalog.
    const hardDeprecation = config.deprecation?.hard;
    if (hardDeprecation && !hardDeprecation.featureFlag) continue;
    const version = matcher.exec(id)?.[1];
    if (version !== undefined) {
      matches.push({ id, version: parseWildcardVersion(version) });
    }
  }
  return matches
    .sort((a, b) => compareVersionsNewestFirst(a.version, b.version))
    .map((match) => match.id);
}

function isModelWildcard(modelId: string): boolean {
  // BYOK ids embed the user's display name, which may itself contain `*`.
  return !modelId.startsWith('custom:') && modelId.includes(MODEL_WILDCARD);
}

/**
 * Whether `modelId` names a moving target (a tier alias such as
 * `openai-latest-balanced` or a version wildcard such as `claude-opus-*`)
 * rather than a concrete model. Callers pin these to the model they resolve
 * to when a session starts or switches, so a running session never moves.
 */
export function isLatestModelAlias(modelId: string): boolean {
  return isTierAlias(modelId) || isModelWildcard(modelId);
}

/**
 * Models a latest-model alias (tier alias or version wildcard) can resolve
 * to, most preferred first, before any flag or access filtering; undefined
 * for any other id. Callers holding a catalog that already reflects flags and
 * policy pick the first candidate it lists, so catalog membership alone
 * decides eligibility.
 */
export function getLatestModelAliasCandidates(
  modelId: string
): readonly ModelID[] | undefined {
  if (isTierAlias(modelId)) return MODEL_TIER_ALIASES[modelId];
  if (isModelWildcard(modelId)) return getModelWildcardCandidates(modelId);
  return undefined;
}

/**
 * The model a latest-model alias runs right now: its most preferred candidate
 * that `isSelectable` admits. `isSelectable` is the caller's catalog (flags,
 * region, org policy), so membership alone decides eligibility. Undefined
 * for any other id, or when the alias names nothing selectable.
 */
export function resolveLatestModelAlias(
  modelId: string,
  isSelectable: (candidate: ModelID) => boolean
): ModelID | undefined {
  return getLatestModelAliasCandidates(modelId)?.find(isSelectable);
}

/**
 * Ids `resolveModelId` accepts besides registry ids: the legacy aliases and
 * the tier aliases. Version wildcards match an open-ended set of ids, so they
 * are not listed. Use to enumerate the alias ids billing can price.
 */
export function listModelIdAliases(): string[] {
  return [...Object.keys(MODEL_ALIASES), ...Object.keys(MODEL_TIER_ALIASES)];
}

/**
 * Resolve a model ID, checking aliases first. Without a caller catalog, a
 * latest-model alias resolves to its most preferred candidate that no feature
 * flag gates; callers that know what may run use resolveLatestModelAlias.
 */
export function resolveModelId(modelId: string): ModelID | undefined {
  if (isLatestModelAlias(modelId)) {
    return resolveLatestModelAlias(
      modelId,
      (candidate) => MODEL_REGISTRY[candidate].featureFlag === undefined
    );
  }
  // Own-property checks keep Object.prototype names such as "constructor"
  // from resolving to inherited members.
  const alias = Object.hasOwn(MODEL_ALIASES, modelId)
    ? MODEL_ALIASES[modelId]
    : undefined;
  if (alias) {
    return alias;
  }
  if (Object.hasOwn(MODEL_REGISTRY, modelId)) {
    return MODEL_REGISTRY[modelId as ModelID].id;
  }
  if (Object.hasOwn(ModelID, modelId)) {
    return modelId as ModelID;
  }
  // Check if it's a valid ModelID value
  const allModelIds = Object.values(ModelID) as string[];
  if (allModelIds.includes(modelId)) {
    return modelId as ModelID;
  }
  return undefined;
}

/** Whether this model benefits from explicit WebSearch tool-selection guidance. */
export function usesWebSearchToolSelectionGuidance(modelId: string): boolean {
  return resolveModelId(modelId) === ModelID.GPT_6_ASTRA;
}

configureModelRegistryAccessors({
  getModelRegistryEntries: () => Object.values(MODEL_REGISTRY),
  getModelRegistryEntry: (modelId) =>
    Object.hasOwn(MODEL_REGISTRY, modelId)
      ? MODEL_REGISTRY[modelId as ModelID]
      : undefined,
  resolveModelId,
  findClosestModelId: (modelString) => {
    const exactHardDeprecatedModelId = Object.values(ModelID).find(
      (modelId) =>
        modelId === modelString &&
        MODEL_REGISTRY[modelId]?.deprecation?.hard !== undefined
    );
    if (exactHardDeprecatedModelId) return exactHardDeprecatedModelId;

    const exact = resolveModelId(modelString);
    if (exact) return exact;

    const normalized = modelString.toLowerCase();
    const allModelIds = (Object.values(ModelID) as string[]).filter(
      (modelId) => MODEL_REGISTRY[modelId as ModelID]?.kind !== ModelKind.Router
    );
    const sortedIds = [...allModelIds].sort((a, b) => b.length - a.length);
    const substringMatch = sortedIds.find((modelId) =>
      normalized.includes(modelId.toLowerCase())
    ) as ModelID | undefined;

    const patternMatches: ModelID[] = [];
    for (const [modelId, config] of Object.entries(MODEL_REGISTRY)) {
      if (config.matchPatterns?.some((pattern) => pattern.test(normalized))) {
        patternMatches.push(modelId as ModelID);
      }
    }

    patternMatches.sort((a, b) => b.length - a.length || a.localeCompare(b));
    if (
      patternMatches.length > 0 &&
      (!substringMatch ||
        !MODEL_REGISTRY[substringMatch].matchPatterns?.some((pattern) =>
          pattern.test(normalized)
        ))
    ) {
      return patternMatches[0];
    }

    return substringMatch;
  },
});

/**
 * Display order for models in the CLI selector.
 * Only includes models where availableInCLI !== false.
 */
// eslint-disable-next-line factory/constants-file-organization -- Part of model registry
export const CLI_MODEL_ORDER: ModelID[] = [
  // Routers
  ModelID.FACTORY_ROUTER,
  ModelID.FACTORY_ROUTER_FAST,

  // Anthropic — Fable (newest first, ranked above Opus)
  ModelID.CLAUDE_FABLE_5_2,
  ModelID.CLAUDE_FABLE_5_1,
  ModelID.CLAUDE_FABLE_5,
  // Anthropic — Opus (newest first)
  ModelID.CLAUDE_OPUS_5_5,
  ModelID.CLAUDE_OPUS_5_5_FAST,
  ModelID.CLAUDE_OPUS_5,
  ModelID.CLAUDE_OPUS_5_FAST,
  ModelID.CLAUDE_OPUS_4_8,
  ModelID.CLAUDE_OPUS_4_8_FAST,
  ModelID.CLAUDE_OPUS_4_7,
  ModelID.CLAUDE_OPUS_4_7_FAST,
  ModelID.CLAUDE_OPUS_4_6,
  ModelID.CLAUDE_OPUS_4_6_FAST,
  ModelID.CLAUDE_OPUS_4_5,
  // Anthropic — Sonnet (newest first)
  ModelID.CLAUDE_SONNET_5_5,
  ModelID.CLAUDE_SONNET_5,
  ModelID.CLAUDE_SONNET_4_6,
  ModelID.CLAUDE_SONNET_4_5,
  // Anthropic — Haiku (newest first)
  ModelID.CLAUDE_HAIKU_5_5,
  ModelID.CLAUDE_HAIKU_4_5,

  // OpenAI (grouped by family, newest first within each)
  ModelID.GPT_6_2_ASTRA,
  ModelID.GPT_6_2_ASTRA_FAST,
  ModelID.GPT_6_2_ASTRA_ULTRAFAST,
  ModelID.GPT_6_ASTRA,
  ModelID.GPT_6_ASTRA_ULTRAFAST,
  ModelID.GPT_6_2_SOL,
  ModelID.GPT_6_2_SOL_FAST,
  ModelID.GPT_6_2_SOL_ULTRAFAST,
  ModelID.GPT_6_1_SOL,
  ModelID.GPT_6_1_SOL_ULTRAFAST,
  ModelID.GPT_6_SOL,
  ModelID.GPT_6_SOL_FAST,
  ModelID.GPT_5_6_SOL,
  ModelID.GPT_5_6_SOL_FAST,
  ModelID.GPT_6_LUNA,
  ModelID.GPT_6_LUNA_FAST,
  ModelID.GPT_5_6_LUNA,
  ModelID.GPT_6_1_TERRA,
  ModelID.GPT_5_6_TERRA,
  ModelID.GPT_5_5,
  ModelID.GPT_5_5_FAST,
  ModelID.GPT_5_5_PRO,
  ModelID.GPT_5_4,
  ModelID.GPT_5_4_FAST,
  ModelID.GPT_5_4_MINI,
  ModelID.GPT_5_4_MINI_FAST,
  ModelID.GPT_5_3_CODEX,
  ModelID.GPT_5_3_CODEX_FAST,
  ModelID.GPT_5_2,

  // Gemini
  ModelID.GEMINI_4_NEON,
  ModelID.GEMINI_4_HYDROGEN,
  ModelID.GEMINI_4_CARBON,
  ModelID.GEMINI_4_ARGON,
  ModelID.GARNET_0715,
  ModelID.GEMINI_3_1_PRO,
  ModelID.GEMINI_3_8_FLASH,
  ModelID.GEMINI_3_7_FLASH,
  ModelID.GEMINI_3_6_FLASH,
  ModelID.GEMINI_3_5_FLASH,
  ModelID.GEMINI_3_FLASH,

  // Thinking Machines
  ModelID.INKLING,

  // Mistral
  ModelID.MISTRAL_LARGE_4,
  ModelID.MISTRAL_MEDIUM_3_5,

  // Z.ai
  ModelID.GLM_5_3_FLASH,
  ModelID.GLM_5_3,
  ModelID.GLM_5_2,
  ModelID.GLM_5_2_FAST,

  // Kimi
  ModelID.KIMI_K3_1_PRO,
  ModelID.KIMI_K3,

  // Qwen
  ModelID.QWEN_3_8_MAX,

  // NVIDIA
  ModelID.NEMOTRON_3_5_SUPER,
  ModelID.NEMOTRON_3_ULTRA,

  // DeepSeek
  ModelID.DEEPSEEK_V4_1_FLASH_1017,
  ModelID.DEEPSEEK_V4_1_FLASH,
  ModelID.DEEPSEEK_V4_FLASH_0731,
  ModelID.DEEPSEEK_V4_PRO,

  // MiniMax
  ModelID.MINIMAX_M3_1_FLASH,
  ModelID.MINIMAX_M3,

  // Meta
  ModelID.MUSE_SPARK_1_3,
  ModelID.MUSE_SPARK_OPEN,
  ModelID.MUSE_SPARK_1_2,

  // Reflection
  ModelID.BEAM_1_0,

  // Amazon
  ModelID.ERGO_1_0,

  // Grok
  ModelID.GROK_4_7,
  ModelID.GROK_4_6,
  ModelID.GROK_4_5,

  // Early access
  ModelID.ATLAS_0721,
  ModelID.ASTER_0715,

  // Deprecated
  ModelID.MINIMAX_M2_7, // Deprecated 2026-08-27
  ModelID.KIMI_K2_5, // Deprecated 2026-06-26
  ModelID.GPT_5_2_CODEX, // Deprecated 2026-07-23
  ModelID.GLM_5_1, // Deprecated 2026-07-27
  ModelID.GLM_5, // Deprecated 2026-04-24
  ModelID.GLM_4_7, // Deprecated 2026-04-01
  ModelID.GPT_5_1_CODEX_MAX, // Deprecated 2026-07-23
];

/**
 * Get model IDs that require org-level opt-in before use.
 * Derived from the registry (the source of truth for
 * `explicitOptInRequirement`), not `CLI_MODEL_ORDER`, so an opt-in model
 * missing from the CLI ordering still flows through policy derivations.
 */
export function getExplicitOptInRequiredModelIds(): ModelID[] {
  return Object.values(MODEL_REGISTRY)
    .filter((model) => model.explicitOptInRequirement !== undefined)
    .map((model) => model.id);
}

function resolvePreferredModelsFromLines<T extends string>(
  preferredModelLines: readonly (readonly T[])[],
  availableModelIds: ReadonlySet<string>
) {
  return preferredModelLines
    .map((line) => line.find((id) => availableModelIds.has(id)))
    .filter((id): id is T => id !== undefined);
}

/** Resolve preferred models: first available model per line. */
export function resolvePreferredModels<T extends string = ModelID>(
  availableModelIds: ReadonlySet<string>,
  preferredModelLines?: readonly (readonly T[])[]
): T[] {
  const lines =
    preferredModelLines ??
    (CLI_PREFERRED_MODEL_LINES as readonly (readonly T[])[]);

  const resolved = resolvePreferredModelsFromLines(lines, availableModelIds);
  if (preferredModelLines) return resolved;
  const modelOrder: readonly string[] = CLI_MODEL_ORDER;
  return resolved.sort(
    (left, right) => modelOrder.indexOf(left) - modelOrder.indexOf(right)
  );
}

/**
 * Base list-price ceiling for a legacy successor. Promotions only discount, so
 * the list price is the most a user could be moved onto.
 */
const MAX_SUCCESSOR_TOKEN_MULTIPLIER = 5;

/**
 * Each model's newer released generation ids in its line, newest first.
 * Legacy follows the same model-line catalog as preferred fallback selection.
 * Variants inherit their generation's entry, even when that generation is
 * intentionally omitted from the preferred fallback projection, but are never
 * successors themselves: a variant such as Fast Mode is a pricier tier users
 * must opt into, not an upgrade to steer them toward. For the same reason a
 * generation priced above `MAX_SUCCESSOR_TOKEN_MULTIPLIER` (e.g. GPT-5.5 Pro)
 * is never a successor. An unreleased leader does not make the current GA
 * generation legacy.
 */
const newerReleasedGenerationIds = new Map<string, readonly ModelID[]>();
/** Each model's line generation ids (base only), newest first. */
const lineGenerationIds = new Map<string, readonly ModelID[]>();

function isSuccessorCandidate(modelId: ModelID): boolean {
  const config = MODEL_REGISTRY[modelId];
  return (
    config !== undefined &&
    !config.unreleased &&
    config.cost.tokenMultiplier <= MAX_SUCCESSOR_TOKEN_MULTIPLIER
  );
}

for (const line of CLI_MODEL_LINES) {
  const generationIds = line.generations.map((generation) => generation.id);
  line.generations.forEach((generation, index) => {
    const ids = [generation.id, ...(generation.variants ?? [])];
    for (const id of ids) lineGenerationIds.set(id, generationIds);
    const newer = generationIds.slice(0, index).filter(isSuccessorCandidate);
    if (newer.length === 0) return;
    for (const id of ids) newerReleasedGenerationIds.set(id, newer);
  });
}

/**
 * Returns the newest released generation in the model's line that
 * `isAvailable` accepts, or undefined when nothing newer is selectable. A
 * policy that blocks the latest generation therefore keeps the newest allowed
 * one out of the legacy section instead of hiding every allowed model there.
 */
export function getAvailableSuccessorModelId(
  modelId: string,
  isAvailable: (candidateId: ModelID) => boolean
): ModelID | undefined {
  return newerReleasedGenerationIds.get(modelId)?.find(isAvailable);
}

/**
 * The newest generation in `modelId`'s line that `isAvailable` accepts and
 * that is not legacy under the same rules as `getAvailableSuccessorModelId`:
 * `modelId` itself, a newer successor, or the newest allowed older one when
 * newer generations are blocked. Undefined when nothing in the line is
 * available. Models outside `CLI_MODEL_LINES` resolve to themselves.
 */
export function getNewestAvailableGenerationId(
  modelId: string,
  isAvailable: (candidateId: string) => boolean
): string | undefined {
  const generationIds = lineGenerationIds.get(modelId);
  if (!generationIds) return isAvailable(modelId) ? modelId : undefined;
  return generationIds.find(
    (id) => (id === modelId || isSuccessorCandidate(id)) && isAvailable(id)
  );
}

/** Registry-wide legacy status: whether any newer released generation exists. */
export function getLegacyModelStatus(modelId: string): LegacyModelStatus {
  const replacement = getAvailableSuccessorModelId(modelId, () => true);
  return replacement
    ? { legacy: true, legacyReplacementId: replacement }
    : { legacy: false };
}

const compiledCliModelOrder = Object.freeze([...CLI_MODEL_ORDER]);

/** Exact compiled bases only; unlike resolution this never follows aliases. */
export function getCompiledModelRegistryEntry(
  id: string
): LLMModelConfig | undefined {
  return Object.hasOwn(compiledModelRegistry, id)
    ? compiledModelRegistry[id as ModelID]
    : undefined;
}

/**
 * Publish a prevalidated overlay synchronously. Build both projections before
 * publishing; no caller callbacks or awaits can observe a partial update.
 */
export function replaceModelRegistryExtensions(
  entries: readonly LLMModelConfig[],
  placements: ReadonlyMap<string, string>
): void {
  const registry = { ...compiledModelRegistry };
  const order = [...compiledCliModelOrder];
  for (const entry of entries) {
    registry[entry.id] = entry;
    const before = placements.get(entry.id);
    const index =
      before === undefined ? -1 : order.findIndex((id) => id === before);
    if (index < 0) order.push(entry.id);
    else order.splice(index, 0, entry.id);
  }
  const removedIds = Object.keys(MODEL_REGISTRY).filter(
    (id) => !Object.hasOwn(compiledModelRegistry, id)
  );
  // Keep effective views stable for consumers that retain an imported reference.
  // Definitions are replaced, never edited, so existing admissions keep their facts.
  for (const id of removedIds) Reflect.deleteProperty(MODEL_REGISTRY, id);
  Object.assign(MODEL_REGISTRY, registry);
  CLI_MODEL_ORDER.length = 0;
  for (const id of order) CLI_MODEL_ORDER.push(id);
}
