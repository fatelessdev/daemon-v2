import {
  ApiProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';

import { mapToOpenAIEffort } from './reasoning';

import type { ProviderThinkingBudget } from '../provider-registry/types';
import type { ChatCompletionRequestParamsBuilder } from '../types';

type ChatCompletionsReasoningEffort = ReturnType<typeof mapToOpenAIEffort>;

type ChatCompletionsReasoningRequestConfig = {
  reasoning_effort?: ChatCompletionsReasoningEffort;
  thinking?: {
    type: 'enabled';
    budget_tokens: number;
  };
} & Record<string, unknown>;

export function buildChatCompletionsReasoningRequestConfig(params: {
  apiProvider?: ApiProvider | null;
  reasoningEffort: ReasoningEffort;
  supportedEfforts: readonly ReasoningEffort[];
  thinkingEnabled?: boolean;
  thinkingTokens?: number;
  buildRequestParams?: ChatCompletionRequestParamsBuilder;
  emitGenericReasoningEffort?: boolean;
  /** How the endpoint takes the budget; omitted sends it beside the effort. */
  thinkingBudget?: ProviderThinkingBudget;
}): {
  requestConfig: ChatCompletionsReasoningRequestConfig;
  shouldLogUnsupportedEffort: boolean;
} {
  const {
    apiProvider,
    reasoningEffort,
    supportedEfforts,
    thinkingEnabled,
    thinkingTokens,
    buildRequestParams,
    emitGenericReasoningEffort = true,
    thinkingBudget,
  } = params;

  const requestConfig: ChatCompletionsReasoningRequestConfig = {};

  if (thinkingEnabled && thinkingTokens) {
    if (thinkingBudget !== 'instead-of-effort') {
      requestConfig.reasoning_effort = 'high';
    }
    if (thinkingBudget !== false) {
      // Claude and Fireworks reject budgets under 1,024 tokens.
      requestConfig.thinking = {
        type: 'enabled',
        budget_tokens: Math.max(thinkingTokens, 1024),
      };
    }
    return {
      requestConfig,
      shouldLogUnsupportedEffort: false,
    };
  }

  if (reasoningEffort === ReasoningEffort.None) {
    if (buildRequestParams) {
      Object.assign(
        requestConfig,
        buildRequestParams({ effort: reasoningEffort, apiProvider })
      );
    }
    return {
      requestConfig,
      shouldLogUnsupportedEffort: false,
    };
  }

  if (reasoningEffort === ReasoningEffort.Dynamic) {
    return {
      requestConfig,
      shouldLogUnsupportedEffort: false,
    };
  }

  if (!supportedEfforts.includes(reasoningEffort)) {
    return {
      requestConfig,
      shouldLogUnsupportedEffort: true,
    };
  }

  if (buildRequestParams) {
    Object.assign(
      requestConfig,
      buildRequestParams({ effort: reasoningEffort, apiProvider })
    );
    return {
      requestConfig,
      shouldLogUnsupportedEffort: false,
    };
  }

  if (emitGenericReasoningEffort && reasoningEffort !== ReasoningEffort.Off) {
    requestConfig.reasoning_effort = mapToOpenAIEffort(reasoningEffort);
  }

  return {
    requestConfig,
    shouldLogUnsupportedEffort: false,
  };
}
