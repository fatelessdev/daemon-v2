import { RESPONSES_WS_PROVIDER_MISMATCH_MESSAGE } from '@factory/common/api/llm-proxy';
import { InferenceRegion } from '@factory/common/shared';
import {
  ApiProvider,
  ChatCompletionReasoningField,
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';

import type {
  InferenceProviderConfig,
  ProviderPromptCacheConfig,
} from './types';

// Documented idle lifetimes, not maximum retention. See
// docs/adaptive-provider-routing-cache-ttl.md for sources and unknown routes.
const CLAUDE_CACHE_TTLS = {
  defaultTtl: { ttl: '5m', ms: 5 * 60_000 },
  ttlOverrides: { '1h': 60 * 60_000 },
};
const CLAUDE_PROMPT_CACHE = {
  [ModelProvider.ANTHROPIC]: { ...CLAUDE_CACHE_TTLS, crossSession: true },
};
/**
 * The shortest lifetime documented for the route's models: earlier models'
 * entries typically survive 5 to 10 idle minutes, GPT-5.6+ keeps 30. Routing
 * holds no OpenAI primary.
 */
const OPENAI_PROMPT_CACHE = {
  [ModelProvider.OPENAI]: {
    defaultTtl: { ttl: '5m', ms: 5 * 60_000 },
    crossSession: false,
  },
};

/**
 * Lifetimes on a custom model's own endpoint, the route with no ApiProvider.
 * A custom Anthropic endpoint speaks the Claude API; BYOK never renews
 * routing affinity.
 */
export const CUSTOM_ENDPOINT_PROMPT_CACHE: Partial<
  Record<ModelProvider, ProviderPromptCacheConfig>
> = {
  [ModelProvider.ANTHROPIC]: { ...CLAUDE_CACHE_TTLS, crossSession: false },
};

export const INFERENCE_PROVIDER_CONFIGS = {
  [ApiProvider.BEDROCK]: { modelFixtureCoverage: 'none' },
  [ApiProvider.ANTHROPIC]: {
    regionalPricing: {
      source:
        'https://platform.claude.com/docs/en/about-claude/pricing#data-residency-pricing',
      multipliers: {
        [InferenceRegion.Global]: '1',
        [InferenceRegion.Us]: '1.1',
      },
    },
    promptCache: CLAUDE_PROMPT_CACHE,
    usesRegistryModelIds: true,
    modelFixtureCoverage: 'sampled',
    customEndpointDomains: ['anthropic.com'],
  },
  [ApiProvider.VERTEX_ANTHROPIC]: {
    promptCache: CLAUDE_PROMPT_CACHE,
    modelFixtureCoverage: 'sampled',
  },
  [ApiProvider.BEDROCK_ANTHROPIC]: {
    promptCache: CLAUDE_PROMPT_CACHE,
    modelFixtureCoverage: 'sampled',
  },
  [ApiProvider.BEDROCK_CONVERSE]: { modelFixtureCoverage: 'none' },
  [ApiProvider.BEDROCK_OPENAI]: {
    // Documented minimum for supported models; no routing hold.
    promptCache: {
      [ModelProvider.OPENAI]: {
        defaultTtl: { ttl: '30m', ms: 30 * 60_000 },
        crossSession: false,
      },
    },
    // Accepts Responses custom tools: fixture
    // gpt-5.6-sol.script-basic.bedrock_openai.
    modelFixtureCoverage: 'per-model-region',
  },
  [ApiProvider.OPENAI]: {
    regionalPricing: {
      source: 'https://developers.openai.com/api/docs/pricing',
      multipliers: {
        [InferenceRegion.Global]: '1',
        [InferenceRegion.Us]: '1.1',
        [InferenceRegion.Eu]: '1.1',
      },
    },
    promptCache: OPENAI_PROMPT_CACHE,
    usesRegistryModelIds: true,
    modelFixtureCoverage: 'sampled',
    responses: { supportsWebSocket: true },
    customEndpointDomains: ['openai.com'],
    chatCompletions: {
      // Rejects unknown request fields with 400 ("Unrecognized request
      // argument supplied").
      supports: { thinkingBudget: false },
    },
  },
  [ApiProvider.AZURE_OPENAI]: {
    promptCache: OPENAI_PROMPT_CACHE,
    usesRegistryModelIds: true,
    modelFixtureCoverage: 'per-model-region',
    responses: {
      supportsWebSocket: true,
      webSocketHttpFallbacks: [
        { status: 400, code: 'model_not_found' },
        {
          status: 403,
          code: 'forbidden',
          message: RESPONSES_WS_PROVIDER_MISMATCH_MESSAGE,
        },
      ],
    },
  },
  [ApiProvider.AZURE_ANTHROPIC]: {
    regionalPricing: {
      source:
        'https://platform.claude.com/docs/en/about-claude/pricing#claude-in-microsoft-foundry-pricing',
      multipliers: {
        [InferenceRegion.Global]: '1',
        [InferenceRegion.Us]: '1.1',
      },
    },
    promptCache: CLAUDE_PROMPT_CACHE,
    modelFixtureCoverage: 'sampled',
  },
  [ApiProvider.GOOGLE]: {
    regionalPricing: {
      source: 'https://cloud.google.com/model-garden/pricing',
      multipliers: {
        [InferenceRegion.Global]: '1',
        [InferenceRegion.Us]: '1.1',
        [InferenceRegion.Eu]: '1.1',
        [InferenceRegion.In]: '1.1',
      },
    },
    usesRegistryModelIds: true,
    modelFixtureCoverage: 'sampled',
    // Vertex partner Responses rejects `type: 'custom'` tools with HTTP 400
    // ("`custom` tools are not supported on this endpoint").
    responses: { supportsCustomTools: false },
  },
  [ApiProvider.XAI]: {
    usesRegistryModelIds: true,
    modelFixtureCoverage: 'sampled',
    // Rejects `type: 'custom'` tool declarations with HTTP 422 ("unknown
    // variant `custom`, expected one of `function`, ..."); the fixture
    // grok-4.7.script-basic.xai records the function wire it accepts.
    responses: { supportsCustomTools: false },
  },
  [ApiProvider.MISTRAL]: {
    regionalPricing: {
      source: 'https://docs.mistral.ai/inference/regional-inference',
      multipliers: {
        [InferenceRegion.Global]: '1',
        [InferenceRegion.Eu]: '1.1',
        [InferenceRegion.Us]: '1.1',
      },
    },
    modelFixtureCoverage: 'sampled',
    customEndpointDomains: ['mistral.ai'],
    chatCompletions: {
      request: {
        acceptsReasoning: true,
        reasoningFieldName: ChatCompletionReasoningField.ReasoningContent,
        reasoningReplayFormat: 'mistral-content-parts',
      },
      supports: {
        reasoningHistory: false,
        assistantReasoningReplay: false,
        // Rejects unknown request fields with 422 since 2024-01-11
        // (https://docs.mistral.ai/getting-started/changelog/).
        thinkingBudget: false,
      },
    },
  },
  [ApiProvider.FIREWORKS]: {
    regionalPricing: {
      source: 'https://docs.fireworks.ai/serverless/pricing',
      // Only selected models have verified US-only offerings and prices.
      // Their 1.5x premium is explicit on those model/provider entries.
      multipliers: { [InferenceRegion.Global]: '1' },
    },
    modelFixtureCoverage: 'sampled',
    // Fireworks serves every API host from fireworks.ai: the public one and a
    // host per data-residency region (us.api.fireworks.ai; others on request,
    // https://docs.fireworks.ai/accounts/data-residency).
    customEndpointDomains: ['fireworks.ai'],
    chatCompletions: {
      // Its reasoning models take thinking.budget_tokens as the hard cap
      // (https://docs.fireworks.ai/api-reference/post-chatcompletions) and
      // reject it beside reasoning_effort
      // (https://docs.fireworks.ai/guides/reasoning).
      supports: { thinkingBudget: 'instead-of-effort' },
    },
  },
  [ApiProvider.TOGETHER]: {
    modelFixtureCoverage: 'none',
    chatCompletions: {
      request: {
        reasoningFieldName: ChatCompletionReasoningField.ReasoningContent,
      },
      thinking: {
        defaultMode: 'forced-on',
        optInParam: { type: 'reasoning', key: 'enabled' },
      },
      supports: {
        reasoningHistory: false,
      },
    },
  },
  [ApiProvider.BASETEN]: {
    regionalPricing: {
      source: 'https://www.baseten.co/pricing',
      // Shared-endpoint prices do not establish restricted-region contract rates.
      multipliers: { [InferenceRegion.Global]: '1' },
    },
    modelFixtureCoverage: 'sampled',
    chatCompletions: {
      thinking: {
        defaultMode: 'forced-on',
        optInParam: {
          type: 'chat_template_args',
          key: 'enable_thinking',
        },
      },
      reasoningEffort: {
        coercions: [
          {
            from: [ReasoningEffort.Off, ReasoningEffort.None],
            to: ReasoningEffort.Low,
          },
        ],
      },
      supports: {
        reasoningHistory: false,
      },
    },
  },
  // Anthropic cache reuse on Snowflake is a policy choice, not measured behavior.
  [ApiProvider.SNOWFLAKE]: {
    promptCache: {
      [ModelProvider.ANTHROPIC]: {
        defaultTtl: { ttl: '5m', ms: 5 * 60_000 },
        crossSession: true,
      },
    },
    modelFixtureCoverage: 'per-model-region',
  },
  [ApiProvider.DATABRICKS]: {
    modelFixtureCoverage: 'per-model-region',
    // Workspace hosts: <workspace>.cloud.databricks.com (AWS, GCP) and
    // adb-<id>.<n>.azuredatabricks.net (Azure).
    customEndpointDomains: ['databricks.com', 'azuredatabricks.net'],
    chatCompletions: {
      supports: {
        reasoningHistory: false,
      },
    },
    responses: {
      unsupportedRequestFields: ['background', 'previous_response_id', 'store'],
    },
  },
} as const satisfies Record<ApiProvider, InferenceProviderConfig>;
