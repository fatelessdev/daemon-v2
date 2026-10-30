import {
  ApiProvider,
  ChatCompletionReasoningField,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import { logWarn } from '@factory/logging';

import { buildChatCompletionsReasoningRequestConfig } from './buildChatCompletionsReasoningRequestConfig';
import {
  clampMaxTokensAboveThinkingBudget,
  mapToOpenAIEffort,
} from './reasoning';
import { assertNever } from '../../errors';
import {
  coerceProviderReasoningEffort,
  getProviderThinkingOptInParam,
  resolveProviderReasoningEffortValue,
  shouldOmitDisabledReasoningParams,
  supportsProviderReasoningHistory,
} from '../provider-registry';

import type {
  ChatCompletionRequestConfig,
  ChatCompletionRequestParamsBuilder,
  LLMModelConfig,
} from '../types';
import type { CustomModel } from '@factory/common/settings';

type ChatCompletionsReasoningRequestConfig = ReturnType<
  typeof buildChatCompletionsReasoningRequestConfig
>['requestConfig'];

interface ChatCompletionsProviderParams {
  chat_template_args?: { enable_thinking: boolean };
  reasoning?: { enabled: boolean };
}

export function hasReasoningEnabled(
  reasoningEffort?: ReasoningEffort
): boolean {
  if (!reasoningEffort) return false;
  return (
    reasoningEffort !== ReasoningEffort.Off &&
    reasoningEffort !== ReasoningEffort.None
  );
}

export function resolveChatCompletionsProviderReasoningEffort({
  apiProvider,
  config,
  reasoningEffort,
}: {
  apiProvider: ApiProvider | null | undefined;
  config?: Pick<LLMModelConfig, 'apiProviderConfig'>;
  reasoningEffort: ReasoningEffort;
}): ReasoningEffort {
  return coerceProviderReasoningEffort({
    apiProvider,
    modelConfig: config,
    reasoningEffort,
  });
}

/**
 * Provider-level extras merged into the OpenAI-compatible Chat Completions
 * request body.
 */
export function chatCompletionsProviderParams({
  apiProvider,
  customModelThinkingEnabled = false,
  supportsThinkingToggle = false,
  reasoningEffort,
  modelConfig,
}: {
  apiProvider: ApiProvider | null | undefined;
  customModelThinkingEnabled?: boolean;
  supportsThinkingToggle?: boolean;
  reasoningEffort: ReasoningEffort;
  modelConfig?: Pick<LLMModelConfig, 'apiProviderConfig'>;
}): ChatCompletionsProviderParams | undefined {
  const enableThinking =
    customModelThinkingEnabled || hasReasoningEnabled(reasoningEffort);
  const optInParam = getProviderThinkingOptInParam({
    apiProvider,
    modelConfig,
    forCustomModel: customModelThinkingEnabled,
  });

  if (!optInParam || (!enableThinking && !supportsThinkingToggle)) {
    return undefined;
  }

  switch (optInParam.type) {
    case 'chat_template_args':
      return {
        chat_template_args: { [optInParam.key]: enableThinking },
      };
    case 'reasoning':
      return { reasoning: { [optInParam.key]: enableThinking } };
    default:
      return assertNever(optInParam);
  }
}

export function resolveChatCompletionsReasoningRequestConfig({
  apiProvider,
  customModel,
  customModelSupportedEfforts,
  config,
  reasoningEffort,
  model,
}: {
  apiProvider?: ApiProvider | null;
  customModel?: Pick<
    CustomModel,
    'enableThinking' | 'thinkingMaxTokens' | 'reasoningEffort' | 'model'
  > | null;
  customModelSupportedEfforts?: readonly ReasoningEffort[];
  config?: Pick<LLMModelConfig, 'apiProviderConfig' | 'reasoningEffort'>;
  reasoningEffort: ReasoningEffort;
  model: string;
}): ChatCompletionsReasoningRequestConfig {
  if (
    shouldOmitDisabledReasoningParams({
      apiProvider,
      modelConfig: config,
      reasoningEffort,
    })
  ) {
    return {};
  }

  const providerModelConfig = apiProvider
    ? config?.apiProviderConfig?.[apiProvider]?.chatCompletions
    : undefined;
  const supportedEfforts = customModel
    ? (customModelSupportedEfforts ?? [ReasoningEffort.None])
    : (providerModelConfig?.reasoningEffort?.supported ??
      config?.reasoningEffort?.supported ?? [ReasoningEffort.None]);
  const buildRequestParams = providerModelConfig?.buildRequestParams;
  const { requestConfig, shouldLogUnsupportedEffort } =
    buildChatCompletionsReasoningRequestConfig({
      apiProvider,
      reasoningEffort,
      supportedEfforts,
      thinkingEnabled: customModel?.enableThinking ?? false,
      thinkingTokens: customModel?.thinkingMaxTokens,
      buildRequestParams,
      emitGenericReasoningEffort: !!customModel || !config,
    });

  if (shouldLogUnsupportedEffort) {
    logWarn('[LLM] Reasoning effort not supported by model, skipping', {
      modelId: model,
      reasoningEffort,
      // eslint-disable-next-line factory/no-nested-log-metadata -- supported reasoning-effort list consumed as a unit
      value: { supportedEfforts },
    });
  }

  return requestConfig;
}

/**
 * Bound the final Chat Completions cap aliases and passthrough thinking after
 * all request options have been merged.
 */
export function configureChatCompletionsOutputBudget({
  params,
  ceiling: maxOutputTokens = Number.POSITIVE_INFINITY,
  configuredMaxOutput,
}: {
  params: Record<string, unknown>;
  ceiling: number | undefined;
  configuredMaxOutput: number | undefined;
}): void {
  if (
    params.max_tokens == null &&
    typeof params.max_completion_tokens !== 'number' &&
    configuredMaxOutput !== undefined
  ) {
    params.max_tokens = configuredMaxOutput;
  }
  for (const key of ['max_tokens', 'max_completion_tokens']) {
    if (typeof params[key] === 'number') {
      params[key] = Math.min(params[key], maxOutputTokens);
    }
  }
  const maxTokensKey =
    typeof params.max_completion_tokens === 'number'
      ? 'max_completion_tokens'
      : 'max_tokens';
  const requestedMaxTokens = params[maxTokensKey];
  const otherMaxTokens =
    params[
      maxTokensKey === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens'
    ];
  const thinking = params.thinking;
  if (
    typeof requestedMaxTokens === 'number' &&
    thinking !== null &&
    typeof thinking === 'object' &&
    'type' in thinking &&
    thinking.type === 'enabled' &&
    'budget_tokens' in thinking &&
    typeof thinking.budget_tokens === 'number'
  ) {
    const { budgetTokens, maxTokens } = clampMaxTokensAboveThinkingBudget({
      budgetTokens: thinking.budget_tokens,
      requestedMaxTokens,
      ceiling: Math.min(
        maxOutputTokens,
        typeof otherMaxTokens === 'number'
          ? otherMaxTokens
          : Number.POSITIVE_INFINITY
      ),
    });
    params[maxTokensKey] = maxTokens;
    params.thinking = { ...thinking, budget_tokens: budgetTokens };
  }
}

type ReasoningHistoryMode = 'interleaved' | 'preserved';
type ReasoningEffortMapper = (
  effort: ReasoningEffort,
  apiProvider?: ApiProvider | null
) => string;

function defaultReasoningEffortMapper(effort: ReasoningEffort): string {
  return effort === ReasoningEffort.Off ? 'none' : mapToOpenAIEffort(effort);
}

function providerReasoningEffortMapper(
  effort: ReasoningEffort,
  apiProvider?: ApiProvider | null
): string {
  if (effort === ReasoningEffort.Off) {
    return ReasoningEffort.None;
  }

  return resolveProviderReasoningEffortValue({
    apiProvider,
    effort,
  });
}

export function reasoningContentReplayConfig(): ChatCompletionRequestConfig {
  return {
    acceptsReasoning: true,
    reasoningFieldName: ChatCompletionReasoningField.ReasoningContent,
  };
}

type ReasoningContentRequestParamsOptions = {
  reasoningHistory?: ReasoningHistoryMode;
  mapReasoningEffort?: ReasoningEffortMapper;
  emitNone?: boolean;
};

function reasoningBodyParams(
  options: ReasoningContentRequestParamsOptions
): ChatCompletionRequestParamsBuilder {
  const {
    reasoningHistory,
    mapReasoningEffort = defaultReasoningEffortMapper,
    emitNone = false,
  } = options;
  return ({ effort, apiProvider }) => {
    if (
      effort === ReasoningEffort.Dynamic ||
      (effort === ReasoningEffort.None && !emitNone)
    ) {
      return {};
    }
    const params: Record<string, unknown> = {
      reasoning_effort: mapReasoningEffort(effort, apiProvider),
    };
    if (
      reasoningHistory &&
      effort !== ReasoningEffort.Off &&
      supportsProviderReasoningHistory(apiProvider)
    ) {
      params.reasoning_history = reasoningHistory;
    }
    return params;
  };
}

export function kimiReasoningReplayConfig({
  toolMessageIncludesName = false,
}: {
  /**
   * Enable for Kimi deployments that reject tool messages whose tool name they
   * cannot resolve. K3 on Fireworks does (CLI-1503); no other Kimi generation
   * has produced that rejection, so they stay on the provider's positional
   * fallback rather than churning their recorded request bodies.
   */
  toolMessageIncludesName?: boolean;
} = {}): ChatCompletionRequestConfig {
  return {
    ...reasoningContentReplayConfig(),
    ...(toolMessageIncludesName ? { toolMessageIncludesName } : {}),
  };
}

export function kimiReasoningBodyParams({
  emitNone = false,
}: {
  emitNone?: boolean;
} = {}): ChatCompletionRequestParamsBuilder {
  return reasoningBodyParams({
    reasoningHistory: 'preserved',
    mapReasoningEffort: providerReasoningEffortMapper,
    emitNone,
  });
}

export function qwenReasoningReplayConfig(): ChatCompletionRequestConfig {
  return reasoningContentReplayConfig();
}

export function qwenReasoningBodyParams(): ChatCompletionRequestParamsBuilder {
  return reasoningBodyParams({
    reasoningHistory: 'preserved',
  });
}

export function minimaxReasoningReplayConfig(): ChatCompletionRequestConfig {
  return reasoningContentReplayConfig();
}

export function minimaxReasoningBodyParams(): ChatCompletionRequestParamsBuilder {
  return reasoningBodyParams({});
}

export function deepSeekReasoningReplayConfig(): ChatCompletionRequestConfig {
  return {
    ...reasoningContentReplayConfig(),
    // DeepSeek V4 thinking mode 400s if any assistant tool-call turn omits
    // reasoning_content on replay, so it must be present on every such turn.
    reasoningRequiredOnReplay: true,
  };
}

export function deepSeekReasoningBodyParams({
  emitNone = false,
}: {
  emitNone?: boolean;
} = {}): ChatCompletionRequestParamsBuilder {
  return reasoningBodyParams({
    reasoningHistory: 'interleaved',
    mapReasoningEffort: providerReasoningEffortMapper,
    emitNone,
  });
}

export function inklingReasoningReplayConfig(): ChatCompletionRequestConfig {
  return reasoningContentReplayConfig();
}

export function inklingReasoningBodyParams(): ChatCompletionRequestParamsBuilder {
  return reasoningBodyParams({
    reasoningHistory: 'preserved',
    mapReasoningEffort: providerReasoningEffortMapper,
  });
}

export function glmReasoningReplayConfig(): ChatCompletionRequestConfig {
  return reasoningContentReplayConfig();
}

export function glmReasoningBodyParams({
  includeReasoningHistory = true,
  emitNone = false,
}: {
  includeReasoningHistory?: boolean;
  emitNone?: boolean;
} = {}): ChatCompletionRequestParamsBuilder {
  return reasoningBodyParams({
    reasoningHistory: includeReasoningHistory ? 'preserved' : undefined,
    mapReasoningEffort: providerReasoningEffortMapper,
    emitNone,
  });
}

export function mistralReasoningReplayConfig(): ChatCompletionRequestConfig {
  return {
    ...reasoningContentReplayConfig(),
    reasoningReplayFormat: 'mistral-content-parts',
  };
}

export function mistralReasoningBodyParams(): ChatCompletionRequestParamsBuilder {
  return reasoningBodyParams({ emitNone: true });
}
