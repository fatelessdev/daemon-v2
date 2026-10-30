import { logWarn } from '@factory/logging';

import {
  LLMUnknownError,
  LLMThrottlingError,
  LLMStreamError,
  LLMInternalError,
  LLMInvalidResponseDataError,
  LLMInvalidRequestError,
  LLMContextLengthExceededError,
  LLMRequestTooLargeError,
  LLMTextFieldsTooLargeError,
  LLMNetworkError,
  extractHttpStatus,
  isContextLimitError,
} from '../../errors';
import {
  INVALID_REQUEST_MESSAGE,
  LLM_THROTTLING_ERROR_MESSAGE,
} from '../../errors/constants';

/**
 * Parses a duration string (e.g., "34.074824224s", "60s", "900ms") and returns the time in milliseconds.
 * Mirrors the Gemini CLI's parseDurationInSeconds but returns ms directly.
 */
function parseDurationMs(duration: string): number | undefined {
  if (duration.endsWith('ms')) {
    const ms = parseFloat(duration.slice(0, -2));
    return Number.isNaN(ms) ? undefined : ms;
  }
  if (duration.endsWith('s')) {
    const seconds = parseFloat(duration.slice(0, -1));
    return Number.isNaN(seconds) ? undefined : seconds * 1000;
  }
  return undefined;
}

/**
 * Extracts a server-suggested retry delay from a Google API error.
 * Checks two sources (same approach as Gemini CLI):
 * 1. RetryInfo in error details: {"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": "40s"}
 * 2. Inline message pattern: "Please retry in 54.887755558s"
 */
function extractRetryDelayMs(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;

  // Check structured error details for RetryInfo
  const errorObj = error as Record<string, unknown>;
  const details =
    errorObj.details ??
    (errorObj.error as Record<string, unknown> | undefined)?.details;
  if (Array.isArray(details)) {
    for (const detail of details) {
      if (
        detail &&
        typeof detail === 'object' &&
        '@type' in detail &&
        typeof detail['@type'] === 'string' &&
        detail['@type'].includes('RetryInfo') &&
        'retryDelay' in detail &&
        typeof detail.retryDelay === 'string'
      ) {
        const ms = parseDurationMs(detail.retryDelay);
        if (ms !== undefined) return ms;
      }
    }
  }

  // Fallback: parse "Please retry in Xs" from error message
  const message =
    typeof errorObj.message === 'string'
      ? errorObj.message
      : typeof (errorObj.error as Record<string, unknown> | undefined)
            ?.message === 'string'
        ? ((errorObj.error as Record<string, unknown>).message as string)
        : undefined;
  if (message) {
    const match = message.match(/Please retry in ([0-9.]+(?:ms|s))/);
    if (match?.[1]) {
      return parseDurationMs(match[1]);
    }
  }

  return undefined;
}

/**
 * Gemini can answer HTTP 200 and still end the SSE stream with a bare
 * `{ error: { code, status, message } }` envelope. Same test `@google/genai`
 * applies in its own stream reader: an `error` member with an HTTP code.
 */
export function isGeminiErrorEnvelope(
  chunk: unknown
): chunk is { error: { code: number } } {
  if (typeof chunk !== 'object' || chunk === null || !('error' in chunk)) {
    return false;
  }
  const code = (chunk.error as { code?: unknown } | null)?.code;
  return typeof code === 'number' && code >= 400 && code < 600;
}

/**
 * Maps Google Gemini errors to our custom LLM error types. Inputs are the
 * parsed REST error body (or a synthesized `{ status, message }`) from the
 * Gemini proxy fetch, plus anything already thrown as an LLM error.
 */
export function mapGoogleError(
  error: unknown
):
  | LLMContextLengthExceededError
  | LLMRequestTooLargeError
  | LLMTextFieldsTooLargeError
  | LLMThrottlingError
  | LLMInvalidResponseDataError
  | LLMInvalidRequestError
  | LLMStreamError
  | LLMInternalError
  | LLMUnknownError {
  // Provider prose can echo prompt-derived text; keep only the identity.
  logWarn('[LLM] Gemini response error', {
    errorName: error instanceof Error ? error.name : undefined,
    statusCode:
      extractHttpStatus(error) ??
      (isGeminiErrorEnvelope(error) ? error.error.code : undefined),
  });

  // If it's already one of our error types, return it directly
  if (
    error instanceof LLMContextLengthExceededError ||
    error instanceof LLMRequestTooLargeError ||
    error instanceof LLMTextFieldsTooLargeError ||
    error instanceof LLMThrottlingError ||
    error instanceof LLMInvalidResponseDataError ||
    error instanceof LLMInvalidRequestError ||
    error instanceof LLMStreamError ||
    error instanceof LLMUnknownError ||
    error instanceof LLMInternalError
  ) {
    return error;
  }

  // Extract server-suggested retry delay from structured error details
  const retryAfterMs = extractRetryDelayMs(error);

  // Extract useful information regardless of error type
  let errorMessage = '';
  let statusCode: number | null = null;

  // Try to get the error message and status
  if (error instanceof Error) {
    errorMessage = error.message;

    // Try to extract status code from error message using regex
    // Matches patterns like "[500 Internal Server Error]"
    const statusMatch = errorMessage.match(/\[(\d+)\s+[^\]]+\]/);
    if (statusMatch) {
      statusCode = Number(statusMatch[1]);
    }

    if (
      errorMessage.includes('Input too long') ||
      errorMessage.includes('Prompt is too long') ||
      errorMessage.includes('exceed context limit') ||
      errorMessage.includes('exceeds the maximum number of tokens')
    ) {
      return new LLMContextLengthExceededError();
    }

    if (
      errorMessage.includes('Request contains text fields that are too large')
    ) {
      return new LLMTextFieldsTooLargeError();
    }

    if (
      errorMessage.includes('Resource exhausted') ||
      errorMessage.includes('quota exceeded') ||
      errorMessage.includes('rate limit')
    ) {
      return new LLMThrottlingError({
        message: LLM_THROTTLING_ERROR_MESSAGE,
        retryAfterMs,
      }).withLocalDiagnosticMessage(errorMessage);
    }

    if (
      errorMessage.includes('Invalid argument') ||
      errorMessage.includes('Bad request') ||
      errorMessage.includes('malformed request') ||
      errorMessage.includes('invalid parameter')
    ) {
      return new LLMInvalidRequestError({
        message: INVALID_REQUEST_MESSAGE,
      }).withLocalDiagnosticMessage(errorMessage);
    }
  }

  // Handle plain objects with error-like properties
  if (typeof error === 'object' && error !== null) {
    const nestedError =
      'error' in error &&
      typeof error.error === 'object' &&
      error.error !== null
        ? error.error
        : undefined;

    // Try to get status from object properties
    if (statusCode === null && 'status' in error) {
      const parsedStatus = Number(error.status);
      if (Number.isFinite(parsedStatus)) {
        statusCode = parsedStatus;
      }
    }
    if (statusCode === null && nestedError && 'code' in nestedError) {
      const parsedCode = Number(nestedError.code);
      if (Number.isFinite(parsedCode)) {
        statusCode = parsedCode;
      }
    }

    // Try to get message from various possible locations
    if ('message' in error && typeof error.message === 'string') {
      errorMessage = error.message;
    } else if (nestedError && 'message' in nestedError) {
      errorMessage = String(nestedError.message);
    }
  }

  switch (statusCode) {
    case 400:
    case 401:
    case 402:
      return new LLMInvalidRequestError({
        message: INVALID_REQUEST_MESSAGE,
      }).withLocalDiagnosticMessage(errorMessage);
    case 403:
    case 429:
    case 503:
      return new LLMThrottlingError({
        message: LLM_THROTTLING_ERROR_MESSAGE,
        retryAfterMs,
      }).withLocalDiagnosticMessage(errorMessage);
    case 404:
      return new LLMInvalidResponseDataError();
    case 413:
      return isContextLimitError(error)
        ? new LLMContextLengthExceededError()
        : new LLMRequestTooLargeError();
    case 500:
      // Context length errors often come as 500 errors
      if (
        errorMessage.includes('Input too long') ||
        errorMessage.includes('Prompt is too long') ||
        errorMessage.includes('exceed context limit') ||
        errorMessage.includes('exceeds the maximum number of tokens')
      ) {
        return new LLMContextLengthExceededError();
      }
      return new LLMInternalError();
    case 504:
      return new LLMNetworkError().withLocalDiagnosticMessage(errorMessage);
    default:
      break;
  }

  return new LLMUnknownError();
}
