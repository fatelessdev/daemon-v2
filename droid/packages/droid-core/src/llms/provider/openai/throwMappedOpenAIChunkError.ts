import {
  LLMInvalidRequestError,
  LLMThrottlingError,
  LLMInternalError,
  LLMOverloadedError,
  LLMUnknownError,
  LLMContentModerationError,
  isContentModerationCode,
  isContentModerationMessage,
} from '../../errors';
import { OpenAI } from '../../openai-reexport';

export function throwMappedOpenAIChunkError(
  errorChunk: OpenAI.Responses.ResponseErrorEvent
): never {
  const errorMessage = `OpenAI Error: ${errorChunk.message}${errorChunk.param ? ` (param: ${errorChunk.param})` : ''}`;

  if (
    isContentModerationCode(errorChunk.code) ||
    isContentModerationMessage(errorChunk.message)
  ) {
    throw new LLMContentModerationError({ cause: errorChunk });
  }

  switch (errorChunk.code) {
    case '401':
      throw new LLMInvalidRequestError({
        message: errorMessage,
        cause: errorChunk,
      });

    case '403':
      throw new LLMInvalidRequestError({
        message: errorMessage,
        cause: errorChunk,
      });

    case '429':
      throw new LLMThrottlingError({
        message: errorMessage,
        cause: errorChunk,
      });

    case '500':
      throw new LLMInternalError({
        cause: errorChunk,
      });

    case '503':
      throw new LLMOverloadedError({
        cause: errorChunk,
      });

    default:
      throw new LLMUnknownError({
        cause: errorChunk,
      });
  }
}
