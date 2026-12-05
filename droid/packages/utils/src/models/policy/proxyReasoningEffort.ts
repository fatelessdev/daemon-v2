import { z } from 'zod';

import {
  ApiProvider,
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';

import {
  configureGeminiRequest,
  getModel,
  parseReasoningEffort,
  resolveModelId,
} from '../../llm';
import { ModelApiEndpoint } from '../../llm/enums';
import {
  configureAnthropicRequest,
  getClaudeReasoningEffort,
  isEffortModel,
} from '../../llm/providers/anthropic';
import {
  resolveChatCompletionsProviderReasoningEffort,
  resolveChatCompletionsReasoningRequestConfig,
} from '../../llm/providers/completions';
import { configureOpenAIRequest } from '../../llm/providers/openai';
import { MODEL_ID_VALUES } from '../constants';

import type { LLMModelConfig } from '../../llm/types';
import type {
  ModelID,
  ThinkingDisplay,
} from '@factory/droid-sdk-core/protocol/llm';

// resolveModelId passes ModelID member names (CLAUDE_OPUS_5_5) through
// unchanged, and those have no registry entry.
export function resolveRegistryModelId(modelId: string): ModelID | undefined {
  const resolvedModelId = resolveModelId(modelId);
  return resolvedModelId !== undefined && MODEL_ID_VALUES.has(resolvedModelId)
    ? resolvedModelId
    : undefined;
}

const anthropicThinkingSchema = z.object({
  type: z.string(),
  budget_tokens: z.number().optional(),
});

const effortConfigSchema = z.object({
  effort: z.string().optional(),
});

// Fable 5.1 cannot turn thinking off, so its Off is adaptive thinking with no
// effort, which would otherwise read as the API default (High). Only the
// thinking type is compared: the send path adds fields such as `display` and
// `block_binding` after the model builds its thinking.
function isModelOffThinking(modelId: string, thinkingType: string): boolean {
  const registryModelId = resolveRegistryModelId(modelId);
  if (registryModelId === undefined) return false;
  const offThinking = getModel(registryModelId).thinking?.(ReasoningEffort.Off);
  return (
    offThinking?.output_config?.effort === undefined &&
    offThinking?.thinking?.type === thinkingType
  );
}

/**
 * Maps an Anthropic request body to a `ReasoningEffort`.
 *
 * Effort models (e.g. Opus 4.5) use `output_config.effort` directly. Other
 * Claude models use the `thinking` parameter, where `enabled` derives effort
 * from the token budget. Unknown thinking types fall through to the budget
 * path, matching the hosted backend's original behavior.
 *
 * `between_tools` is how models that reject `disabled` (Sonnet 5.5) send
 * Off; it carries a provider-required `effort: 'high'` that is not a level
 * the user chose. A body whose thinking is the model's own Off thinking and
 * that names no effort is Off as well.
 */
export function parseAnthropicReasoningEffort(
  body: Record<string, unknown>
): ReasoningEffort {
  const thinking = anthropicThinkingSchema.safeParse(body.thinking);
  if (thinking.success && thinking.data.type === 'between_tools') {
    return ReasoningEffort.Off;
  }
  const thinkingOff = !thinking.success || thinking.data.type === 'disabled';
  const model = z.string().safeParse(body.model);
  if (model.success && isEffortModel(model.data)) {
    const outputConfig = effortConfigSchema.safeParse(body.output_config);
    const effort = parseReasoningEffort(
      outputConfig.success ? outputConfig.data.effort : undefined
    );
    if (effort !== undefined) return effort;
    // Anthropic runs a missing effort at high, but Off sends neither an effort
    // nor thinking, so only thinking requests fall back to the API default.
    return thinkingOff || isModelOffThinking(model.data, thinking.data.type)
      ? ReasoningEffort.Off
      : ReasoningEffort.High;
  }
  if (thinkingOff) {
    return ReasoningEffort.Off;
  }
  return getClaudeReasoningEffort(thinking.data.budget_tokens);
}

const responsesConfigurationUpdateSchema = z.object({
  type: z.literal('configuration_update'),
  reasoning: effortConfigSchema,
});

/**
 * Maps an OpenAI Responses body to the `ReasoningEffort` the turn runs at;
 * missing or malformed yields `None`. A client that changes the level
 * mid-conversation keeps the first level at the top level for the prompt
 * cache and sends the change as a `configuration_update` input item, so
 * the last such item wins. A chained WebSocket turn (`previous_response_id`)
 * carries only the new items, so without a marker of its own it runs at
 * `chainedFrom`, the level of the turn it continues, when the caller knows it.
 */
export function parseResponsesReasoningEffort(
  body: Record<string, unknown>,
  chainedFrom?: ReasoningEffort
): ReasoningEffort {
  const input = Array.isArray(body.input) ? body.input : [];
  const update = input
    .map((item) => responsesConfigurationUpdateSchema.safeParse(item))
    .findLast((item) => item.success && item.data.reasoning.effort);
  if (
    !update?.success &&
    chainedFrom !== undefined &&
    typeof body.previous_response_id === 'string'
  ) {
    return chainedFrom;
  }
  const reasoning = effortConfigSchema.safeParse(body.reasoning);
  const effort = update?.success
    ? update.data.reasoning.effort
    : reasoning.success
      ? reasoning.data.effort
      : undefined;
  return parseReasoningEffort(effort) ?? ReasoningEffort.None;
}

const geminiGenerationConfigSchema = z.object({
  thinkingConfig: z.object({ thinkingLevel: z.string() }),
});

/**
 * Maps a Gemini request body to a `ReasoningEffort` from
 * `generationConfig.thinkingConfig.thinkingLevel`. Missing or malformed
 * fields yield `None`.
 */
export function parseGeminiReasoningEffort(
  body: Record<string, unknown>
): ReasoningEffort {
  const generationConfig = geminiGenerationConfigSchema.safeParse(
    body.generationConfig
  );
  const thinkingLevel = generationConfig.success
    ? generationConfig.data.thinkingConfig.thinkingLevel.toUpperCase()
    : undefined;
  switch (thinkingLevel) {
    case 'XHIGH':
      return ReasoningEffort.ExtraHigh;
    case 'HIGH':
      return ReasoningEffort.High;
    case 'MEDIUM':
      return ReasoningEffort.Medium;
    case 'LOW':
      return ReasoningEffort.Low;
    case 'NONE':
    case 'OFF':
      return ReasoningEffort.Off;
    default:
      return ReasoningEffort.None;
  }
}

/** Maps a Chat Completions body's `reasoning_effort`; missing yields `None`. */
export function parseChatCompletionsReasoningEffort(
  body: Record<string, unknown>
): ReasoningEffort {
  const effort = z.string().safeParse(body.reasoning_effort);
  return (
    parseReasoningEffort(effort.success ? effort.data : undefined) ??
    ReasoningEffort.None
  );
}

function readChatCompletionsEffort(
  model: LLMModelConfig,
  effort: ReasoningEffort,
  apiProvider: ApiProvider | null | undefined
): ReasoningEffort {
  const requestEffort = resolveChatCompletionsProviderReasoningEffort({
    apiProvider,
    config: model,
    reasoningEffort: effort,
  });
  return parseChatCompletionsReasoningEffort(
    resolveChatCompletionsReasoningRequestConfig({
      apiProvider,
      config: model,
      reasoningEffort: requestEffort,
      model: model.id,
    })
  );
}

/**
 * The level the LLM proxy reads from a request a client builds for `effort`
 * on a registry model, through the provider `apiProvider` where the wire
 * depends on it. Each wire is built by the configurator the client's send
 * path calls (`configureAnthropicRequest`, `configureOpenAIRequest`,
 * `configureGeminiRequest`, the Chat Completions reasoning config), so
 * fields added late such as `block_binding` and `display` are included, and
 * read back with the parser the proxies run. This is the level a proxy policy
 * check sees. Undefined for unknown and custom models and for Bedrock
 * Converse, which no proxy parses.
 */
export function getProxyReadReasoningEffort({
  modelId,
  effort,
  apiProvider,
  thinkingDisplay,
}: {
  modelId: string;
  effort: ReasoningEffort;
  apiProvider?: ApiProvider | null;
  thinkingDisplay?: ThinkingDisplay;
}): ReasoningEffort | undefined {
  const registryModelId = resolveRegistryModelId(modelId);
  if (registryModelId === undefined) return undefined;
  const model = getModel(registryModelId);
  const readAnthropic = (): ReasoningEffort => {
    const body: Record<string, unknown> = { model: model.id, messages: [] };
    configureAnthropicRequest({
      model,
      reasoningEffort: effort,
      apiProvider: apiProvider ?? undefined,
      conversationHistory: [],
      baseParams: body,
      baseHeaders: {},
      thinkingDisplay,
    });
    return parseAnthropicReasoningEffort(body);
  };
  const readResponses = (): ReasoningEffort =>
    parseResponsesReasoningEffort({
      ...configureOpenAIRequest({
        modelId: model.id,
        effectiveModelId: registryModelId,
        reasoningEffort: effort,
        sessionId: '',
        apiProvider: apiProvider ?? ApiProvider.OPENAI,
      }).requestParams,
    });
  // Mirrors the transport a client picks for a registry model.
  switch (model.provider) {
    case ModelProvider.ANTHROPIC:
      return readAnthropic();
    case ModelProvider.OPENAI:
    case ModelProvider.XAI:
      return readResponses();
    case ModelProvider.GOOGLE:
      return parseGeminiReasoningEffort({
        generationConfig: configureGeminiRequest({
          modelId: registryModelId,
          reasoningEffort: effort,
        }).generationConfig,
      });
    case ModelProvider.GENERIC_CHAT_COMPLETION_API:
      return readChatCompletionsEffort(model, effort, apiProvider);
    case ModelProvider.FACTORY:
      if (model.apiModelProvider === ModelProvider.ANTHROPIC) {
        return readAnthropic();
      }
      return model.apiEndpoint === ModelApiEndpoint.Responses
        ? readResponses()
        : readChatCompletionsEffort(model, effort, apiProvider);
    case ModelProvider.BEDROCK_CONVERSE:
      return undefined;
    default:
      return model.provider satisfies never;
  }
}

/**
 * The levels the proxy reads for `effort` on each provider that serves the
 * model (the provider-independent wire when it lists none).
 */
export function getProxyReadReasoningEfforts(
  modelId: string,
  effort: ReasoningEffort
): ReasoningEffort[] {
  const registryModelId = resolveRegistryModelId(modelId);
  if (registryModelId === undefined) return [];
  const { apiProviders } = getModel(registryModelId);
  const providers = apiProviders.length > 0 ? apiProviders : [undefined];
  return [
    ...new Set(
      providers.flatMap(
        (apiProvider) =>
          getProxyReadReasoningEffort({ modelId, effort, apiProvider }) ?? []
      )
    ),
  ];
}
