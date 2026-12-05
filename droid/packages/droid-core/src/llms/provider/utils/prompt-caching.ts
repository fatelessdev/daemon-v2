import { logInfo, logWarn } from '@factory/logging';
import {
  getRequestPromptCacheTtl,
  providerSupportsCrossSessionPromptCache,
} from '@factory/utils/llm';

import { PromptCachingTokenUsage } from './types';

import type {
  ModelContext,
  SendMessagePlatform,
  StreamingResult,
} from '../../client/types';
import type { CacheLabel } from '@factory/droid-sdk-core/protocol/sessionV2';

/** Bind ownership before dispatch, but record only completed managed cache activity. */
export function createRoutingActivityRecorder(
  createRecorder: SendMessagePlatform['createProviderRoutingCacheActivityRecorder']
) {
  const record = createRecorder?.();
  return ({
    modelContext,
    startedAt,
    systemMessage,
    result,
  }: {
    modelContext: Pick<
      ModelContext,
      'model' | 'customModel' | 'provider' | 'apiModelProvider'
    >;
    startedAt: number;
    systemMessage: readonly CacheLabel[];
    result: Pick<StreamingResult, 'wasAborted' | 'usedApiProvider' | 'usage'>;
  }): void => {
    const wireProvider = modelContext.apiModelProvider ?? modelContext.provider;
    if (
      !record ||
      result.wasAborted ||
      modelContext.customModel ||
      !result.usedApiProvider ||
      !providerSupportsCrossSessionPromptCache(
        result.usedApiProvider,
        wireProvider
      ) ||
      !(
        (result.usage.cacheReadInputTokens ?? 0) > 0 ||
        (result.usage.cacheCreationInputTokens ?? 0) > 0
      )
    )
      return;
    try {
      const ttl = getRequestPromptCacheTtl(
        result.usedApiProvider,
        wireProvider,
        systemMessage
      );
      if (!ttl) return;
      record({
        modelId: modelContext.model,
        apiProvider: result.usedApiProvider,
        startedAt,
        selectedTtl: ttl.ttl,
      });
    } catch (error) {
      // Affinity persistence must not turn a completed response into a retry.
      logWarn('[LLM] Failed to record routing cache activity', {
        cause: error,
      });
    }
  };
}

export function buildPromptCachingLogMetadata({
  apiProvider,
  modelId,
  cachedTokensRead,
  cachedTokensWritten,
  newInputTokens,
  totalInputTokens,
  outputTokens,
  reasoningTokens,
  clientType,
  upstreamRequestId,
  upstreamResponseId,
}: PromptCachingTokenUsage) {
  return {
    apiProvider,
    modelId,
    cachedTokensRead,
    cachedTokensWritten,
    newInputTokens,
    totalInputTokens,
    outputTokens,
    reasoningTokens,
    clientType,
    // Correlation ids ride on this existing per-success line rather than a
    // new one; they are provider-generated and never user content.
    ...(upstreamRequestId ? { upstreamRequestId } : {}),
    ...(upstreamResponseId ? { upstreamResponseId } : {}),
  };
}

export function logPromptCachingTokenUsage(
  tokenUsage: PromptCachingTokenUsage
): void {
  const {
    cachedTokensRead,
    cachedTokensWritten,
    newInputTokens,
    totalInputTokens,
    outputTokens,
    reasoningTokens,
    clientType,
    langfuseTracer,
  } = tokenUsage;
  try {
    langfuseTracer?.updateLLMGeneration?.({
      metadata: {
        cachedTokensRead,
        cachedTokensWritten,
        newInputTokens,
        totalInputTokens,
        outputTokens,
        reasoningTokens,
        clientType,
      },
    });
    logInfo('[Prompt-Caching]', buildPromptCachingLogMetadata(tokenUsage));
  } catch (error) {
    logWarn('[Prompt-Caching] Failed to log prompt caching token usage', {
      error,
    });
  }
}
