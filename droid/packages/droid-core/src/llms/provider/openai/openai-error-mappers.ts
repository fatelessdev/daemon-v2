import { z } from 'zod';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import {
  LLMContentModerationError,
  LLMContextLengthExceededError,
  LLMError,
  LLMGatewayStreamResetError,
  LLMInternalError,
  LLMInvalidRequestError,
  LLMOverloadedError,
  LLMStreamError,
  LLMThrottlingError,
  LLMUnknownError,
  isContentModerationCode,
  isContentModerationMessage,
  isQuotaExhaustedError,
  mapStreamReaderError,
  extractUpstreamRequestIdFromError,
} from '../../errors';
import { OpenAI } from '../../openai-reexport';
import { getChatGptPlanApiErrorCode } from './chatgpt-plan/utils';
import { throwMappedOpenAIChunkError } from './throwMappedOpenAIChunkError';

/**
 * Code an OpenAI-compatible gateway streams when its own HTTP/2 connection to
 * the upstream provider resets mid-response.
 */
const UPSTREAM_HTTP2_STREAM_ERROR_CODE = 'upstream_http2_stream_error';

type OpenAIResponsesErrorDetails = {
  message: string;
  code?: string;
  type?: string;
  param?: string | null;
  status?: number;
  requestId?: string;
};

function parseOpenAIResponseFailedError(
  chunk: unknown
): OpenAIResponsesErrorDetails {
  if (typeof chunk !== 'object' || chunk === null) {
    return { message: 'OpenAI response failed' };
  }

  const chunkObj = chunk as Record<string, unknown>;
  const response =
    typeof chunkObj.response === 'object' && chunkObj.response !== null
      ? (chunkObj.response as Record<string, unknown>)
      : undefined;
  const responseError =
    response && typeof response.error === 'object' && response.error !== null
      ? (response.error as Record<string, unknown>)
      : undefined;

  const message =
    typeof responseError?.message === 'string'
      ? responseError.message
      : 'OpenAI response failed';
  const code =
    typeof responseError?.code === 'string' ? responseError.code : undefined;
  const type =
    typeof responseError?.type === 'string' ? responseError.type : undefined;
  const param =
    typeof responseError?.param === 'string' ? responseError.param : null;

  return { message, code, type, param };
}

const OpenAIErrorEventDetailsSchema = z
  .object({
    message: z.string().optional(),
    code: z.string().nullable().optional(),
    type: z.string().optional(),
    param: z.string().nullable().optional(),
  })
  .passthrough();

// Responses WebSocket frames nest the details under `error`; SSE frames from
// Fireworks, xAI and OpenAI carry them flat on the event itself.
const OpenAIResponsesErrorEventSchema = OpenAIErrorEventDetailsSchema.extend({
  type: z.literal('error'),
  status: z.number().int().optional(),
  error: OpenAIErrorEventDetailsSchema.optional(),
});

/** Parses a top-level `error` event, nested (WebSocket) or flat (SSE). */
function parseOpenAIResponsesErrorEvent(
  chunk: unknown
): OpenAIResponsesErrorDetails {
  const defaultMessage = 'OpenAI stream error event';
  const result = OpenAIResponsesErrorEventSchema.safeParse(chunk);
  if (!result.success) {
    return { message: defaultMessage };
  }

  const { status } = result.data;
  const error = result.data.error ?? result.data;
  const code = typeof error.code === 'string' ? error.code : undefined;
  const type =
    typeof error.type === 'string' && error.type !== 'error'
      ? error.type
      : undefined;
  const param = typeof error.param === 'string' ? error.param : null;

  return {
    message: error.message ?? defaultMessage,
    code,
    type,
    param,
    status,
    requestId:
      extractUpstreamRequestIdFromError(result.data) ??
      extractUpstreamRequestIdFromError(error),
  };
}

function parseOpenAIAPIError(
  error: InstanceType<typeof OpenAI.APIError>
): OpenAIResponsesErrorDetails {
  return {
    message: error.message,
    code: typeof error.code === 'string' ? error.code : undefined,
    // The SDK throws flat SSE `event: error` frames with the event name as
    // `type`, which is not an error classification.
    type: error.type === 'error' ? undefined : error.type,
    param: typeof error.param === 'string' ? error.param : null,
    status: error.status,
  };
}

type CodelessErrorKind = 'invalid-request' | 'stream';

function mapResponsesErrorDetailsToLLMError({
  details,
  cause,
  messagePrefix,
  codelessErrorKind,
}: {
  details: OpenAIResponsesErrorDetails;
  cause: unknown;
  messagePrefix: string;
  codelessErrorKind: CodelessErrorKind;
}): LLMError {
  const { message, code, type, param, status } = details;

  if (isContentModerationCode(code) || isContentModerationMessage(message)) {
    return new LLMContentModerationError({ cause });
  }

  const providerCode = code;
  // OpenAI-compatible endpoints can send transient failures inside a 200
  // stream with no HTTP status. Only these explicit semantic codes qualify;
  // an HTTP client rejection remains authoritative even if the body disagrees.
  const transientCode = providerCode ?? type;
  const isServiceUnavailable =
    transientCode === 'service_unavailable' ||
    transientCode === 'service_unavailable_error';
  if (isServiceUnavailable || transientCode === 'internal_server_error') {
    if (
      status !== undefined &&
      status >= 400 &&
      status < 500 &&
      status !== 429
    ) {
      return new LLMInvalidRequestError({
        message: `${status} ${messagePrefix}`,
        cause: new MetaError('OpenAI stream error'),
      }).withLocalDiagnosticMessage(message);
    }
    if (status === undefined || status < 400) {
      const safeCause = new MetaError('OpenAI stream error');
      const mapped = isServiceUnavailable
        ? new LLMOverloadedError({ cause: safeCause })
        : new LLMInternalError({ cause: safeCause });
      return mapped.withLocalDiagnosticMessage(message);
    }
  }

  // OpenAI's Responses API returns semantic, non-numeric codes for
  // provider-capacity and context-length conditions. Map them to the
  // correct LLM error classes so retry/backoff and dashboards reflect
  // the true failure mode (FAC-19787).
  if (providerCode === 'server_is_overloaded') {
    return new LLMOverloadedError({ cause });
  }
  if (providerCode === 'context_length_exceeded') {
    return new LLMContextLengthExceededError({ cause });
  }
  // xAI streams rate limits as a semantic code with no HTTP status.
  if (providerCode === 'rate_limit_exceeded') {
    return new LLMThrottlingError({
      message: `${messagePrefix} (code: ${providerCode})`,
      cause,
    });
  }
  // Bedrock (and OpenAI) emit transient internal failures mid-stream as
  // events whose non-numeric `server_error` code/type would otherwise
  // fall through to the invalid-request branch below and be treated as
  // deterministic, non-rotatable failures. Map to `LLMInternalError` so
  // the turn is retried and the OpenAI proxy provider is rotated (CL-668).
  if (providerCode === 'server_error' || type === 'server_error') {
    return new LLMInternalError({ cause });
  }

  // The gateway's upstream connection broke; the request itself was valid.
  // A frame that carries a status keeps the status handling below.
  if (
    providerCode === UPSTREAM_HTTP2_STREAM_ERROR_CODE &&
    status === undefined
  ) {
    return new LLMGatewayStreamResetError({
      cause: new MetaError('OpenAI stream error'),
    }).withLocalDiagnosticMessage(message);
  }

  if (
    codelessErrorKind === 'stream' &&
    !providerCode &&
    !type &&
    status === undefined
  ) {
    return new LLMStreamError({ cause });
  }

  const isSemanticInvalidRequest =
    type && !['server_error', 'error'].includes(type);
  const statusCode = status === undefined ? undefined : String(status);
  const numericProviderCode =
    providerCode !== undefined && /^\d+$/.test(providerCode)
      ? providerCode
      : undefined;
  const numericClassificationCode = numericProviderCode ?? statusCode;
  const errorMessage = isSemanticInvalidRequest
    ? `${messagePrefix} (${type})`
    : providerCode
      ? numericProviderCode
        ? `${providerCode} ${message}`
        : `${messagePrefix} (code: ${providerCode})`
      : statusCode
        ? `${statusCode} ${message}`
        : `${messagePrefix}: ${message}`;

  // Recovery matchers read the provider's own words, which a semantic-code
  // summary leaves out; they stay in the local diagnostic only.
  const diagnosticMessage = errorMessage.includes(message)
    ? errorMessage
    : `${errorMessage}: ${message}`;

  if (!numericClassificationCode) {
    return new LLMInvalidRequestError({
      message: errorMessage,
      cause,
    }).withLocalDiagnosticMessage(diagnosticMessage);
  }

  const telemetrySafeMessage = `${numericClassificationCode} ${messagePrefix}`;
  const quotaDetails = isQuotaExhaustedError({ code })
    ? { code }
    : isQuotaExhaustedError({ type })
      ? { type }
      : isQuotaExhaustedError({ message })
        ? { type: 'billing_error' }
        : undefined;
  const errorEvent: OpenAI.Responses.ResponseErrorEvent = {
    type: 'error',
    sequence_number: Number.NaN,
    message: telemetrySafeMessage,
    code: numericClassificationCode,
    param: param ?? null,
    ...(quotaDetails ? { error: quotaDetails } : {}),
  };

  if (numericClassificationCode === '400') {
    return new LLMInvalidRequestError({
      message: telemetrySafeMessage,
      cause: errorEvent,
    }).withLocalDiagnosticMessage(diagnosticMessage);
  }

  try {
    throwMappedOpenAIChunkError(errorEvent);
  } catch (error) {
    if (!(error instanceof LLMError)) {
      logWarn('[LLM] Failed to map OpenAI error event to LLM error', { error });
      return new LLMUnknownError({ cause: error });
    }
    return error.withLocalDiagnosticMessage(diagnosticMessage);
  }
}

export function mapOpenAIResponseFailedChunkToLLMError(
  chunk: unknown
): LLMError {
  const details = parseOpenAIResponseFailedError(chunk);
  return mapResponsesErrorDetailsToLLMError({
    details,
    cause: chunk,
    messagePrefix: 'OpenAI response failed',
    codelessErrorKind: 'invalid-request',
  });
}

/**
 * Maps a top-level `error` event from a Responses WebSocket, Responses SSE or
 * Chat Completions stream. Use the sibling mapper for `response.failed`.
 */
export function mapOpenAIResponsesErrorEventToLLMError(
  chunk: unknown
): LLMError {
  const details = parseOpenAIResponsesErrorEvent(chunk);
  const error = mapResponsesErrorDetailsToLLMError({
    details,
    cause: chunk,
    messagePrefix: 'OpenAI stream error event',
    codelessErrorKind: 'stream',
  });
  // Keep the SDK-compatible ID independent of a sanitized provider-error cause.
  if (details.requestId) {
    Object.defineProperty(error, 'requestID', { value: details.requestId });
  }
  return error;
}

/**
 * Maps the status-less APIError thrown by the OpenAI SDK when an SSE payload
 * contains a nested `{ error: ... }` object. Returns undefined for non-SDK
 * reader errors so callers can retain their transport-specific fallback.
 */
export function mapOpenAIAPIErrorToLLMError(
  error: unknown
): LLMError | undefined {
  if (!(error instanceof OpenAI.APIError)) return undefined;
  const cause = new MetaError('OpenAI SDK stream error');
  // The plan refusal code is a bounded enum, safe to keep on the sanitized
  // cause; the ChatGPT plan send path and error copy read it.
  const planCode = getChatGptPlanApiErrorCode(error);
  const mappedError = mapResponsesErrorDetailsToLLMError({
    details: parseOpenAIAPIError(error),
    cause: planCode ? Object.assign(cause, { code: planCode }) : cause,
    messagePrefix: 'OpenAI stream error event',
    codelessErrorKind: 'stream',
  });
  return mappedError.withLocalDiagnosticMessage(error.message);
}

export function mapOpenAIReaderError(error: unknown): Error {
  return mapOpenAIAPIErrorToLLMError(error) ?? mapStreamReaderError(error);
}
