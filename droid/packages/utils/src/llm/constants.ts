/**
 * LLM-related constants.
 */

import { CUSTOM_MODEL_OPENROUTER_BASE_URL } from '@factory/common/settings';
import { InferenceRegion } from '@factory/common/shared';
import {
  ApiProvider,
  ModelID,
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import { CustomModelCredentialSource } from '@factory/droid-sdk-core/protocol/settings';

import modelTierAliases from './model-tier-aliases.json' with { type: 'json' };

import type {
  CliModelLine,
  FusionPreset,
  ProviderPublicBaseUrls,
} from './types';
import type { BuiltInModelID } from '@factory/droid-sdk-core/protocol/llm';

/** Small, ungated Anthropic model for diagnostic probes. Org policy still applies. */
export const ANTHROPIC_DIAGNOSTIC_MODEL = ModelID.CLAUDE_HAIKU_4_5;

/**
 * Claude models documented to write progress updates under
 * `thinking.display: "updates"`. No other model requests them.
 */
export const CLAUDE_MODELS_WITH_THINKING_DISPLAY_UPDATES: ReadonlySet<string> =
  new Set([
    ModelID.CLAUDE_OPUS_5_5,
    ModelID.CLAUDE_OPUS_5_5_FAST,
    ModelID.CLAUDE_SONNET_5_5,
    ModelID.CLAUDE_FABLE_5,
    ModelID.CLAUDE_FABLE_5_1,
  ]);

/**
 * Base URL of each wire protocol a provider serves on the public internet,
 * keyed by the `ModelProvider` a custom-model entry names as its `provider`.
 * BYOK entries point at these directly and Factory's proxies build their
 * upstream endpoints from them, so a provider's public host is declared once.
 *
 * Aggregators serve several protocols from different path prefixes. Providers
 * reached through cloud IAM (Bedrock, Vertex, Azure) have no single public URL
 * and are absent; Baseten and OpenAI endpoints are chosen by the proxy to
 * enforce regional residency.
 */
export const PROVIDER_PUBLIC_BASE_URLS = {
  [ApiProvider.ANTHROPIC]: {
    [ModelProvider.ANTHROPIC]: 'https://api.anthropic.com',
  },
  [ApiProvider.OPENAI]: {
    [ModelProvider.OPENAI]: 'https://api.openai.com/v1',
  },
  [ApiProvider.GOOGLE]: {
    [ModelProvider.GOOGLE]: 'https://generativelanguage.googleapis.com/v1beta',
    [ModelProvider.GENERIC_CHAT_COMPLETION_API]:
      'https://generativelanguage.googleapis.com/v1beta/openai',
  },
  [ApiProvider.XAI]: {
    [ModelProvider.OPENAI]: 'https://api.x.ai/v1',
    [ModelProvider.GENERIC_CHAT_COMPLETION_API]: 'https://api.x.ai/v1',
  },
  [ApiProvider.MISTRAL]: {
    [ModelProvider.GENERIC_CHAT_COMPLETION_API]: 'https://api.mistral.ai/v1',
  },
  [ApiProvider.TOGETHER]: {
    [ModelProvider.GENERIC_CHAT_COMPLETION_API]: 'https://api.together.xyz/v1',
  },
  [ApiProvider.FIREWORKS]: {
    [ModelProvider.ANTHROPIC]: 'https://api.fireworks.ai/inference',
    [ModelProvider.GENERIC_CHAT_COMPLETION_API]:
      'https://api.fireworks.ai/inference/v1',
  },
} as const satisfies ProviderPublicBaseUrls;

/**
 * Provider endpoints a custom model from repository settings may send an
 * expanded `${VAR}` credential to (see `isKnownByokProviderEndpointUrl`).
 * Each added entry is an origin the provider documents as its public API and
 * serves itself, so any path on it reaches only that provider. Hosts a
 * customer can deploy code behind (dedicated Baseten models, Hugging Face
 * Inference Endpoints, Azure API Management) stay out.
 */
export const KNOWN_BYOK_PROVIDER_BASE_URLS = [
  ...Object.values(PROVIDER_PUBLIC_BASE_URLS).flatMap((byModelProvider) =>
    Object.values(byModelProvider)
  ),
  'https://generativelanguage.googleapis.com',
  'https://aiplatform.googleapis.com',
  'https://openrouter.ai',
  'https://api.groq.com',
  'https://api.together.ai',
  'https://api.deepseek.com',
  'https://api.z.ai',
  'https://open.bigmodel.cn',
  'https://api.moonshot.ai',
  'https://api.moonshot.cn',
  'https://api.kimi.com',
  'https://api.minimax.io',
  'https://api.minimaxi.com',
  'https://api.minimax.cn',
  'https://dashscope.aliyuncs.com',
  'https://dashscope-intl.aliyuncs.com',
  'https://api.cerebras.ai',
  'https://inference.baseten.co',
  'https://api.perplexity.ai',
  'https://api.cohere.ai',
  'https://api.cohere.com',
  'https://router.huggingface.co',
  'https://ai-gateway.vercel.sh',
  'https://api.tokenfactory.nebius.com',
  'https://api.sambanova.ai',
  'https://api.novita.ai',
  'https://api.deepinfra.com',
  'https://ollama.com',
  'https://integrate.api.nvidia.com',
];

/**
 * The only base URL each Factory-managed credential may be sent to: a leased
 * token is accepted by its own provider alone, and must never reach another
 * host through an edited custom model.
 */
export const CREDENTIAL_SOURCE_BASE_URLS: Readonly<
  Record<CustomModelCredentialSource, string>
> = {
  [CustomModelCredentialSource.ChatGptPlan]:
    PROVIDER_PUBLIC_BASE_URLS[ApiProvider.OPENAI][ModelProvider.OPENAI],
  [CustomModelCredentialSource.OpenRouterAccount]:
    CUSTOM_MODEL_OPENROUTER_BASE_URL,
  // Daemon addition (deviation row 220). The relay, not the row, picks the
  // loopback address each process listens on; the row names where the
  // request finally goes.
  [CustomModelCredentialSource.ClaudePlan]:
    PROVIDER_PUBLIC_BASE_URLS[ApiProvider.ANTHROPIC][ModelProvider.ANTHROPIC],
  [CustomModelCredentialSource.GitHubCopilotPlan]:
    'https://api.githubcopilot.com',
  [CustomModelCredentialSource.VercelAiGatewayAccount]:
    'https://ai-gateway.vercel.sh/v1',
};

/**
 * Identifies the client to the Copilot API, which serves current models only
 * to integration IDs GitHub has registered. Factory has no registered ID yet,
 * so this borrows the GitHub Copilot CLI's ID, which accepts tokens from
 * Factory's GitHub OAuth App. Replace it once GitHub issues Factory's own ID.
 */
export const GITHUB_COPILOT_INTEGRATION_ID = 'copilot-developer-cli';

const COPILOT_RESPONSES = ModelProvider.OPENAI;
const COPILOT_CHAT_COMPLETIONS = ModelProvider.GENERIC_CHAT_COMPLETION_API;

/**
 * Upstream model id and wire of every model a `type: "github-copilot"`
 * provider offers, from GitHub's supported models list
 * (https://docs.github.com/en/copilot/reference/ai-models/supported-models).
 * Copilot serves OpenAI and Grok models on the Responses API and every other
 * model on Chat Completions; a model is accepted only on the endpoints its
 * `/models` entry lists. A model missing here is not offered by Copilot
 * providers.
 * An entry does not imply the user's plan or organization policy allows it.
 */
export const GITHUB_COPILOT_MODEL_ROUTES: Readonly<
  Partial<
    Record<
      ModelID,
      {
        upstreamModelId: string;
        provider: typeof COPILOT_RESPONSES | typeof COPILOT_CHAT_COMPLETIONS;
      }
    >
  >
> = {
  [ModelID.CLAUDE_HAIKU_4_5]: {
    upstreamModelId: 'claude-haiku-4.5',
    provider: COPILOT_CHAT_COMPLETIONS,
  },
  [ModelID.CLAUDE_HAIKU_5_5]: {
    upstreamModelId: 'claude-haiku-5.5',
    provider: COPILOT_CHAT_COMPLETIONS,
  },
  [ModelID.CLAUDE_SONNET_4_6]: {
    upstreamModelId: 'claude-sonnet-4.6',
    provider: COPILOT_CHAT_COMPLETIONS,
  },
  [ModelID.CLAUDE_SONNET_5]: {
    upstreamModelId: 'claude-sonnet-5',
    provider: COPILOT_CHAT_COMPLETIONS,
  },
  [ModelID.CLAUDE_SONNET_5_5]: {
    upstreamModelId: 'claude-sonnet-5.5',
    provider: COPILOT_CHAT_COMPLETIONS,
  },
  [ModelID.CLAUDE_OPUS_4_8]: {
    upstreamModelId: 'claude-opus-4.8',
    provider: COPILOT_CHAT_COMPLETIONS,
  },
  [ModelID.CLAUDE_OPUS_5]: {
    upstreamModelId: 'claude-opus-5',
    provider: COPILOT_CHAT_COMPLETIONS,
  },
  [ModelID.CLAUDE_OPUS_5_5]: {
    upstreamModelId: 'claude-opus-5.5',
    provider: COPILOT_CHAT_COMPLETIONS,
  },
  [ModelID.CLAUDE_FABLE_5]: {
    upstreamModelId: 'claude-fable-5',
    provider: COPILOT_CHAT_COMPLETIONS,
  },
  [ModelID.CLAUDE_FABLE_5_1]: {
    upstreamModelId: 'claude-fable-5.1',
    provider: COPILOT_CHAT_COMPLETIONS,
  },
  [ModelID.GPT_5_3_CODEX]: {
    upstreamModelId: 'gpt-5.3-codex',
    provider: COPILOT_RESPONSES,
  },
  [ModelID.GPT_5_6_SOL]: {
    upstreamModelId: 'gpt-5.6-sol',
    provider: COPILOT_RESPONSES,
  },
  [ModelID.GPT_5_6_TERRA]: {
    upstreamModelId: 'gpt-5.6-terra',
    provider: COPILOT_RESPONSES,
  },
  [ModelID.GPT_5_6_LUNA]: {
    upstreamModelId: 'gpt-5.6-luna',
    provider: COPILOT_RESPONSES,
  },
  [ModelID.GPT_6_ASTRA]: {
    upstreamModelId: 'gpt-6-astra',
    provider: COPILOT_RESPONSES,
  },
  [ModelID.GPT_6_SOL]: {
    upstreamModelId: 'gpt-6-sol',
    provider: COPILOT_RESPONSES,
  },
  [ModelID.GPT_6_LUNA]: {
    upstreamModelId: 'gpt-6-luna',
    provider: COPILOT_RESPONSES,
  },
  [ModelID.GPT_6_1_SOL]: {
    upstreamModelId: 'gpt-6.1-sol',
    provider: COPILOT_RESPONSES,
  },
  [ModelID.GEMINI_3_8_FLASH]: {
    upstreamModelId: 'gemini-3.8-flash',
    provider: COPILOT_CHAT_COMPLETIONS,
  },
  [ModelID.GEMINI_4_ARGON]: {
    upstreamModelId: 'gemini-4-argon',
    provider: COPILOT_CHAT_COMPLETIONS,
  },
  [ModelID.GROK_4_5]: {
    upstreamModelId: 'grok-4.5',
    provider: COPILOT_RESPONSES,
  },
  [ModelID.GROK_4_6]: {
    upstreamModelId: 'grok-4.6',
    provider: COPILOT_RESPONSES,
  },
  [ModelID.GROK_4_7]: {
    upstreamModelId: 'grok-4.7',
    provider: COPILOT_RESPONSES,
  },
  [ModelID.KIMI_K3]: {
    upstreamModelId: 'kimi-k3',
    provider: COPILOT_CHAT_COMPLETIONS,
  },
};

/**
 * Verified public OpenRouter catalog IDs: hints in the BYOK editor, and the
 * upstream model id of every model a `type: "openrouter"` provider offers. A
 * model missing here is not offered by OpenRouter providers. An entry does
 * not imply access to the model.
 */
export const OPENROUTER_BYOK_MODEL_IDS: Readonly<
  Partial<Record<ModelID, string>>
> = {
  [ModelID.CLAUDE_SONNET_4_5]: 'anthropic/claude-sonnet-4.5',
  [ModelID.CLAUDE_OPUS_4_5]: 'anthropic/claude-opus-4.5',
  [ModelID.CLAUDE_SONNET_4_6]: 'anthropic/claude-sonnet-4.6',
  [ModelID.CLAUDE_SONNET_5]: 'anthropic/claude-sonnet-5',
  [ModelID.CLAUDE_SONNET_5_5]: 'anthropic/claude-sonnet-5.5',
  [ModelID.CLAUDE_OPUS_4_6]: 'anthropic/claude-opus-4.6',
  [ModelID.CLAUDE_OPUS_4_7]: 'anthropic/claude-opus-4.7',
  [ModelID.CLAUDE_OPUS_4_8]: 'anthropic/claude-opus-4.8',
  [ModelID.CLAUDE_OPUS_5]: 'anthropic/claude-opus-5',
  [ModelID.CLAUDE_OPUS_5_5]: 'anthropic/claude-opus-5.5',
  [ModelID.CLAUDE_FABLE_5]: 'anthropic/claude-fable-5',
  [ModelID.CLAUDE_FABLE_5_1]: 'anthropic/claude-fable-5.1',
  [ModelID.CLAUDE_HAIKU_4_5]: 'anthropic/claude-haiku-4.5',
  [ModelID.CLAUDE_HAIKU_5_5]: 'anthropic/claude-haiku-5.5',
  [ModelID.GPT_5_2]: 'openai/gpt-5.2',
  [ModelID.GPT_5_3_CODEX]: 'openai/gpt-5.3-codex',
  [ModelID.GPT_5_4]: 'openai/gpt-5.4',
  [ModelID.GPT_5_4_MINI]: 'openai/gpt-5.4-mini',
  [ModelID.GPT_5_5]: 'openai/gpt-5.5',
  [ModelID.GPT_5_5_PRO]: 'openai/gpt-5.5-pro',
  [ModelID.GPT_5_6_SOL]: 'openai/gpt-5.6-sol',
  [ModelID.GPT_5_6_TERRA]: 'openai/gpt-5.6-terra',
  [ModelID.GPT_5_6_LUNA]: 'openai/gpt-5.6-luna',
  [ModelID.GPT_6_ASTRA]: 'openai/gpt-6-astra',
  [ModelID.GPT_6_SOL]: 'openai/gpt-6-sol',
  [ModelID.GPT_6_LUNA]: 'openai/gpt-6-luna',
  [ModelID.GPT_6_1_SOL]: 'openai/gpt-6.1-sol',
  [ModelID.GPT_6_1_TERRA]: 'openai/gpt-6.1-terra',
  [ModelID.GEMINI_3_1_PRO]: 'google/gemini-3.1-pro-preview',
  [ModelID.GEMINI_3_FLASH]: 'google/gemini-3-flash-preview',
  [ModelID.GEMINI_3_5_FLASH]: 'google/gemini-3.5-flash',
  [ModelID.GEMINI_3_6_FLASH]: 'google/gemini-3.6-flash',
  [ModelID.GEMINI_3_7_FLASH]: 'google/gemini-3.7-flash',
  [ModelID.GEMINI_3_8_FLASH]: 'google/gemini-3.8-flash',
  [ModelID.GROK_4_5]: 'x-ai/grok-4.5',
  [ModelID.GROK_4_6]: 'x-ai/grok-4.6',
  [ModelID.GROK_4_7]: 'x-ai/grok-4.7',
  [ModelID.KIMI_K2_6]: 'moonshotai/kimi-k2.6',
  [ModelID.KIMI_K2_7_CODE]: 'moonshotai/kimi-k2.7-code',
  [ModelID.KIMI_K3]: 'moonshotai/kimi-k3',
  [ModelID.KIMI_K3_1_PRO]: 'moonshotai/kimi-k3.1-pro',
  [ModelID.QWEN_3_8_MAX]: 'qwen/qwen3.8-max-0902',
  [ModelID.DEEPSEEK_V4_1_FLASH]: 'deepseek/deepseek-v4.1-flash',
  [ModelID.DEEPSEEK_V4_1_FLASH_1017]: 'deepseek/deepseek-v4.1-flash-1017',
  [ModelID.MINIMAX_M2_7]: 'minimax/minimax-m2.7',
  [ModelID.MINIMAX_M3]: 'minimax/minimax-m3',
  [ModelID.MINIMAX_M3_1_FLASH]: 'minimax/minimax-m3.1-flash',
  [ModelID.MISTRAL_MEDIUM_3_5]: 'mistralai/mistral-medium-3-5',
  [ModelID.MISTRAL_LARGE_4]: 'mistralai/mistral-large-4-0',
  [ModelID.GLM_5]: 'z-ai/glm-5',
  [ModelID.GLM_5_1]: 'z-ai/glm-5.1',
  [ModelID.GLM_5_2]: 'z-ai/glm-5.2',
  [ModelID.GLM_5_3]: 'z-ai/glm-5.3',
  [ModelID.GLM_5_3_FLASH]: 'z-ai/glm-5.3-flash',
  [ModelID.NEMOTRON_3_ULTRA]: 'nvidia/nemotron-3-ultra-550b-a55b',
  [ModelID.INKLING]: 'thinkingmachines/inkling',
  [ModelID.MUSE_SPARK_1_2]: 'meta/muse-spark-1.2',
  [ModelID.MUSE_SPARK_1_3]: 'meta/muse-spark-1.3',
  [ModelID.MUSE_SPARK_OPEN]: 'meta/muse-spark-open',
  [ModelID.BEAM_1_0]: 'reflection/beam-1.0-501b-a23b',
};

/**
 * Verified Vercel AI Gateway catalog IDs
 * (https://ai-gateway.vercel.sh/v1/models): the upstream model id of every
 * model a `type: "vercel-ai-gateway-account"` provider offers over Chat
 * Completions. A model missing here is not offered by Vercel AI Gateway
 * providers. An entry does not imply the account's team allows it.
 */
export const VERCEL_AI_GATEWAY_MODEL_IDS: Readonly<
  Partial<Record<ModelID, string>>
> = {
  [ModelID.CLAUDE_SONNET_4_5]: 'anthropic/claude-sonnet-4.5',
  [ModelID.CLAUDE_OPUS_4_5]: 'anthropic/claude-opus-4.5',
  [ModelID.CLAUDE_SONNET_4_6]: 'anthropic/claude-sonnet-4.6',
  [ModelID.CLAUDE_SONNET_5]: 'anthropic/claude-sonnet-5',
  [ModelID.CLAUDE_SONNET_5_5]: 'anthropic/claude-sonnet-5.5',
  [ModelID.CLAUDE_OPUS_4_6]: 'anthropic/claude-opus-4.6',
  [ModelID.CLAUDE_OPUS_4_7]: 'anthropic/claude-opus-4.7',
  [ModelID.CLAUDE_OPUS_4_8]: 'anthropic/claude-opus-4.8',
  [ModelID.CLAUDE_OPUS_5]: 'anthropic/claude-opus-5',
  [ModelID.CLAUDE_OPUS_5_5]: 'anthropic/claude-opus-5.5',
  [ModelID.CLAUDE_FABLE_5]: 'anthropic/claude-fable-5',
  [ModelID.CLAUDE_FABLE_5_1]: 'anthropic/claude-fable-5.1',
  [ModelID.CLAUDE_HAIKU_4_5]: 'anthropic/claude-haiku-4.5',
  [ModelID.CLAUDE_HAIKU_5_5]: 'anthropic/claude-haiku-5.5',
  [ModelID.GPT_5_2]: 'openai/gpt-5.2',
  [ModelID.GPT_5_3_CODEX]: 'openai/gpt-5.3-codex',
  [ModelID.GPT_5_4]: 'openai/gpt-5.4',
  [ModelID.GPT_5_4_MINI]: 'openai/gpt-5.4-mini',
  [ModelID.GPT_5_5]: 'openai/gpt-5.5',
  [ModelID.GPT_5_5_PRO]: 'openai/gpt-5.5-pro',
  [ModelID.GPT_5_6_SOL]: 'openai/gpt-5.6-sol',
  [ModelID.GPT_5_6_TERRA]: 'openai/gpt-5.6-terra',
  [ModelID.GPT_5_6_LUNA]: 'openai/gpt-5.6-luna',
  [ModelID.GPT_6_ASTRA]: 'openai/gpt-6-astra',
  [ModelID.GPT_6_SOL]: 'openai/gpt-6-sol',
  [ModelID.GPT_6_LUNA]: 'openai/gpt-6-luna',
  [ModelID.GPT_6_1_SOL]: 'openai/gpt-6.1-sol',
  [ModelID.GPT_6_1_TERRA]: 'openai/gpt-6.1-terra',
  [ModelID.GEMINI_3_1_PRO]: 'google/gemini-3.1-pro-preview',
  [ModelID.GEMINI_3_FLASH]: 'google/gemini-3-flash',
  [ModelID.GEMINI_3_5_FLASH]: 'google/gemini-3.5-flash',
  [ModelID.GEMINI_3_6_FLASH]: 'google/gemini-3.6-flash',
  [ModelID.GEMINI_3_7_FLASH]: 'google/gemini-3.7-flash',
  [ModelID.GEMINI_3_8_FLASH]: 'google/gemini-3.8-flash',
  [ModelID.GROK_4_5]: 'spacexai/grok-4.5',
  [ModelID.GROK_4_6]: 'spacexai/grok-4.6',
  [ModelID.GROK_4_7]: 'spacexai/grok-4.7',
  [ModelID.KIMI_K2_6]: 'moonshotai/kimi-k2.6',
  [ModelID.KIMI_K2_7_CODE]: 'moonshotai/kimi-k2.7-code',
  [ModelID.KIMI_K3]: 'moonshotai/kimi-k3',
  [ModelID.KIMI_K3_1_PRO]: 'moonshotai/kimi-k3.1-pro',
  [ModelID.QWEN_3_8_MAX]: 'alibaba/qwen3.8-max-0902',
  [ModelID.DEEPSEEK_V4_1_FLASH]: 'deepseek/deepseek-v4.1-flash',
  [ModelID.DEEPSEEK_V4_1_FLASH_1017]: 'deepseek/deepseek-v4.1-flash-1017',
  [ModelID.MINIMAX_M2_7]: 'minimax/minimax-m2.7',
  [ModelID.MINIMAX_M3]: 'minimax/minimax-m3',
  [ModelID.MINIMAX_M3_1_FLASH]: 'minimax/minimax-m3.1-flash',
  [ModelID.MISTRAL_MEDIUM_3_5]: 'mistral/mistral-medium-3.5',
  [ModelID.MISTRAL_LARGE_4]: 'mistral/mistral-large-4',
  [ModelID.GLM_5]: 'zai/glm-5',
  [ModelID.GLM_5_1]: 'zai/glm-5.1',
  [ModelID.GLM_5_2]: 'zai/glm-5.2',
  [ModelID.GLM_5_3]: 'zai/glm-5.3',
  [ModelID.GLM_5_3_FLASH]: 'zai/glm-5.3-flash',
  [ModelID.NEMOTRON_3_ULTRA]: 'nvidia/nemotron-3-ultra-550b-a55b',
  [ModelID.INKLING]: 'thinkingmachines/inkling',
  [ModelID.MUSE_SPARK_1_2]: 'meta/muse-spark-1.2',
  [ModelID.MUSE_SPARK_1_3]: 'meta/muse-spark-1.3',
  [ModelID.MUSE_SPARK_OPEN]: 'meta/muse-spark-open',
  [ModelID.BEAM_1_0]: 'reflection/beam',
};

/**
 * Output ceilings the Vercel AI Gateway catalog
 * (https://ai-gateway.vercel.sh/v1/models, `max_tokens`) publishes below the
 * registry's own limit for the same model. Derived Vercel rows carry them as
 * `maxOutputTokens`, which the request budget clamps to; a model missing here
 * keeps the registry limit.
 */
export const VERCEL_AI_GATEWAY_MAX_OUTPUT_TOKENS: Readonly<
  Partial<Record<ModelID, number>>
> = {
  [ModelID.GEMINI_3_1_PRO]: 64000,
  [ModelID.GEMINI_3_FLASH]: 65000,
  [ModelID.GEMINI_3_5_FLASH]: 64000,
  [ModelID.GEMINI_3_6_FLASH]: 64000,
  [ModelID.GEMINI_3_7_FLASH]: 65535,
  [ModelID.GEMINI_3_8_FLASH]: 65535,
  [ModelID.KIMI_K2_7_CODE]: 32768,
  [ModelID.QWEN_3_8_MAX]: 128000,
  [ModelID.DEEPSEEK_V4_1_FLASH]: 32768,
  [ModelID.GLM_5_1]: 64000,
  [ModelID.GLM_5_2]: 128000,
  [ModelID.GLM_5_3_FLASH]: 131000,
  [ModelID.NEMOTRON_3_ULTRA]: 65000,
};

/**
 * Largest input Anthropic accepts from an account without long-context (1M)
 * entitlement: the standard 200K window minus room for output. Registry
 * presets for long-context models advertise far more, but the provider only
 * reveals a missing entitlement by refusing the request.
 */
export const ANTHROPIC_MAX_INPUT_TOKENS_WITHOUT_LONG_CONTEXT = 180000;

/**
 * Anthropic beta that unlocks the top-level `output_config` effort field.
 * Bedrock and Vertex reject the field with `400 Extra inputs are not
 * permitted` unless this flag is sent; direct Anthropic accepts it
 * unconditionally.
 */
export const ANTHROPIC_EFFORT_BETA_FLAG = 'effort-2025-11-24';

/** Default model for droid configuration generation */
export const DEFAULT_DROID_GENERATOR_MODEL = ModelID.CLAUDE_OPUS_5;

// ============ PROVIDER DEFAULT MODELS ============
// Used when switching/resuming sessions with a locked provider

/** Preferred Anthropic model for provider-locked session recovery. */
export const DEFAULT_ANTHROPIC_MODEL = ModelID.CLAUDE_OPUS_5_5;

/** Preferred Anthropic models for provider-locked sessions. */
export const DEFAULT_ANTHROPIC_MODEL_CANDIDATES: readonly BuiltInModelID[] = [
  DEFAULT_ANTHROPIC_MODEL,
  ModelID.CLAUDE_OPUS_5,
  ModelID.CLAUDE_OPUS_4_8,
  ModelID.CLAUDE_SONNET_5_5,
  ModelID.CLAUDE_SONNET_5,
  ModelID.CLAUDE_SONNET_4_6,
];

/** Preferred OpenAI model for provider-locked session recovery. */
export const DEFAULT_OPENAI_MODEL = ModelID.GPT_6_1_SOL;

/** Preferred OpenAI models for provider-locked sessions. */
export const DEFAULT_OPENAI_MODEL_CANDIDATES: readonly BuiltInModelID[] = [
  DEFAULT_OPENAI_MODEL,
  ModelID.GPT_6_SOL,
  ModelID.GPT_5_6_SOL,
  ModelID.GPT_5_6_TERRA,
  ModelID.GPT_6_LUNA,
  ModelID.GPT_5_6_LUNA,
  ModelID.GPT_5_5,
  ModelID.GPT_5_4,
];

// ============ MODEL TIER ALIASES ============

/**
 * Preferred models for low-cost pull request walkthrough generation. In the
 * walkthrough eval, GPT-6 Luna matched Haiku 5.5 at about half the credits.
 * DeepSeek V4.1 Flash scored highest but used 2.4 to 3.5 times Haiku's
 * credits, so it is the last resort.
 */
export const PULL_REQUEST_WALKTHROUGH_MODEL_PREFERENCE: readonly BuiltInModelID[] =
  [
    ModelID.GPT_6_LUNA,
    ModelID.CLAUDE_HAIKU_5_5,
    ModelID.GLM_5_3_FLASH,
    ModelID.GPT_5_6_LUNA,
    ModelID.DEEPSEEK_V4_1_FLASH_1017,
    ModelID.DEEPSEEK_V4_1_FLASH,
  ];

/**
 * Pull request walkthrough models that miss fewer details than the
 * {@link PULL_REQUEST_WALKTHROUGH_MODEL_PREFERENCE} models write. In the
 * walkthrough eval, GPT-6.1 Terra scored 7 points above GPT-6 Luna at about 8
 * times its credits. Every other model near its price (Gemini 4 Hydrogen,
 * Gemini 3.8 Flash, GPT-5.6 Terra, Muse Spark 1.3, Beam 1.0, Inkling) scored
 * lower, close to GPT-6 Luna, on more credits than GPT-6.1 Terra, so none
 * follows it. The cheap models end the list, so an organization without
 * GPT-6.1 Terra still gets a low-cost walkthrough instead of its default
 * model.
 */
const PULL_REQUEST_WALKTHROUGH_BALANCED_MODEL_PREFERENCE: readonly BuiltInModelID[] =
  [ModelID.GPT_6_1_TERRA, ...PULL_REQUEST_WALKTHROUGH_MODEL_PREFERENCE];

/**
 * Model alias the Code Walkthrough CI workflow passes to `-m` (of
 * `droid pull-request walkthrough`, or of `droid exec` in workflows installed
 * before that command) for the walkthrough's default, balanced models, so CI
 * runs pick the model the review page would. Workflows committed to customer
 * repositories name it, so it must never be renamed or removed.
 */
export const CODE_WALKTHROUGH_MODEL_ALIAS = 'code-walkthrough';

/**
 * Model alias for the low-cost {@link PULL_REQUEST_WALKTHROUGH_MODEL_PREFERENCE}
 * models. Like {@link CODE_WALKTHROUGH_MODEL_ALIAS}, CI workflows name it, so
 * it must never be renamed or removed.
 */
export const CODE_WALKTHROUGH_CHEAP_MODEL_ALIAS = 'code-walkthrough-cheap';

/** The walkthrough model aliases a workflow can pick between, default first. */
export const CODE_WALKTHROUGH_MODEL_ALIASES = [
  CODE_WALKTHROUGH_MODEL_ALIAS,
  CODE_WALKTHROUGH_CHEAP_MODEL_ALIAS,
] as const;

/** Feature alias for an unset agent profile (including Org Default), not a provider pin. */
export const AGENT_PROFILE_DEFAULT_MODEL = 'agent-profile-latest-premium';

/**
 * Provider alias that pins Anthropic's premium tier. Use it for an explicit
 * Anthropic choice; an unset agent profile uses
 * {@link AGENT_PROFILE_DEFAULT_MODEL}, which can resolve to another provider.
 */
export const ANTHROPIC_LATEST_PREMIUM_MODEL =
  'anthropic-latest-premium' satisfies keyof typeof modelTierAliases;

const providerTierAliases = modelTierAliases as Record<
  keyof typeof modelTierAliases,
  readonly BuiltInModelID[]
>;

/**
 * Aliases callers can pin instead of a concrete model (e.g.
 * `droid exec --model openai-latest-balanced` in a code review workflow), so
 * they pick up newer models without editing their configuration. Most name a
 * provider and tier; a feature alias reuses that feature's own preference
 * list. Each alias resolves to the first candidate the caller can use:
 * flag-gated models lead ahead of their GA predecessor, and later candidates
 * keep the alias working when org policy or region blocks the earlier ones.
 * Retarget within the same cost tier: a pinned caller never opted into a
 * bigger bill. `code-walkthrough` is the exception: it is the walkthrough's
 * Factory-managed default, trading cost for accuracy, and
 * `code-walkthrough-cheap` keeps the low-cost tier. Every candidate must
 * support `ReasoningEffort.High`, because pinned callers pass
 * `--reasoning-effort` and cannot see the alias move.
 *
 * The provider aliases live in model-tier-aliases.json so the Python eval
 * orchestrator reads the same lists; constants.test.ts checks each id against
 * the registry. In `anthropic-latest-premium`, Opus follows each Fable model
 * because Fable needs a data-retention opt-in and has no EU route. Opus leads
 * both Anthropic slots; Sonnet only covers orgs that block it.
 */
export const MODEL_TIER_ALIASES = {
  ...providerTierAliases,
  [AGENT_PROFILE_DEFAULT_MODEL]: [
    ...providerTierAliases[ANTHROPIC_LATEST_PREMIUM_MODEL],
    ...providerTierAliases['openai-latest-premium'],
    ...providerTierAliases['oss-latest-premium'],
  ],
  [CODE_WALKTHROUGH_MODEL_ALIAS]:
    PULL_REQUEST_WALKTHROUGH_BALANCED_MODEL_PREFERENCE,
  [CODE_WALKTHROUGH_CHEAP_MODEL_ALIAS]:
    PULL_REQUEST_WALKTHROUGH_MODEL_PREFERENCE,
} as const satisfies Record<string, readonly BuiltInModelID[]>;

/** Tier aliases org admins can pin as "Latest" model defaults, in picker order. */
export const LATEST_MODEL_TIER_PICKS = [
  {
    id: ANTHROPIC_LATEST_PREMIUM_MODEL,
    provider: 'anthropic',
    tier: 'premium',
  },
  { id: 'anthropic-latest-balanced', provider: 'anthropic', tier: 'balanced' },
  { id: 'anthropic-latest-medium', provider: 'anthropic', tier: 'medium' },
  { id: 'anthropic-latest-fast', provider: 'anthropic', tier: 'fast' },
  { id: 'openai-latest-premium', provider: 'openai', tier: 'premium' },
  { id: 'openai-latest-balanced', provider: 'openai', tier: 'balanced' },
  { id: 'openai-latest-medium', provider: 'openai', tier: 'medium' },
  { id: 'openai-latest-fast', provider: 'openai', tier: 'fast' },
  { id: 'oss-latest-premium', provider: 'oss', tier: 'premium' },
  { id: 'oss-latest-balanced', provider: 'oss', tier: 'balanced' },
  { id: 'oss-latest-fast', provider: 'oss', tier: 'fast' },
] as const satisfies readonly {
  id: keyof typeof MODEL_TIER_ALIASES;
  provider: string;
  tier: string;
}[];

// ============ TASK-SPECIFIC MODELS ============
// Models for specific use cases throughout the codebase

/**
 * Chat model tier that writes GPT Image SVG output, independent of the
 * session's chat model. The Images API takes the author as
 * `svg.model` and reports its tokens apart from the image tokens.
 */
export const SVG_AUTHOR_FALLBACK_MODEL =
  'openai-latest-fast' satisfies keyof typeof MODEL_TIER_ALIASES;

/** Versionless Droid Core tier; concrete candidates are owned by MODEL_TIER_ALIASES. */
export const SANDBOX_ENVIRONMENT_REPAIR_MODEL =
  'oss-latest-balanced' satisfies keyof typeof MODEL_TIER_ALIASES;

/**
 * Signals-async backfill classifiers in preference order. Backfill calls the
 * LLM proxy as the org's Factory-managed service account, so the org's model
 * policy, feature flags, and region apply; a model the proxy refuses, that
 * stays saturated, that exhausted its quota, or that fails falls through to
 * the next entry. The first rung is Flex: backfill tolerates its latency and
 * 429s, and it keeps the provider cost low. The rest is what backfill falls
 * down to: the same model on OpenAI's standard tier (twice the price, no load
 * shedding), which also serves the EU where the Flex ids do not, and the
 * previous Flex generation.
 */
export const SIGNALS_ASYNC_CLASSIFIER_MODEL_PREFERENCE: readonly BuiltInModelID[] =
  [ModelID.GPT_6_LUNA_FLEX, ModelID.GPT_6_LUNA, ModelID.GPT_5_6_LUNA_FLEX];

/**
 * Live Local Signals classifiers in preference order, used when the org's
 * Dynamic Config names no model or one this user cannot use. The first entry
 * whose model passes isModelAllowed wins; when none does, classification is
 * skipped. Only models proven on the rubrics belong here, since weaker ones
 * yield unusable signals. Mixing providers keeps signals flowing for orgs
 * whose policy blocks one of them. Each entry pins the reasoning effort its
 * classification request runs at, which must be one its model supports.
 */
export const LOCAL_SIGNALS_CLASSIFIER_MODEL_PREFERENCE: readonly {
  modelId: BuiltInModelID;
  reasoningEffort: ReasoningEffort;
}[] = [
  { modelId: ModelID.GPT_6_LUNA, reasoningEffort: ReasoningEffort.High },
  {
    modelId: ModelID.CLAUDE_HAIKU_5_5,
    reasoningEffort: ReasoningEffort.Medium,
  },
  { modelId: ModelID.GLM_5_3_FLASH, reasoningEffort: ReasoningEffort.Max },
  {
    modelId: ModelID.DEEPSEEK_V4_1_FLASH,
    reasoningEffort: ReasoningEffort.Low,
  },
  { modelId: ModelID.GPT_5_6_LUNA, reasoningEffort: ReasoningEffort.High },
  {
    modelId: ModelID.CLAUDE_SONNET_5_5,
    reasoningEffort: ReasoningEffort.Medium,
  },
];

/**
 * Cheap managed models for auto-generating session titles through the Factory
 * proxy for non-BYOK users (BYOK users' own model is used instead), in
 * preference order. Entries that fail isModelAllowed are skipped, so a
 * governed org that blocks the first models titles on a later cheap one
 * instead of its frontier default model. The Droid Core entry is also the
 * title model for Droid Core sessions.
 */
export const SESSION_TITLE_MODEL_PREFERENCE: readonly BuiltInModelID[] = [
  ModelID.CLAUDE_HAIKU_4_5,
  ModelID.GPT_5_4_MINI,
  ModelID.CLAUDE_HAIKU_5_5,
  ModelID.DEEPSEEK_V4_1_FLASH,
];

/**
 * Models Factory ran under the hood (session titles, one call per session)
 * before those calls were tagged with their own LLMMessageCallType. Billing
 * rows from that period carry no call type, so cost analytics fall back to
 * matching the model id to hide them from the Personal Cost model breakdown.
 * Pins what was billed historically; must not follow future model changes.
 */
export const UNDER_THE_HOOD_MODEL_IDS: readonly BuiltInModelID[] = [
  ModelID.CLAUDE_HAIKU_4_5,
];

// ============ DEFAULT FACTORY MODEL ============
// Used for default settings in CLI and web when user hasn't configured a preference

/**
 * Named Factory default and no-catalog fallback.
 */
export const DEFAULT_FACTORY_MODEL: BuiltInModelID = ModelID.CLAUDE_OPUS_5_5;

/**
 * Ordered list of candidate default models, most preferred first.
 * The first model that is available (passes feature-flag checks) is used.
 */
export const DEFAULT_FACTORY_MODEL_CANDIDATES: readonly BuiltInModelID[] = [
  DEFAULT_FACTORY_MODEL,
  ModelID.GPT_6_1_SOL,
  ModelID.GPT_6_SOL,
  ModelID.GPT_5_6_SOL,
  ModelID.CLAUDE_OPUS_5,
  ModelID.KIMI_K3,
  ModelID.CLAUDE_SONNET_5_5,
  ModelID.CLAUDE_SONNET_5,
  ModelID.GPT_5_6_TERRA,
  ModelID.CLAUDE_OPUS_4_6,
];

// ============ MISSION WORKER MODELS ============
// Models for mission decomposition workers

/** Model for feature implementation workers */
export const MISSION_FEATURE_WORKER_MODEL = ModelID.CLAUDE_OPUS_5_5;

/** Default model for mission validation workers */
export const MISSION_VALIDATION_WORKER_MODEL = ModelID.GPT_6_1_SOL;

// ============ FUSION ============

const FUSION_LIGHT_AND_MEDIUM_HELPER = {
  modelId: ModelID.CLAUDE_HAIKU_5_5,
  reasoningEffort: ReasoningEffort.Medium,
} as const;

/**
 * Opus 5.5 Fusion: Opus 5.5 leads; on tiers the user has not set, heavy
 * workers run on GPT-6.1 Sol and medium and light workers on Haiku 5.5.
 */
export const FUSION_PRESET: FusionPreset = {
  lead: {
    modelId: ModelID.CLAUDE_OPUS_5_5,
    reasoningEffort: ReasoningEffort.High,
  },
  helpers: {
    heavy: {
      modelId: ModelID.GPT_6_1_SOL,
      reasoningEffort: ReasoningEffort.High,
    },
    medium: FUSION_LIGHT_AND_MEDIUM_HELPER,
    light: FUSION_LIGHT_AND_MEDIUM_HELPER,
  },
};

/** Every model a Fusion session can run on with no user tier settings. */
export const FUSION_PRESET_MODEL_IDS: readonly string[] = [
  ...new Set([
    FUSION_PRESET.lead.modelId,
    ...Object.values(FUSION_PRESET.helpers).map(({ modelId }) => modelId),
  ]),
];

// ============ MISSION ORCHESTRATOR MODELS ============
// Models for mission orchestrator sessions

/** Default model for mission orchestrator sessions (used when user's current model is not recommended) */
export const MISSION_ORCHESTRATOR_MODEL = ModelID.GPT_6_SOL;

/** Reasoning effort for mission orchestrator sessions */
export const MISSION_ORCHESTRATOR_REASONING_EFFORT = ReasoningEffort.High;

/** Recommended models for mission orchestration */
export const MISSION_ORCHESTRATOR_RECOMMENDED_MODELS: readonly string[] = [
  ModelID.GPT_6_SOL,
  ModelID.GPT_5_6_SOL,
  ModelID.GPT_5_6_SOL_FAST,
  ModelID.GPT_5_4,
  ModelID.GPT_5_4_FAST,
  ModelID.GPT_5_3_CODEX,
  ModelID.GPT_5_3_CODEX_FAST,
  ModelID.CLAUDE_OPUS_5_5,
  ModelID.CLAUDE_OPUS_5_5_FAST,
  ModelID.CLAUDE_OPUS_5,
  ModelID.CLAUDE_OPUS_5_FAST,
  ModelID.CLAUDE_OPUS_4_8,
  ModelID.CLAUDE_OPUS_4_7,
  ModelID.CLAUDE_OPUS_4_6,
] as const;

/**
 * The app composer picker's curated starting models for a user with no
 * history, one model line each in display order. Each entry names a line;
 * the picker shows that line's newest available generation.
 */
export const COMPOSER_CURATED_MODEL_LINES: readonly string[] = [
  ModelID.CLAUDE_FABLE_5_1,
  ModelID.CLAUDE_OPUS_5_5,
  ModelID.GEMINI_4_NEON,
  ModelID.GLM_5_3,
  ModelID.GPT_6_1_SOL,
  ModelID.KIMI_K3,
  ModelID.FACTORY_ROUTER,
] as const;

/** The model the app composer picker always keeps a row for in Recent. */
export const COMPOSER_PINNED_RECENT_MODEL_ID: string = ModelID.FACTORY_ROUTER;

/** The English label for each reasoning level. */
export const REASONING_EFFORT_LABELS: Readonly<
  Record<ReasoningEffort, string>
> = {
  [ReasoningEffort.None]: 'None',
  [ReasoningEffort.Dynamic]: 'Dynamic',
  [ReasoningEffort.Off]: 'Off',
  [ReasoningEffort.Minimal]: 'Minimal',
  [ReasoningEffort.Low]: 'Low',
  [ReasoningEffort.Medium]: 'Medium',
  [ReasoningEffort.High]: 'High',
  [ReasoningEffort.ExtraHigh]: 'Extra High',
  [ReasoningEffort.Max]: 'Max',
};

/** Minimum reasoning efforts acceptable for mission orchestration */
export const MISSION_ORCHESTRATOR_MIN_REASONING_EFFORTS: readonly string[] = [
  ReasoningEffort.High,
  ReasoningEffort.ExtraHigh,
] as const;

// ============ DROID CORE (FREE TIER) MODEL ============

/**
 * Default Droid Core model for clients without a live model catalog.
 */
export const DEFAULT_CORE_MODEL: BuiltInModelID = ModelID.KIMI_K3;

/** Preferred Droid Core models, ordered by production and eval evidence. */
export const DEFAULT_CORE_MODEL_CANDIDATES: readonly BuiltInModelID[] = [
  ModelID.KIMI_K3,
  ModelID.DEEPSEEK_V4_1_FLASH,
  ModelID.GLM_5_2,
  ModelID.GLM_5_3_FLASH,
];

/** Droid Core model used for context-limit recovery compaction. */
export const DROID_CORE_CONTEXT_LIMIT_COMPACTION_MODEL =
  ModelID.DEEPSEEK_V4_1_FLASH;

/**
 * Compaction summarizer fallbacks when the requested model refuses the
 * transcript. Cross-vendor: a different safety stack is unlikely to
 * co-refuse. First entry that passes isModelAllowed wins.
 */
export const COMPACTION_MODERATION_FALLBACK_MODEL_PREFERENCE: readonly ModelID[] =
  [ModelID.DEEPSEEK_V4_1_FLASH, ModelID.CLAUDE_HAIKU_4_5, ModelID.GPT_5_4_MINI];

/**
 * Per-requested-model overrides for the moderation fallback preference.
 * Fable 5's safety classifier over-fires on summarization transcripts, so
 * prefer Opus (whose classifier does not co-refuse the same inputs) before
 * the cross-vendor defaults. Models without an entry use
 * COMPACTION_MODERATION_FALLBACK_MODEL_PREFERENCE.
 */
export const COMPACTION_MODERATION_FALLBACK_OVERRIDES: Partial<
  Record<ModelID, readonly ModelID[]>
> = {
  [ModelID.CLAUDE_FABLE_5]: [
    ModelID.CLAUDE_OPUS_4_8,
    ...COMPACTION_MODERATION_FALLBACK_MODEL_PREFERENCE,
  ],
};

/**
 * Auto Model candidate pool in fallback preference order. Prefer more
 * capable models, using production popularity to order broadly comparable
 * choices. This is a curated preference, not a strict usage ranking.
 * Classification still selects by score and cost; deterministic recovery
 * uses the first eligible candidate. Each entry names the newest model of its
 * slot; {@link FACTORY_ROUTER_CANDIDATE_FALLBACKS} supplies the older
 * generations a slot degrades to.
 * Lockstep with droid-core's `DEFAULT_CANDIDATES` is unit-test-enforced there.
 */
export const FACTORY_ROUTER_CANDIDATE_MODEL_IDS: readonly BuiltInModelID[] = [
  ModelID.CLAUDE_OPUS_5_5,
  ModelID.GPT_6_1_SOL,
  ModelID.KIMI_K3_1_PRO,
  ModelID.GLM_5_3,
  ModelID.GPT_6_LUNA,
  ModelID.DEEPSEEK_V4_1_FLASH_1017,
  ModelID.MINIMAX_M3_1_FLASH,
];

/**
 * Older generations an Auto Model candidate slot falls back to, most
 * preferred first, when the candidate itself is unusable for this user.
 * Orgs often approve a new model well after it ships (allowlists, explicit
 * opt-in, feature-flag rollout, region, BYOK-only routing), so upgrading a
 * candidate must not drop its slot for them. A slot serves one model at a
 * time: fallbacks never enter the pool alongside an allowed candidate.
 * A fallback without its own router model card inherits the candidate's.
 * GPT-5.6 Terra is a Sol fallback rather than its own candidate: GPT-6 Sol
 * and GPT-6.1 Sol cost the same and are strictly more capable.
 */
export const FACTORY_ROUTER_CANDIDATE_FALLBACKS: Readonly<
  Partial<Record<BuiltInModelID, readonly BuiltInModelID[]>>
> = {
  [ModelID.CLAUDE_OPUS_5_5]: [ModelID.CLAUDE_OPUS_5],
  [ModelID.GPT_6_1_SOL]: [
    ModelID.GPT_6_SOL,
    ModelID.GPT_5_6_SOL,
    ModelID.GPT_5_6_TERRA,
  ],
  [ModelID.KIMI_K3_1_PRO]: [ModelID.KIMI_K3],
  [ModelID.GPT_6_LUNA]: [ModelID.GPT_5_6_LUNA],
  [ModelID.DEEPSEEK_V4_1_FLASH_1017]: [ModelID.DEEPSEEK_V4_1_FLASH],
  [ModelID.MINIMAX_M3_1_FLASH]: [ModelID.MINIMAX_M3],
};

/** Model whose multiplier defines the canonical same-usage Opus baseline. */
export const CANONICAL_OPUS_PRICING_MODEL_ID = ModelID.CLAUDE_OPUS_5;

/**
 * Mini first, then Luna ahead of Haiku for latency when Mini is unavailable.
 * Remaining fallbacks exclude MiniMax (weak instruction following).
 * Fast (priority-tier) variants precede
 * their base models: classifier latency is pre-turn dead time and the
 * fixed 10s deadline needs tail headroom, so serving speed beats the
 * ~2x token multiplier on these tiny calls. Orgs whose policy blocks a
 * fast variant fall through to the base model. Superset-of-pool
 * invariant: any pool with 2+ eligible candidates has an eligible
 * classifier; single-candidate pools skip classification. The invariant
 * covers candidate fallbacks too. Past Mini, a newer generation sits ahead
 * of the model it supersedes: it is cheaper or no more expensive and more
 * capable.
 */
export const FACTORY_ROUTER_CLASSIFIER_MODEL_PREFERENCE: readonly BuiltInModelID[] =
  [
    ModelID.GPT_5_4_MINI_FAST,
    ModelID.GPT_5_4_MINI,
    ModelID.GPT_6_LUNA,
    ModelID.GPT_5_6_LUNA,
    ModelID.CLAUDE_HAIKU_4_5,
    ModelID.GLM_5_3,
    ModelID.KIMI_K3_1_PRO,
    ModelID.KIMI_K3,
    ModelID.DEEPSEEK_V4_1_FLASH_1017,
    ModelID.DEEPSEEK_V4_1_FLASH,
    ModelID.GPT_6_1_SOL,
    ModelID.GPT_6_SOL,
    ModelID.GPT_5_6_TERRA,
    ModelID.GPT_5_6_SOL,
    ModelID.CLAUDE_OPUS_5_5,
    ModelID.CLAUDE_OPUS_5,
  ];

/**
 * Stuck-phrase upgrade target keyed by base concrete model. Fast variants
 * inherit their base model's entry (getSessionModelUpgradeTarget normalizes
 * fast inputs), so each model family needs exactly one row here. Targets may
 * chain (e.g. GLM-5 -> GLM-5.3 -> Opus 5.5); the upgrade executor walks the
 * chain past targets the session cannot use. Targets name the newest model of
 * a line; when it is unusable, the executor degrades through the target's
 * Auto Model slot fallbacks before moving to the next chain target.
 */
export const SESSION_MODEL_UPGRADE_TARGETS: Readonly<
  Partial<Record<BuiltInModelID, BuiltInModelID>>
> = {
  [ModelID.GPT_5_4_MINI]: ModelID.GPT_6_1_SOL,
  [ModelID.GPT_5_4_MINI_FAST]: ModelID.GPT_6_1_SOL,

  [ModelID.GPT_6_LUNA]: ModelID.GPT_6_1_SOL,
  [ModelID.GPT_5_6_LUNA]: ModelID.GPT_6_1_SOL,
  [ModelID.GPT_5_6_TERRA]: ModelID.GPT_6_1_SOL,
  [ModelID.GPT_6_1_SOL]: ModelID.CLAUDE_OPUS_5_5,
  [ModelID.GPT_6_SOL]: ModelID.CLAUDE_OPUS_5_5,
  [ModelID.GPT_5_6_SOL]: ModelID.CLAUDE_OPUS_5_5,

  [ModelID.CLAUDE_SONNET_4_5]: ModelID.CLAUDE_OPUS_5_5,
  [ModelID.CLAUDE_SONNET_4_6]: ModelID.CLAUDE_OPUS_5_5,
  [ModelID.CLAUDE_HAIKU_4_5]: ModelID.CLAUDE_OPUS_5_5,
  [ModelID.CLAUDE_HAIKU_5_5]: ModelID.CLAUDE_OPUS_5_5,
  [ModelID.CLAUDE_OPUS_4_6]: ModelID.CLAUDE_OPUS_5_5,
  [ModelID.CLAUDE_OPUS_4_7]: ModelID.CLAUDE_OPUS_5_5,
  [ModelID.CLAUDE_OPUS_4_8]: ModelID.CLAUDE_OPUS_5_5,

  [ModelID.GEMINI_3_FLASH]: ModelID.GEMINI_3_1_PRO,

  [ModelID.GLM_5_3]: ModelID.CLAUDE_OPUS_5_5,
  [ModelID.GLM_5_2]: ModelID.GLM_5_3,
  [ModelID.GLM_5_1]: ModelID.GLM_5_3,
  [ModelID.GLM_5]: ModelID.GLM_5_3,
  [ModelID.KIMI_K3_1_PRO]: ModelID.CLAUDE_OPUS_5_5,
  [ModelID.KIMI_K3]: ModelID.GLM_5_3,
  [ModelID.DEEPSEEK_V4_1_FLASH]: ModelID.GLM_5_3,
  [ModelID.DEEPSEEK_V4_1_FLASH_1017]: ModelID.GLM_5_3,
  [ModelID.MINIMAX_M2_5]: ModelID.GLM_5_3,
  [ModelID.MINIMAX_M2_7]: ModelID.GLM_5_3,
  [ModelID.MINIMAX_M3]: ModelID.GLM_5_3,
  [ModelID.MINIMAX_M3_1_FLASH]: ModelID.GLM_5_3,
};

/**
 * The single source of truth for selectable model lineage and preference.
 * Generations run newest to oldest; variants inherit the generation's legacy
 * status but do not become preferred fallbacks. A line's first released
 * generation is current even when an unreleased model appears ahead of it.
 * Independent tiers and families have separate lines.
 *
 * `includeInPreferredFallback` controls only resolvePreferredModels. Keep the
 * preferred projection's group order and entries stable when adding variants:
 * changing it alters default/fallback selection, not just /models grouping.
 */
export const CLI_MODEL_LINES: readonly CliModelLine[] = [
  {
    includeInPreferredFallback: true,
    generations: [
      { id: ModelID.FACTORY_ROUTER, variants: [ModelID.FACTORY_ROUTER_FAST] },
    ],
  },
  // Fable precedes Opus in preferred fallback order.
  {
    includeInPreferredFallback: true,
    generations: [
      { id: ModelID.CLAUDE_FABLE_5_2, includeInPreferredFallback: false },
      { id: ModelID.CLAUDE_FABLE_5_1 },
      { id: ModelID.CLAUDE_FABLE_5 },
    ],
  },
  {
    includeInPreferredFallback: true,
    generations: [
      { id: ModelID.CLAUDE_OPUS_5_5, variants: [ModelID.CLAUDE_OPUS_5_5_FAST] },
      { id: ModelID.CLAUDE_OPUS_5, variants: [ModelID.CLAUDE_OPUS_5_FAST] },
      { id: ModelID.CLAUDE_OPUS_4_8, variants: [ModelID.CLAUDE_OPUS_4_8_FAST] },
      { id: ModelID.CLAUDE_OPUS_4_7, variants: [ModelID.CLAUDE_OPUS_4_7_FAST] },
      { id: ModelID.CLAUDE_OPUS_4_6, variants: [ModelID.CLAUDE_OPUS_4_6_FAST] },
      { id: ModelID.CLAUDE_OPUS_4_5, includeInPreferredFallback: false },
    ],
  },
  {
    includeInPreferredFallback: true,
    generations: [
      { id: ModelID.CLAUDE_SONNET_5_5 },
      { id: ModelID.CLAUDE_SONNET_5 },
      { id: ModelID.CLAUDE_SONNET_4_6 },
      { id: ModelID.CLAUDE_SONNET_4_5, includeInPreferredFallback: false },
    ],
  },
  {
    generations: [
      { id: ModelID.CLAUDE_HAIKU_5_5 },
      { id: ModelID.CLAUDE_HAIKU_4_5 },
    ],
  },
  {
    generations: [
      {
        id: ModelID.GPT_6_2_ASTRA,
        variants: [ModelID.GPT_6_2_ASTRA_FAST, ModelID.GPT_6_2_ASTRA_ULTRAFAST],
      },
      { id: ModelID.GPT_6_ASTRA, variants: [ModelID.GPT_6_ASTRA_ULTRAFAST] },
    ],
  },
  {
    includeInPreferredFallback: true,
    generations: [
      {
        id: ModelID.GPT_6_2_SOL,
        variants: [ModelID.GPT_6_2_SOL_FAST, ModelID.GPT_6_2_SOL_ULTRAFAST],
        includeInPreferredFallback: false,
      },
      { id: ModelID.GPT_6_1_SOL, variants: [ModelID.GPT_6_1_SOL_ULTRAFAST] },
      { id: ModelID.GPT_6_SOL, variants: [ModelID.GPT_6_SOL_FAST] },
      { id: ModelID.GPT_5_6_SOL, variants: [ModelID.GPT_5_6_SOL_FAST] },
      { id: ModelID.GPT_5_5, variants: [ModelID.GPT_5_5_FAST] },
      { id: ModelID.GPT_5_5_PRO, includeInPreferredFallback: false },
      { id: ModelID.GPT_5_4, variants: [ModelID.GPT_5_4_FAST] },
      {
        id: ModelID.GPT_5_3_CODEX,
        variants: [ModelID.GPT_5_3_CODEX_FAST],
        preferredGroup: 'codex',
      },
      { id: ModelID.GPT_5_2, includeInPreferredFallback: false },
      { id: ModelID.GPT_5_2_CODEX, includeInPreferredFallback: false },
      { id: ModelID.GPT_5_1_CODEX_MAX, includeInPreferredFallback: false },
    ],
  },
  {
    generations: [{ id: ModelID.GPT_6_1_TERRA }, { id: ModelID.GPT_5_6_TERRA }],
  },
  {
    generations: [
      { id: ModelID.GPT_6_LUNA, variants: [ModelID.GPT_6_LUNA_FAST] },
      { id: ModelID.GPT_5_6_LUNA },
      { id: ModelID.GPT_5_4_MINI, variants: [ModelID.GPT_5_4_MINI_FAST] },
    ],
  },
  { generations: [{ id: ModelID.GARNET_0715 }] },
  { generations: [{ id: ModelID.GEMINI_4_NEON }] },
  {
    includeInPreferredFallback: true,
    generations: [
      { id: ModelID.GEMINI_4_CARBON, includeInPreferredFallback: false },
      { id: ModelID.GEMINI_4_ARGON, includeInPreferredFallback: false },
      { id: ModelID.GEMINI_3_1_PRO },
    ],
  },
  {
    includeInPreferredFallback: true,
    generations: [
      { id: ModelID.GEMINI_4_HYDROGEN },
      { id: ModelID.GEMINI_3_8_FLASH },
      { id: ModelID.GEMINI_3_7_FLASH },
      { id: ModelID.GEMINI_3_6_FLASH },
      { id: ModelID.GEMINI_3_5_FLASH },
      { id: ModelID.GEMINI_3_FLASH, includeInPreferredFallback: false },
    ],
  },
  { generations: [{ id: ModelID.INKLING }] },
  { generations: [{ id: ModelID.MISTRAL_LARGE_4 }] },
  {
    includeInPreferredFallback: true,
    generations: [{ id: ModelID.MISTRAL_MEDIUM_3_5 }],
  },
  {
    includeInPreferredFallback: true,
    generations: [{ id: ModelID.GLM_5_3_FLASH }],
  },
  {
    includeInPreferredFallback: true,
    generations: [
      { id: ModelID.GLM_5_3 },
      { id: ModelID.GLM_5_2, variants: [ModelID.GLM_5_2_FAST] },
      { id: ModelID.GLM_5_1 },
      { id: ModelID.GLM_5, includeInPreferredFallback: false },
      { id: ModelID.GLM_4_7, includeInPreferredFallback: false },
    ],
  },
  {
    includeInPreferredFallback: true,
    generations: [
      { id: ModelID.KIMI_K3_1_PRO },
      { id: ModelID.KIMI_K3 },
      { id: ModelID.KIMI_K2_5, includeInPreferredFallback: false },
    ],
  },
  {
    includeInPreferredFallback: true,
    generations: [{ id: ModelID.QWEN_3_8_MAX }],
  },
  { generations: [{ id: ModelID.NEMOTRON_3_5_SUPER }] },
  { generations: [{ id: ModelID.NEMOTRON_3_ULTRA }] },
  {
    includeInPreferredFallback: true,
    generations: [
      { id: ModelID.DEEPSEEK_V4_1_FLASH_1017 },
      { id: ModelID.DEEPSEEK_V4_1_FLASH },
      { id: ModelID.DEEPSEEK_V4_FLASH_0731, includeInPreferredFallback: false },
      { id: ModelID.DEEPSEEK_V4_PRO, includeInPreferredFallback: false },
    ],
  },
  {
    includeInPreferredFallback: true,
    generations: [
      { id: ModelID.MINIMAX_M3_1_FLASH },
      { id: ModelID.MINIMAX_M3 },
      { id: ModelID.MINIMAX_M2_7 },
    ],
  },
  // Muse Spark 1.3 stays out of the Open/1.2 line until production Vertex
  // serves it; joining the line would auto-upgrade gated 1.2 and Open users
  // onto a model that fails in production.
  { generations: [{ id: ModelID.MUSE_SPARK_1_3 }] },
  {
    generations: [
      { id: ModelID.MUSE_SPARK_OPEN },
      { id: ModelID.MUSE_SPARK_1_2 },
    ],
  },
  {
    includeInPreferredFallback: true,
    generations: [
      { id: ModelID.GROK_4_7 },
      { id: ModelID.GROK_4_6 },
      { id: ModelID.GROK_4_5 },
    ],
  },
  // Reflection is its own lineage, not an OSS cross-lab ranking.
  { generations: [{ id: ModelID.BEAM_1_0 }] },
  // Amazon
  { generations: [{ id: ModelID.ERGO_1_0 }] },
  { generations: [{ id: ModelID.ATLAS_0721 }] },
  { generations: [{ id: ModelID.ASTER_0715 }] },
];

/** Preferred fallback lines projected from the same lineage catalog. */
export const CLI_PREFERRED_MODEL_LINES: readonly (readonly ModelID[])[] =
  (() => {
    const preferredLines: ModelID[][] = [];
    for (const line of CLI_MODEL_LINES) {
      const groups = new Map<string | undefined, ModelID[]>();
      for (const generation of line.generations) {
        if (generation.includeInPreferredFallback === false) continue;
        if (!line.includeInPreferredFallback && !generation.preferredGroup)
          continue;
        const models = groups.get(generation.preferredGroup) ?? [];
        models.push(generation.id);
        groups.set(generation.preferredGroup, models);
      }
      preferredLines.push(...groups.values());
    }
    return preferredLines;
  })();

// ============ PROVIDER ROUTING CONFIG KEYS ============

/**
 * Valid Statsig dynamic config keys for model-specific provider routing.
 * Legacy keys remain wired for older clients, while new GA model launches can
 * use their own key to decouple per-provider rollout from registry support.
 */
export const ROUTING_CONFIG_KEYS = {
  FABLE_5: 'provider_routing_fable5',
  FABLE_5_1: 'provider_routing_fable51',
  FABLE_5_2: 'provider_routing_claude_fable_5_2',
  /** Opus 4.6 needs its own key to route Snowflake outside family defaults. */
  OPUS_46: 'provider_routing_opus46',
  OPUS_48: 'provider_routing_opus48',
  /** @deprecated Use provider_routing_anthropic. */
  SONNET_46: 'provider_routing_sonnet46',
  /** @deprecated Use provider_routing_openai. */
  GPT5: 'provider_routing_gpt5',
  /** @deprecated Use provider_routing_openai. */
  GPT5_CODEX: 'provider_routing_gpt5_codex',
  /** @deprecated Use provider_routing_openai. */
  GPT51: 'provider_routing_gpt51',
  /** @deprecated Use provider_routing_openai. */
  GPT51_CODEX: 'provider_routing_gpt51_codex',
  OPUS_5_5: 'provider_routing_opus55',
  OPUS_5: 'provider_routing_opus5',
  /** Decouple Sonnet 5 provider rollout from Anthropic family defaults. */
  SONNET_5: 'provider_routing_sonnet5',
  /** Decouple Sonnet 5.5 provider rollout from Anthropic family defaults. */
  SONNET_5_5: 'provider_routing_sonnet55',
  HAIKU_5_5: 'provider_routing_haiku55',
  /**
   * Azure OpenAI rollout for the current GPT models is per-model: each Azure
   * deployment is provisioned separately and carries its own capacity, so the
   * OpenAI family default stays OpenAI-direct while these keys move one model
   * at a time.
   */
  GPT52: 'provider_routing_gpt52',
  GPT53_CODEX: 'provider_routing_gpt53_codex',
  GPT54: 'provider_routing_gpt54',
  GPT54_MINI: 'provider_routing_gpt54_mini',
  GPT55: 'provider_routing_gpt55',
  GPT56_SOL: 'provider_routing_gpt56_sol',
  GPT56_TERRA: 'provider_routing_gpt56_terra',
  GPT56_LUNA: 'provider_routing_gpt56_luna',
  GPT6_ASTRA: 'provider_routing_gpt6_astra',
  GPT61_SOL: 'provider_routing_gpt61_sol',
  GPT6_SOL: 'provider_routing_gpt6_sol',
  GPT6_LUNA: 'provider_routing_gpt6_luna',
  GROK_4_6: 'provider_routing_grok_4_6',
  GROK_4_7: 'provider_routing_grok_4_7',
  /** Keep the route independently configurable while Baseten serves the model. */
  DEEPSEEK_V4_PRO: 'provider_routing_deepseek_v4_pro',
  DEEPSEEK_V4_1_FLASH: 'provider_routing_deepseek_v4_1_flash',
  DEEPSEEK_V4_1_FLASH_1017: 'provider_routing_deepseek_v4_1_flash_1017',
  DEEPSEEK_V4_FLASH_0731: 'provider_routing_deepseek_v4_flash_0731',
  KIMI_K2_7_CODE: 'provider_routing_kimi_k2_7_code',
  KIMI_K3: 'provider_routing_kimi_k3',
  MINIMAX_M3: 'provider_routing_minimax_m3',
  GLM_5_2: 'provider_routing_glm_5_2',
  GLM_5_2_FAST: 'provider_routing_glm_5_2_fast',
  GLM_5_3: 'provider_routing_glm_5_3',
  GLM_5_3_FLASH: 'provider_routing_glm_5_3_flash',
  GLM_5_1: 'provider_routing_glm_5_1',
  INKLING: 'provider_routing_inkling',
  NEMOTRON_3_ULTRA: 'provider_routing_nemotron_3_ultra',
} as const;

/**
 * The Bedrock APIs that serve registry models, in the order routing prefers
 * them for a model Bedrock serves on both.
 */
export const BEDROCK_MODEL_API_PROVIDERS = [
  ApiProvider.BEDROCK_OPENAI,
  ApiProvider.BEDROCK_ANTHROPIC,
] as const;

// Inference regions in which each ApiProvider can be used. Consumed by the
// picker filter and the server's enforceModelRegion gate.
//
// `Us` lists providers with a US-pinned route the server can select
// (`inference_geo`, a `us.` cross-region profile, a US-jurisdiction host, or a
// provider-confirmed US-only gateway). Azure, Snowflake, and Fireworks have no
// provisioned US routes. Mistral supports Global and EU inference only.
//
// No provider lists `In`: India-resident routes exist only for specific
// Bedrock models, so each one opts in through `regionOverrides[In]` and every
// other model stays unavailable there.
export const PROVIDER_REGIONS: Record<ApiProvider, InferenceRegion[]> = {
  [ApiProvider.ANTHROPIC]: [InferenceRegion.Global, InferenceRegion.Us],
  [ApiProvider.VERTEX_ANTHROPIC]: [
    InferenceRegion.Global,
    InferenceRegion.Eu,
    InferenceRegion.Us,
  ],
  [ApiProvider.BEDROCK_ANTHROPIC]: [
    InferenceRegion.Global,
    InferenceRegion.Eu,
    InferenceRegion.Us,
  ],
  // BYOK-only (Converse). Not server provider-routed; entry exists to keep
  // this exhaustive Record complete and is never consulted for BYOK turns.
  [ApiProvider.BEDROCK_CONVERSE]: [InferenceRegion.Global],
  [ApiProvider.BEDROCK_OPENAI]: [
    InferenceRegion.Global,
    InferenceRegion.Eu,
    InferenceRegion.Us,
  ],
  [ApiProvider.BEDROCK]: [
    InferenceRegion.Global,
    InferenceRegion.Eu,
    InferenceRegion.Us,
  ],
  [ApiProvider.OPENAI]: [
    InferenceRegion.Global,
    InferenceRegion.Eu,
    InferenceRegion.Us,
  ],
  [ApiProvider.AZURE_OPENAI]: [InferenceRegion.Global],
  [ApiProvider.AZURE_ANTHROPIC]: [InferenceRegion.Global],
  // EU Gemini availability is model-specific and declared in the registry.
  [ApiProvider.GOOGLE]: [InferenceRegion.Global, InferenceRegion.Us],
  [ApiProvider.XAI]: [InferenceRegion.Global, InferenceRegion.Us],
  [ApiProvider.MISTRAL]: [InferenceRegion.Global],
  [ApiProvider.FIREWORKS]: [InferenceRegion.Global],
  // Baseten's global gateway is US-hosted (provider-confirmed), so US-only
  // traffic keeps using it unchanged.
  [ApiProvider.BASETEN]: [InferenceRegion.Global, InferenceRegion.Us],
  [ApiProvider.TOGETHER]: [InferenceRegion.Global],
  [ApiProvider.SNOWFLAKE]: [InferenceRegion.Global],
  [ApiProvider.DATABRICKS]: [InferenceRegion.Global],
};

/**
 * Upper bound on a well-formed `custom:*` ID. Real IDs are
 * `custom:<sanitized display name>-<index>` (see `buildCustomModelId`), so
 * anything longer is free-form text no picker could have produced. Owned by
 * the shared LLM module so every surface that admits, persists, or echoes a
 * custom ID enforces the same bound.
 */
export const MAX_CUSTOM_MODEL_ID_LENGTH = 256;
