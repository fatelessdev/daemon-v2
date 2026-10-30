import { LanguageModelFinishReason } from '../../../streaming/enums';

import type { LLMStopDetails } from '../../client/types';
import type { FinishReason, GenerateContentResponse } from '@google/genai';

/**
 * Maps Google Gemini finish reasons to our internal LanguageModelFinishReason enum
 *
 * @param finishReason The finish reason returned by Google Gemini API
 * @param hasToolCalls Whether the response contains tool calls
 * @returns The mapped LanguageModelFinishReason
 */
function mapGeminiFinishReason(
  finishReason: FinishReason | null | undefined,
  hasToolCalls = false
): LanguageModelFinishReason {
  if (hasToolCalls) {
    return LanguageModelFinishReason.ToolCalls;
  }
  switch (finishReason) {
    // https://cloud.google.com/python/docs/reference/aiplatform/latest/google.cloud.aiplatform_v1.types.Candidate.FinishReason
    case 'STOP':
      return LanguageModelFinishReason.Stop;
    case 'MAX_TOKENS':
      return LanguageModelFinishReason.Length;
    case 'BLOCKLIST':
    case 'SAFETY':
    case 'RECITATION':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
    case 'IMAGE_SAFETY':
    case 'IMAGE_PROHIBITED_CONTENT':
      return LanguageModelFinishReason.ContentFilter;
    case 'MALFORMED_FUNCTION_CALL':
      return LanguageModelFinishReason.Error;
    case 'FINISH_REASON_UNSPECIFIED':
    case 'OTHER':
    default:
      return LanguageModelFinishReason.Unknown;
  }
}

/** Stop reason/details a Gemini finish reason resolves to for streaming state. */
interface GeminiFinishState {
  stopReason?: LanguageModelFinishReason;
  stopDetails?: LLMStopDetails;
}

/**
 * Resolves the stop state to apply when a Gemini candidate reports a finish
 * reason. Empty NO_IMAGE streams resolve to no stop reason so
 * `isEmptyResponseError` classifies them as retryable empty responses rather
 * than an intentional empty turn; content-filter stops preserve the raw
 * finish reason (e.g. IMAGE_PROHIBITED_CONTENT vs SAFETY) as the refusal
 * category on the eventual moderation error.
 */
export function resolveGeminiFinishState(
  finishReason: FinishReason,
  {
    hasStreamedContent,
    hasToolCalls,
  }: { hasStreamedContent: boolean; hasToolCalls: boolean }
): GeminiFinishState {
  if (finishReason === 'NO_IMAGE' && !hasStreamedContent) {
    return {};
  }
  const stopReason = mapGeminiFinishReason(finishReason, hasToolCalls);
  if (stopReason === LanguageModelFinishReason.ContentFilter) {
    return {
      stopReason,
      stopDetails: { type: 'finish_reason', category: finishReason },
    };
  }
  return { stopReason };
}

/**
 * Resolves prompt-level content blocks. Gemini reports prompts refused before
 * generation via `promptFeedback.blockReason` with no candidates, so without
 * this the stream would surface as a retryable empty response instead of a
 * moderation error.
 */
export function resolveGeminiPromptFeedbackState(
  promptFeedback: GenerateContentResponse['promptFeedback']
): GeminiFinishState | undefined {
  const blockReason = promptFeedback?.blockReason;
  if (!blockReason || blockReason === 'BLOCKED_REASON_UNSPECIFIED') {
    return undefined;
  }
  return {
    stopReason: LanguageModelFinishReason.ContentFilter,
    stopDetails: {
      type: 'prompt_feedback',
      category: blockReason,
      ...(promptFeedback?.blockReasonMessage
        ? { explanation: promptFeedback.blockReasonMessage }
        : {}),
    },
  };
}
