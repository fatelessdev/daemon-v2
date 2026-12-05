import { PROXY_CONTENT_POLICY_CODE } from '@factory/common/api/llm-proxy';
import { logWarn } from '@factory/logging';
import { FetchError } from '@factory/logging/errors';

import { LlmFailureDetail, NetworkFailureCause } from '../../../core/enums';
import {
  LLMError,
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
  classifyLlmFailureFacts,
  extractHttpStatus,
  getReasoningEffortPolicyRejectionMessage,
  isContextLimitError,
  isProxyGateForbiddenError,
  isProxyInvalidModelError,
} from '../../errors';
import {
  INVALID_REQUEST_MESSAGE,
  LLM_THROTTLING_ERROR_MESSAGE,
  MODEL_NOT_FOUND_MESSAGE,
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

function isContextLengthMessage(message: string): boolean {
  return (
    message.includes('Input too long') ||
    message.includes('Prompt is too long') ||
    message.includes('exceed context limit') ||
    message.includes('exceeds the maximum number of tokens')
  );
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
 * Gemini proxy fetch, or a stream error envelope, plus anything already
 * thrown as an LLM error. `viaFactoryProxy` marks the managed route;
 * `headers` are the HTTP response headers, which envelopes do not have.
 */
export function mapGoogleError(
  error: unknown,
  {
    viaFactoryProxy = false,
    headers,
  }: { viaFactoryProxy?: boolean; headers?: Headers } = {}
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

    if (isContextLengthMessage(errorMessage)) {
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
    } else if ('detail' in error && typeof error.detail === 'string') {
      errorMessage = error.detail;
    }
  }

  switch (statusCode) {
    case 400:
      // Gemini reports context overflow as INVALID_ARGUMENT.
      if (isContextLengthMessage(errorMessage)) {
        return new LLMContextLengthExceededError();
      }
      // Carry only the status as `cause`: `extractHttpStatus` reads it there
      // for the failure metric's `statusCode`, and loggers serialize `cause`,
      // so the provider body must stay out of it.
      return new LLMInvalidRequestError({
        message: INVALID_REQUEST_MESSAGE,
        cause: { status: statusCode },
      }).withLocalDiagnosticMessage(errorMessage);
    case 401:
    case 402:
      return new LLMInvalidRequestError({
        message: INVALID_REQUEST_MESSAGE,
      }).withLocalDiagnosticMessage(errorMessage);
    case 429:
      // On the managed route a Google 429 is Factory's own Vertex quota, not
      // the user's billing. Google words it as quota ("check your plan and
      // billing details"), which `isQuotaExhaustedError` reads from the local
      // diagnostic as long-lived exhaustion and so stops the retry. The error
      // carries no override for that, so the provider text stays out of the
      // diagnostic. `cause` keeps only the status and headers, so the retry
      // policy still honors a `Retry-After` header.
      if (viaFactoryProxy) {
        return new LLMThrottlingError({
          message: LLM_THROTTLING_ERROR_MESSAGE,
          retryAfterMs,
          ...(headers && { cause: { status: statusCode, headers } }),
        });
      }
      return new LLMThrottlingError({
        message: LLM_THROTTLING_ERROR_MESSAGE,
        retryAfterMs,
      }).withLocalDiagnosticMessage(errorMessage);
    case 403:
    case 503:
      return new LLMThrottlingError({
        message: LLM_THROTTLING_ERROR_MESSAGE,
        retryAfterMs,
      }).withLocalDiagnosticMessage(errorMessage);
    case 404:
      // Keep the status so provider rotation can still try another endpoint.
      return new LLMInvalidRequestError({
        message: MODEL_NOT_FOUND_MESSAGE,
        cause: { status: statusCode },
      }).withLocalDiagnosticMessage(errorMessage);
    case 413:
      return isContextLimitError(error)
        ? new LLMContextLengthExceededError()
        : new LLMRequestTooLargeError();
    case 500:
      // Context length errors often come as 500 errors
      if (isContextLengthMessage(errorMessage)) {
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

/** Preserve coded Factory proxy errors; keep Google's other HTTP mappings. */
export async function mapGoogleHttpError(
  error: FetchError | Response,
  viaFactoryProxy: boolean
): Promise<ReturnType<typeof mapGoogleError> | FetchError> {
  const status =
    error instanceof FetchError ? error.response.status : error.status;
  const bodyText =
    error instanceof FetchError
      ? error.message.replace(/^\d+\s*/, '')
      : await error.text();
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(bodyText);
  } catch (parseError) {
    if (error instanceof FetchError) {
      logWarn('[LLM] Non-JSON Gemini error body, using raw text', {
        cause: parseError,
      });
    } else {
      logWarn('[LLM] Non-JSON managed Gemini error body', {
        errorName: parseError instanceof Error ? parseError.name : undefined,
        statusCode: status,
      });
    }
  }
  const body =
    typeof parsedBody === 'object' &&
    parsedBody !== null &&
    !Array.isArray(parsedBody)
      ? parsedBody
      : undefined;
  if (viaFactoryProxy && body) {
    const original =
      error instanceof FetchError ? error : new FetchError(bodyText, error);
    if (
      'code' in body &&
      body.code === PROXY_CONTENT_POLICY_CODE &&
      isProxyGateForbiddenError(original)
    ) {
      return original;
    }
    if (isProxyInvalidModelError(original)) {
      // The 400 mapping below attaches the body's provider `message` as the
      // local diagnostic, and this body has none. Keep that: a reader of the
      // diagnostic must not fall back to the raw body in `message`.
      return LLMError.withLocalDiagnosticMessage(original, '');
    }
    // A reasoning level denial is final and its `detail` is the sentence the
    // user needs; the generic 403 mapping below would retry it as throttling.
    if (getReasoningEffortPolicyRejectionMessage(original) !== undefined) {
      return original;
    }
  }
  const mapped = mapGoogleError(
    body
      ? { ...body, status }
      : {
          status,
          message:
            error instanceof FetchError ? bodyText || error.message : bodyText,
        },
    {
      viaFactoryProxy,
      headers:
        error instanceof FetchError ? error.response.headers : error.headers,
    }
  );
  const original =
    error instanceof FetchError ? error : new FetchError(bodyText, error);
  const facts = classifyLlmFailureFacts(original, {
    isCustomModel: !viaFactoryProxy,
  });
  return LLMError.withHttpFailureFacts(mapped, {
    failureStatus: status,
    upstreamErrorHeader: facts.upstreamErrorHeader,
    factory402Detail:
      facts.failureDetail === LlmFailureDetail.FactoryAllowance ||
      facts.failureDetail === LlmFailureDetail.FactoryNoSubscription
        ? facts.failureDetail
        : undefined,
    networkCause:
      facts.failureNetworkCause === NetworkFailureCause.Firewall
        ? facts.failureNetworkCause
        : undefined,
  });
}
