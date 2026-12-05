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
  isNonRetryableClientStatus,
  isQuotaExhaustedError,
  mapStreamReaderError,
  extractUpstreamRequestIdFromError,
} from '../../errors';
import { OpenAI } from '../../openai-reexport';
import { getChatGptPlanApiErrorCode } from './chatgpt-plan/utils';
import { throwMappedOpenAIChunkError } from './throwMappedOpenAIChunkError';

type OpenAIResponsesErrorDetails = {
  message?: string;
  code?: string;
  type?: string;
  param?: string | null;
  status?: number;
  requestId?: string;
};

type TransientResponsesErrorKind =
  | 'throttling'
  | 'overloaded'
  | 'stream'
  | 'gateway-stream-reset'
  | 'internal';

// Single lowercase lookup table for statusless transient stream/gateway codes.
// `overloaded` (LLMOverloadedError, e.g. FAC-19787 `server_is_overloaded`) and
// `internal` (LLMInternalError, e.g. CL-668 `server_error`) trigger managed
// provider rotation via `isProviderCapacityError`; `stream` (LLMStreamError)
// and `gateway-stream-reset` (LLMGatewayStreamResetError) retry on the default
// budget without rotating; `throttling` (e.g. xAI `rate_limit_exceeded` and
// gateway queue/concurrency limits) maps to `LLMThrottlingError`.
const TRANSIENT_RESPONSES_CODE_KINDS = new Map<
  string,
  TransientResponsesErrorKind
>([
  // Throttling
  ['rate_limit_exceeded', 'throttling'],
  ['gateway_concurrency_limit', 'throttling'],
  ['gateway_queue_full', 'throttling'],
  ['queue_full', 'throttling'],
  ['no_capacity', 'throttling'],
  ['too_many_requests', 'throttling'],
  ['model_cooldown', 'throttling'],
  // Overloaded (rotates managed provider)
  ['service_unavailable', 'overloaded'],
  ['service_unavailable_error', 'overloaded'],
  ['server_is_overloaded', 'overloaded'],
  ['overloaded_error', 'overloaded'],
  ['upstream_unavailable', 'overloaded'],
  ['upstream_down', 'overloaded'],
  // Gateway stream reset (mid-response upstream connection break; shares class and replay cap)
  ['upstream_http2_stream_error', 'gateway-stream-reset'],
  ['upstream_stream_read_error', 'gateway-stream-reset'],
  // Stream (retries on default budget without rotating managed provider)
  ['stream_timeout', 'stream'],
  ['stream_incomplete', 'stream'],
  ['stream_error', 'stream'],
  ['upstream_error', 'stream'],
  ['api_error', 'stream'],
  // Internal (rotates managed provider)
  ['internal_server_error', 'internal'],
  ['internalservererror', 'internal'],
  ['server_error', 'internal'],
  ['bad_gateway', 'internal'],
  ['gateway_timeout', 'internal'],
  ['upstream_timeout', 'internal'],
]);

const PERMANENT_RESPONSES_CODES = new Set([
  'invalid_request',
  'invalid_request_error',
  'invalid_prompt',
  'previous_response_not_found',
  'context_length_exceeded',
]);

function classifyTransientResponsesCode(
  codeOrType: string | undefined
): TransientResponsesErrorKind | undefined {
  if (!codeOrType) return undefined;
  return TRANSIENT_RESPONSES_CODE_KINDS.get(codeOrType.toLowerCase());
}

function isPermanentResponsesCode(code: string): boolean {
  return (
    PERMANENT_RESPONSES_CODES.has(code.toLowerCase()) ||
    isQuotaExhaustedError({ code })
  );
}

function mapTransientKindToLLMError({
  kind,
  errorMessage,
  cause,
}: {
  kind: TransientResponsesErrorKind;
  errorMessage: string;
  cause: MetaError;
}): LLMError {
  switch (kind) {
    case 'throttling':
      return new LLMThrottlingError({
        message: errorMessage,
        cause,
      });
    case 'overloaded':
      return new LLMOverloadedError({ cause });
    case 'stream':
      return new LLMStreamError({ cause });
    case 'gateway-stream-reset':
      return new LLMGatewayStreamResetError({ cause });
    case 'internal':
      return new LLMInternalError({ cause });
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

const OpenAIErrorEventDetailsSchema = z
  .object({
    message: z.string().optional().catch(undefined),
    code: z.string().nullable().optional().catch(undefined),
    type: z.string().optional().catch(undefined),
    param: z.string().nullable().optional().catch(undefined),
    status: z.number().optional().catch(undefined),
  })
  .passthrough();

const OpenAIResponseFailedErrorFieldSchema = z
  .union([OpenAIErrorEventDetailsSchema, z.string()])
  .nullable()
  .optional()
  .catch(undefined);

const OpenAIResponseFailedSchema = z
  .object({
    status: z.number().optional().catch(undefined),
    error: OpenAIResponseFailedErrorFieldSchema,
    response: z
      .object({
        error: OpenAIResponseFailedErrorFieldSchema,
        incomplete_details: z
          .object({
            reason: z.string().nullable().optional().catch(undefined),
          })
          .passthrough()
          .nullable()
          .optional()
          .catch(undefined),
      })
      .passthrough()
      .nullable()
      .optional()
      .catch(undefined),
  })
  .passthrough();

/**
 * Parses a `response.failed` chunk (nested `response.error`, top-level
 * `chunk.error` on WebSocket/direct transports, string error payloads, or
 * `response.incomplete_details.reason`). Note: on SSE streams read through the
 * OpenAI SDK, top-level `data.error` is intercepted by the SDK and reaches
 * `mapOpenAIAPIErrorToLLMError` instead.
 */
function parseOpenAIResponseFailedError(
  chunk: unknown
): OpenAIResponsesErrorDetails {
  const parsed = OpenAIResponseFailedSchema.safeParse(chunk);
  if (!parsed.success) {
    return {};
  }

  const { response, error: topLevelError, status: chunkStatus } = parsed.data;
  const nestedErrorObj =
    response?.error && typeof response.error === 'object'
      ? response.error
      : undefined;
  const topLevelErrorObj =
    topLevelError && typeof topLevelError === 'object'
      ? topLevelError
      : undefined;
  const responseError = nestedErrorObj ?? topLevelErrorObj;

  const message =
    asNonEmptyString(responseError?.message) ??
    asNonEmptyString(response?.error) ??
    asNonEmptyString(topLevelError) ??
    asNonEmptyString(response?.incomplete_details?.reason);
  const code =
    typeof responseError?.code === 'string' ? responseError.code : undefined;
  const type =
    typeof responseError?.type === 'string' ? responseError.type : undefined;
  const param =
    typeof responseError?.param === 'string' ? responseError.param : null;
  const status = responseError?.status ?? chunkStatus;

  return { message, code, type, param, status };
}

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
  const result = OpenAIResponsesErrorEventSchema.safeParse(chunk);
  if (!result.success) {
    return {};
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
    message: asNonEmptyString(error.message),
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
    message: asNonEmptyString(error.message),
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

  if (
    isContentModerationCode(code) ||
    (message !== undefined && isContentModerationMessage(message))
  ) {
    return new LLMContentModerationError({ cause });
  }

  const providerCode = code;
  const attachLocalDiagnostic = <T extends LLMError>(err: T): T =>
    message ? err.withLocalDiagnosticMessage(message) : err;

  if (providerCode === 'context_length_exceeded') {
    return attachLocalDiagnostic(new LLMContextLengthExceededError({ cause }));
  }

  const hasExplicitHttpErrorStatus = status !== undefined && status >= 400;

  // OpenAI-compatible endpoints and gateways send transient failures inside a
  // 200 stream with no HTTP error status (e.g. `gateway_concurrency_limit`,
  // `gateway_queue_full`, `upstream_stream_read_error`, `upstream_error`,
  // `api_error`, `service_unavailable`). Explicit HTTP error statuses (>= 400)
  // always take precedence below; otherwise classify `code` first and fall back
  // to `type` when `code` is absent, or when `type === 'server_error'` (CL-668)
  // alongside a non-numeric, non-permanent `code`.
  if (!hasExplicitHttpErrorStatus) {
    const codeTransientKind = classifyTransientResponsesCode(providerCode);
    const fallbackToServerErrorType =
      providerCode !== undefined &&
      !/^\d+$/.test(providerCode) &&
      !isPermanentResponsesCode(providerCode) &&
      type?.toLowerCase() === 'server_error';
    const transientSource: 'code' | 'type' = codeTransientKind
      ? 'code'
      : 'type';
    const transientIdentifier = codeTransientKind
      ? providerCode
      : providerCode === undefined || fallbackToServerErrorType
        ? type
        : undefined;
    const transientKind =
      codeTransientKind ?? classifyTransientResponsesCode(transientIdentifier);

    if (transientKind && transientIdentifier) {
      const safeCause = new MetaError('OpenAI stream error');
      const errorMessage =
        transientSource === 'code'
          ? `${messagePrefix} (code: ${transientIdentifier})`
          : `${messagePrefix} (${transientIdentifier})`;
      const mapped = mapTransientKindToLLMError({
        kind: transientKind,
        errorMessage,
        cause: safeCause,
      });
      return message
        ? mapped.withLocalDiagnosticMessage(`${errorMessage}: ${message}`)
        : mapped;
    }

    if (codelessErrorKind === 'stream' && !providerCode && !type) {
      return attachLocalDiagnostic(new LLMStreamError({ cause }));
    }
  }

  const isSemanticInvalidRequest =
    type && !['server_error', 'error'].includes(type);
  const statusCode = hasExplicitHttpErrorStatus ? String(status) : undefined;
  const numericProviderCode =
    providerCode !== undefined && /^\d+$/.test(providerCode)
      ? providerCode
      : undefined;
  const numericClassificationCode = statusCode ?? numericProviderCode;

  if (!numericClassificationCode) {
    // Public `error.message` uses only fixed text and bounded facts (code/type)
    // so raw provider text never leaks into telemetry labels; provider text
    // stays in the local diagnostic message only.
    const errorMessage = isSemanticInvalidRequest
      ? `${messagePrefix} (${type})`
      : providerCode
        ? `${messagePrefix} (code: ${providerCode})`
        : messagePrefix;
    const diagnosticMessage = message
      ? `${errorMessage}: ${message}`
      : undefined;
    const err = new LLMInvalidRequestError({
      message: errorMessage,
      cause,
    });
    return diagnosticMessage
      ? err.withLocalDiagnosticMessage(diagnosticMessage)
      : err;
  }

  const telemetrySafeMessage = `${numericClassificationCode} ${messagePrefix}`;
  const diagnosticMessage = message
    ? `${numericClassificationCode} ${message}`
    : undefined;
  const quotaDetails = isQuotaExhaustedError({ code })
    ? { code }
    : isQuotaExhaustedError({ type })
      ? { type }
      : message && isQuotaExhaustedError({ message })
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

  const numericStatus = Number(numericClassificationCode);
  if (isNonRetryableClientStatus(numericStatus)) {
    const err = new LLMInvalidRequestError({
      message: telemetrySafeMessage,
      cause: errorEvent,
    });
    return diagnosticMessage
      ? err.withLocalDiagnosticMessage(diagnosticMessage)
      : err;
  }

  try {
    throwMappedOpenAIChunkError(errorEvent);
  } catch (error) {
    if (!(error instanceof LLMError)) {
      logWarn('[LLM] Failed to map OpenAI error event to LLM error', { error });
      return new LLMUnknownError({ cause: error });
    }
    return diagnosticMessage
      ? error.withLocalDiagnosticMessage(diagnosticMessage)
      : error;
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
