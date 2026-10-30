import { RESPONSES_WS_PROVIDER_MISMATCH_MESSAGE } from '@factory/common/api/llm-proxy';
import {
  ApiProvider,
  ChatCompletionReasoningField,
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';

import type { InferenceProviderConfig } from './types';

export const INFERENCE_PROVIDER_CONFIGS = {
  [ApiProvider.BEDROCK]: { modelFixtureCoverage: 'none' },
  [ApiProvider.ANTHROPIC]: {
    crossSessionPromptCache: [ModelProvider.ANTHROPIC],
    usesRegistryModelIds: true,
    modelFixtureCoverage: 'sampled',
  },
  [ApiProvider.VERTEX_ANTHROPIC]: {
    crossSessionPromptCache: [ModelProvider.ANTHROPIC],
    modelFixtureCoverage: 'sampled',
  },
  [ApiProvider.BEDROCK_ANTHROPIC]: {
    crossSessionPromptCache: [ModelProvider.ANTHROPIC],
    modelFixtureCoverage: 'sampled',
  },
  [ApiProvider.BEDROCK_CONVERSE]: { modelFixtureCoverage: 'none' },
  [ApiProvider.BEDROCK_OPENAI]: {
    // Accepts Responses custom tools: fixture
    // gpt-5.6-sol.script-basic.bedrock_openai.
    modelFixtureCoverage: 'per-model-region',
  },
  [ApiProvider.OPENAI]: {
    usesRegistryModelIds: true,
    modelFixtureCoverage: 'sampled',
    responses: { supportsWebSocket: true },
  },
  [ApiProvider.AZURE_OPENAI]: {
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
    crossSessionPromptCache: [ModelProvider.ANTHROPIC],
    modelFixtureCoverage: 'sampled',
  },
  [ApiProvider.GOOGLE]: {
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
    modelFixtureCoverage: 'sampled',
    chatCompletions: {
      request: {
        acceptsReasoning: true,
        reasoningFieldName: ChatCompletionReasoningField.ReasoningContent,
        reasoningReplayFormat: 'mistral-content-parts',
      },
      supports: {
        reasoningHistory: false,
        assistantReasoningReplay: false,
      },
    },
  },
  [ApiProvider.FIREWORKS]: { modelFixtureCoverage: 'sampled' },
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
    crossSessionPromptCache: [ModelProvider.ANTHROPIC],
    modelFixtureCoverage: 'per-model-region',
  },
  [ApiProvider.DATABRICKS]: {
    modelFixtureCoverage: 'per-model-region',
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
