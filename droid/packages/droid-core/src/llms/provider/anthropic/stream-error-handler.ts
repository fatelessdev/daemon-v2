import Anthropic from '@anthropic-ai/sdk';

import { classifyAnthropicError } from './classifyAnthropicError';
import { StreamErrorBodySchema } from './schemas';
import {
  extractHttpStatus,
  LLMError,
  mapStreamReaderError,
} from '../../errors';

const MODEL_NOT_FOUND_MESSAGE =
  'Requested model was not found on the API provider';

/**
 * The SDK raises an SSE `error` event as a status-less APIError carrying the
 * payload's `error.type`; HTTP errors keep their status.
 */
export function isAnthropicStreamErrorEvent(
  err: unknown
): err is InstanceType<typeof Anthropic.APIError> & { type: string } {
  return (
    err instanceof Anthropic.APIError &&
    err.status === undefined &&
    typeof err.type === 'string'
  );
}

/**
 * Maps raw reader errors from Anthropic streams to appropriate LLM error classes.
 *
 * Delegates common stream-level errors (SyntaxError from truncated SSE,
 * network resets, premature close) to the shared {@link mapStreamReaderError},
 * then layers on Anthropic-specific classification for SSE error events.
 */
export function mapAnthropicReaderError(err: unknown): Error {
  // 1. Handle common stream-level errors (SyntaxError, network, premature close)
  const mapped = mapStreamReaderError(err);
  if (mapped instanceof LLMError) return mapped;

  // 2. Hard 404s thrown by `messages.create()` (Anthropic.APIError carries
  // the parsed body on `.error`): the provider that served the request
  // cannot serve this model. Classify through the shared classifier so the
  // upstream body and provider resource identifiers never become the
  // user-visible message, while the preserved cause keeps status-based
  // predicates (provider rotation) and internal diagnostics working.
  if (extractHttpStatus(mapped) === 404) {
    return classifyAnthropicError(
      {
        type: 'not_found_error',
        message: MODEL_NOT_FOUND_MESSAGE,
      },
      { cause: err }
    );
  }

  // 3. SSE `error` events; HTTP errors keep their status-based handling.
  if (isAnthropicStreamErrorEvent(mapped)) {
    const message =
      StreamErrorBodySchema.safeParse(mapped.error).data?.error.message ??
      mapped.message;
    return classifyAnthropicError(
      { type: mapped.type, message },
      { cause: err }
    );
  }

  // 4. Return the (unclassified) error as-is
  return mapped;
}
