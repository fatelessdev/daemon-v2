import { classifyLlmFailureReason, LLMError } from '../../errors';
import {
  mapOpenAIResponseFailedChunkToLLMError,
  mapOpenAIResponsesErrorEventToLLMError,
} from './openai-error-mappers';

import type { ChatFailureReason } from '../../../core/enums';

export function throwMappedOpenAIResponseFailedChunkError(
  chunk: unknown
): never {
  throw mapOpenAIResponseFailedChunkToLLMError(chunk);
}

export function throwMappedOpenAIResponsesErrorEvent(chunk: unknown): never {
  throw mapOpenAIResponsesErrorEventToLLMError(chunk);
}

export function mapOpenAIResponseFailedChunkToFailure(chunk: unknown): {
  error: LLMError;
  reason: ChatFailureReason;
} {
  const error = mapOpenAIResponseFailedChunkToLLMError(chunk);
  return {
    error,
    reason: classifyLlmFailureReason(error),
  };
}

/**
 * Map WebSocket error events (top-level error events, not response.failed)
 * to a failure record. Used by bridge.ts to classify upstream error events
 * instead of throwing a bare MetaError that derives to reason=unknown.
 */
export function mapOpenAIResponsesErrorEventToFailure(chunk: unknown): {
  error: LLMError;
  reason: ChatFailureReason;
} {
  const error = mapOpenAIResponsesErrorEventToLLMError(chunk);
  return {
    error,
    reason: classifyLlmFailureReason(error),
  };
}
