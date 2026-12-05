/**
 * Utility functions for detecting and handling LLM errors
 */

import { z } from 'zod';

import {
  LLM_PROXY_UPSTREAM_ERROR_HEADER,
  PROVIDER_CREDITS_EXHAUSTED_MESSAGE_SUFFIX,
  PROXY_CONTENT_POLICY_CODE,
  PROXY_FORBIDDEN_MESSAGE,
  PROXY_INVALID_MODEL_CODE,
  PROXY_NO_ACTIVE_SUBSCRIPTION_CODE,
  PROXY_NO_ACTIVE_SUBSCRIPTION_FIRST_LINE,
  PROXY_WORKSTREAM_BUDGET_REACHED_CODE,
  ProxyReasoningEffortPolicyRejectionBodySchema,
} from '@factory/common/api/llm-proxy';
import { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';
import { logInfo } from '@factory/logging';
import { AuthenticationError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';
import { isAbortError } from '@factory/utils/function';

import {
  ChatFailureReason,
  LlmFailureDetail,
  LlmFailureOrigin,
  LlmFailureRoute,
  NetworkFailureCause,
} from '../../core/enums';
import { classifyAnthropicError } from '../provider/anthropic/classifyAnthropicError';
import {
  AWS_CREDENTIALS_PROVIDER_ERROR_NAME,
  FACTORY_402_REASON_USER_OVER_QUOTA,
  RESPONSES_WS_REJECTION_HEADER,
} from './constants';
import {
  LLMEmptyResponseError,
  LLMError,
  LLMHostDurationLimitError,
  LLMRequestTooLargeError,
  LLMStreamIdleTimeoutError,
} from './errors';

import type {
  EmptyResponseTelemetry,
  FactoryDisplayable402Body,
  LlmFailureFacts,
  LlmFailureFactsInput,
  LlmHttpFailureFacts,
} from './types';

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return typeof value === 'object' && value !== null
    ? (value as UnknownRecord)
    : undefined;
}

function extractErrorMessage(error: unknown): string | undefined {
  if (error instanceof Error) return error.message || undefined;
  const obj = asRecord(error);
  if (typeof obj?.message === 'string') return obj.message;

  const nested = asRecord(obj?.error);
  if (typeof nested?.message === 'string') return nested.message;

  const response = asRecord(obj?.response);
  const responseError = asRecord(response?.error);
  if (typeof responseError?.message === 'string') return responseError.message;

  return undefined;
}

function extractErrorCode(error: unknown): string | undefined {
  const obj = asRecord(error);
  const response = asRecord(obj?.response);
  return (
    getErrorCode(error) ??
    getErrorCode(obj?.error) ??
    getErrorCode(response?.error)
  );
}

/**
 * Returns the `name` of an `Error` or Error-like provider object, or
 * `undefined` when there is none. Unlike the status/body extractors around
 * it, this yields a bounded classifier that is safe to log as `errorName`
 * when the full error must stay out of telemetry because its message can
 * carry secrets or user configuration (e.g. AWS SDK credential failures).
 */
export function extractErrorName(error: unknown): string | undefined {
  if (error instanceof Error) return error.name;
  const obj = asRecord(error);
  return typeof obj?.name === 'string' ? obj.name : undefined;
}

/**
 * Returns the provider's error type (e.g. Anthropic's `invalid_request_error`)
 * from an SDK error or its body. A bounded classifier that is safe to log.
 */
export function extractProviderErrorType(error: unknown): string | undefined {
  const obj = asRecord(error);
  const body = asRecord(obj?.error);
  const nested = asRecord(body?.error);
  if (typeof nested?.type === 'string') return nested.type;
  if (typeof body?.type === 'string' && body.type !== 'error') return body.type;
  return undefined;
}

function extractErrorCause(error: unknown): unknown {
  if (error instanceof Error) {
    return (error as Error & { cause?: unknown }).cause;
  }
  const obj = asRecord(error);
  return obj?.cause;
}

/** Returns native SDK/transport response headers, including wrapped causes. */
export function extractErrorHeaders(error: unknown): Headers | undefined {
  let current = error;
  const seen = new Set<unknown>();
  while (
    typeof current === 'object' &&
    current !== null &&
    !seen.has(current)
  ) {
    seen.add(current);
    const obj = asRecord(current);
    const headers = obj?.headers ?? asRecord(obj?.response)?.headers;
    if (headers instanceof Headers) return headers;
    current = extractErrorCause(current);
  }
  return undefined;
}

/**
 * Extracts an HTTP status code from an error, covering:
 * - SDK errors (Anthropic/OpenAI APIError) on `.status`
 * - `@factory/logging`'s `ResponseError` on `.statusCode`
 * - `@factory/logging`'s `FetchError` on `.response.status`
 * - Node/http-client-style errors on `.response.statusCode`
 * - SDK-formatted messages with a leading "<status> " prefix
 *   (e.g. "401 status code (no body)", `400 {"detail":"…"}`) when no
 *   status property is present
 * - Any of the above wrapped in `error.cause`
 *
 * Returns `undefined` if no recognizable HTTP status is found.
 */
export function extractHttpStatus(error: unknown): number | undefined {
  const obj = asRecord(error);
  if (obj) {
    if (typeof obj.status === 'number') return obj.status;
    if (typeof obj.statusCode === 'number') return obj.statusCode;
    const response = asRecord(obj.response);
    if (typeof response?.status === 'number') return response.status;
    if (typeof response?.statusCode === 'number') return response.statusCode;
  }

  // SDKs prefix the message with the status when the response body is
  // missing/unparseable, e.g. "400 status code (no body)", "404 Not Found",
  // or `400 {"detail":"…","status":400,...}` from the Factory proxy.
  const message = extractErrorMessage(error);
  if (message) {
    const match = message.match(/^([1-5]\d{2})\s/);
    if (match?.[1] !== undefined) return parseInt(match[1], 10);
  }

  const cause = extractErrorCause(error);
  if (cause) return extractHttpStatus(cause);

  return undefined;
}

// Response headers that carry the provider-side request id, in lookup
// order. The id is required when escalating misbehaving requests to the
// provider (e.g. Anthropic asks for `request-id` values in bug reports).
const UPSTREAM_REQUEST_ID_HEADERS = [
  'request-id', // Anthropic
  'x-request-id', // OpenAI, Fireworks; Baseten has not been observed sending it
  'x-amzn-requestid', // AWS Bedrock
  'apim-request-id', // Azure OpenAI
  'x-goog-request-id', // Google Vertex (when present)
];

/**
 * Extracts the provider-generated request id from upstream LLM response
 * headers. Checks known per-provider header names and returns the first
 * match, or `undefined` when the provider did not send one.
 *
 * The id is provider-generated (never user content), so it is safe to log
 * under the CMEK telemetry policy.
 */
export function extractUpstreamRequestId(headers: Headers): string | undefined {
  for (const name of UPSTREAM_REQUEST_ID_HEADERS) {
    const value = headers.get(name);
    if (value) return value;
  }
  return undefined;
}

// Providers (or BYOK hosts) whose response header names have already been
// logged this process. One line per key is enough to learn what a provider
// sends; repeating it per request would add a high-volume log for nothing.
const reportedMissingRequestIdHeaderKeys = new Set<string>();

export function buildMissingUpstreamRequestIdHeaderReport({
  headers,
  upstreamRequestId,
  providerKey,
  alreadyReported,
}: {
  headers: Headers;
  upstreamRequestId: string | undefined;
  providerKey: string | undefined;
  alreadyReported: boolean;
}):
  | {
      apiProvider: string;
      keys: string[];
      count: number;
    }
  | undefined {
  if (upstreamRequestId || !providerKey || alreadyReported) return undefined;

  const keys: string[] = [];
  headers.forEach((_value, name) => {
    keys.push(name);
  });
  keys.sort();

  return {
    apiProvider: providerKey,
    keys,
    count: keys.length,
  };
}

/**
 * Discovery aid for providers not covered by `UPSTREAM_REQUEST_ID_HEADERS`.
 * When an upstream response carries none of the known request-id headers,
 * logs the response header *names* (never values) once per `providerKey`
 * per process so the missing header can be added to the lookup list.
 *
 * Header names are provider/transport metadata, not user content, so this is
 * safe under the CMEK telemetry policy. No-op when a request id was found.
 */
export function reportMissingUpstreamRequestIdHeaderOnce({
  headers,
  upstreamRequestId,
  providerKey,
}: {
  headers: Headers;
  upstreamRequestId: string | undefined;
  providerKey: string | undefined;
}): void {
  const report = buildMissingUpstreamRequestIdHeaderReport({
    headers,
    upstreamRequestId,
    providerKey,
    alreadyReported: providerKey
      ? reportedMissingRequestIdHeaderKeys.has(providerKey)
      : false,
  });
  if (!report) return;

  reportedMissingRequestIdHeaderKeys.add(report.apiProvider);
  logInfo(
    '[LLM] Upstream response carried no recognized request-id header',
    report
  );
}

/**
 * Extracts a provider request id from SDK errors. Anthropic exposes the id as
 * `requestID`; other clients may expose response headers or snake-case fields.
 */
export function extractUpstreamRequestIdFromError(
  error: unknown
): string | undefined {
  const obj = asRecord(error);
  if (!obj) return undefined;

  for (const key of ['requestID', 'request_id', '_request_id']) {
    if (typeof obj[key] === 'string' && obj[key]) return obj[key];
  }

  if (obj.headers instanceof Headers) {
    const requestId = extractUpstreamRequestId(obj.headers);
    if (requestId) return requestId;
  }

  const response = asRecord(obj.response);
  if (response?.headers instanceof Headers) {
    const requestId = extractUpstreamRequestId(response.headers);
    if (requestId) return requestId;
  }

  const cause = extractErrorCause(error);
  return cause && cause !== error
    ? extractUpstreamRequestIdFromError(cause)
    : undefined;
}

/**
 * Shared helper for detecting deterministic HTTP-status-based errors
 * (401, 402, 403, etc.) that should NOT be retried. Delegates to
 * `extractHttpStatus`, which already handles status fields, message
 * prefixes, and `error.cause` recursion.
 */
function isHttpStatusError(error: unknown, status: number): boolean {
  return extractHttpStatus(error) === status;
}

/**
 * Helper function to check if a message indicates an overloaded error
 */
function isOverloadedMessage(message: string): boolean {
  return /overloaded/i.test(message);
}

/**
 * Helper function to check if a message indicates a context limit error
 */
function isContextLimitMessage(message: string): boolean {
  // Check for common context limit error phrases (existing + OpenAI-specific)
  return (
    /context length/i.test(message) ||
    /context limit/i.test(message) ||
    /context size (?:has been )?exceeded/i.test(message) ||
    /exceed\s.*context\s.*limit/i.test(message) ||
    /exceeds?\s+(?:the\s+)?(?:available\s+)?context\s+size/i.test(message) ||
    /prompt is too long/i.test(message) ||
    /maximum context/i.test(message) ||
    /input is too long/i.test(message) ||
    /over the maximum length/i.test(message) ||
    /is too many tokens/i.test(message) ||
    // OpenAI-specific patterns
    /context_length_exceeded/i.test(message) ||
    /exceeds?\s+(the\s+)?.*context\s+window/i.test(message) ||
    // Anthropic: "Request size exceeds model context window"
    /request size exceed(s|ed)/i.test(message) ||
    /input exceeds? the.*context/i.test(message) ||
    // MiniMax
    /context window exceeds limit/i.test(message) ||
    // GLM/MiniMax: "Error from inference backend: Request too large for context window"
    /request too large for (the )?context window/i.test(message) ||
    /context\s+window\s+is\s+full/i.test(message) ||
    /prompt\s+too\s+long/i.test(message) ||
    /context\s*window\s*exceeded/i.test(message) ||
    // vLLM: "This request is too long for the model: the prompt has at least
    // N input tokens and asks for M output tokens, but the model's limit is
    // T tokens in total"
    /request is too long for the model/i.test(message) ||
    // Anthropic 429 rate_limit_error for a request above the standard window
    // on a credential without long-context entitlement (also seen wrapped in
    // the proxy's "All credentials ... are cooling down" message). The size
    // was refused, not the rate, so it recovers by shrinking the request
    // rather than by waiting.
    /required for long context requests/i.test(message)
  );
}

/**
 * Checks if a provider error message indicates a moderation/policy block.
 *
 * Shared with the OpenAI provider mappers so the streaming-chunk path and
 * the generic classifier below never disagree on what counts as moderation.
 */
export function isContentModerationMessage(
  message: string | null | undefined
): boolean {
  if (!message) return false;
  return (
    /content moderation/i.test(message) ||
    /content_filter/i.test(message) ||
    /cyber(?:[_\s-]?policy|security reasons)/i.test(message) ||
    /violating our usage policy/i.test(message) ||
    // Images API moderation blocks (e.g. GPT Image): "Your request was
    // rejected as a result of our safety system."
    /rejected as a result of our safety system/i.test(message)
  );
}

/**
 * Checks if a provider error code indicates a moderation/policy block.
 *
 * Shared with the OpenAI provider mappers (see isContentModerationMessage).
 */
export function isContentModerationCode(
  code: string | null | undefined
): boolean {
  if (!code) return false;
  return /^(content_filter|cyber_policy|moderation_blocked)$/i.test(code);
}

/**
 * Checks if an error is related to context length limits being exceeded
 * Handles both Anthropic and OpenAI (including Responses API) error formats
 *
 * @param error - Any error object or value
 * @returns True if the error appears to be a context limit error
 */
export function isContextLimitError(error: unknown): boolean {
  const code = extractErrorCode(error);
  if (code === 'context_length_exceeded') return true;

  if (error instanceof Error) {
    if (extractErrorName(error) === 'LLMContextLengthExceededError')
      return true;

    const message = extractErrorMessage(error);
    if (message && isContextLimitMessage(message)) return true;

    const cause = extractErrorCause(error);
    if (cause && isContextLimitError(cause)) return true;

    return false;
  }

  const obj = asRecord(error);
  if (obj) {
    const message = extractErrorMessage(error);
    if (message && isContextLimitMessage(message)) return true;
  }

  return false;
}

// Bodies a gateway leaves after stripping the upstream error text, e.g.
// LiteLLM in front of vLLM answering `{"error":"request failed"}`.
const OPAQUE_BAD_REQUEST_TEXT =
  /^(?:request failed|bad request|error|unknown error|status code \(no body\)|\{\}|null)?\.?$/i;
// Codes that only restate the status; any other code names the cause.
const OPAQUE_BAD_REQUEST_CODE =
  /^(?:400|bad_request|invalid_request_error|error)$/i;

/**
 * Whether an error is an HTTP 400 that says nothing about its cause: an empty
 * body, a bare status, or a generic phrase such as `400 "request failed"`.
 * Any body naming a reason (a guardrail, an invalid model, a bad tool schema,
 * a context overflow) is not opaque, so only an allowlist of empty phrases
 * matches, and a structured code such as `invalid_api_key` or
 * `model_not_found` names a reason even beside a generic message.
 */
export function isOpaqueBadRequestError(error: unknown): boolean {
  if (extractHttpStatus(error) !== 400) return false;
  let current = error;
  const seen = new Set<unknown>();
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    const code = extractErrorCode(current);
    if (code !== undefined && !OPAQUE_BAD_REQUEST_CODE.test(code)) {
      return false;
    }
    const message = extractErrorMessage(current);
    if (message !== undefined) {
      const text = message
        .trim()
        .replace(/^400\b\s*/, '')
        .replace(/^"([\s\S]*)"$/, '$1')
        .trim();
      if (!OPAQUE_BAD_REQUEST_TEXT.test(text)) return false;
    }
    current = extractErrorCause(current);
  }
  return true;
}

function hasRequestTooLargeSignal(error: unknown): boolean {
  if (error instanceof LLMRequestTooLargeError) return true;
  // SDK errors, proxy responses and the `413 {"error":{"code":"413",...}}`
  // message shape all carry the status in one of these places.
  if (extractErrorCode(error) === '413' || extractHttpStatus(error) === 413) {
    return true;
  }
  const message = extractErrorMessage(error);
  if (message && /Request Entity Too Large/i.test(message)) return true;
  const cause = extractErrorCause(error);
  return cause !== undefined && hasRequestTooLargeSignal(cause);
}

/**
 * Checks if the request body was refused by size (HTTP 413) rather than by the
 * model's token window. A refusal that also names the token window stays a
 * context-limit error, which compaction can resolve.
 */
export function isRequestTooLargeError(error: unknown): boolean {
  return !isContextLimitError(error) && hasRequestTooLargeSignal(error);
}

/**
 * Checks if an error is related to the upstream AI model provider being overloaded
 *
 * @param error - Any error object or value
 * @returns True if the error appears to be an overloaded error
 */
export function isOverloadedError(error: unknown): boolean {
  const message = extractErrorMessage(error);
  if (!message) return false;
  return isOverloadedMessage(message);
}

/**
 * Checks whether an upstream gateway has no usable credential for the model.
 * Use this to distinguish deterministic auth failures from generic 503s.
 */
export function isUpstreamAuthUnavailableError(error: unknown): boolean {
  const message = extractErrorMessage(error);
  if (
    message &&
    (/\bauth_unavailable\b/i.test(message) ||
      /\bno auth available\b/i.test(message))
  ) {
    return true;
  }

  const code = extractErrorCode(error);
  if (code && /^auth_unavailable$/i.test(code)) return true;

  const cause = extractErrorCause(error);
  if (cause && isUpstreamAuthUnavailableError(cause)) return true;

  return false;
}

/**
 * Checks if an error indicates provider capacity exhaustion (overloaded/unavailable).
 * Handles both LLM error classes and raw SDK errors (e.g. Anthropic APIError)
 * which carry a numeric `status` property.
 *
 * This classifies capacity for retry delay and status-less failover. Routing
 * gives the starting provider one same-provider HTTP 5xx retry, except marked
 * 504s and provider-account credit exhaustion. After an actual rotation,
 * fallback providers rotate on their first 5xx. HTTP 408 and status-less capacity
 * signals rotate immediately; this classifier does not own the 5xx threshold.
 *
 * Covers:
 * - HTTP 408 (provider request timeout)
 * - HTTP 529 (Anthropic "Overloaded")
 * - HTTP 503 (Bedrock "Too many connections", "Bedrock is unable to process")
 * - HTTP 502 (Bad Gateway — upstream load balancer / gateway failure)
 * - HTTP 500 with transient/capacity-related messages
 * - LLMOverloadedError (Anthropic `overloaded_error` delivered mid-stream on a
 *   200 OK response, so it carries no HTTP status)
 * - LLMInternalError (provider 500 / Bedrock `server_error` delivered mid-stream
 *   as a `response.failed` event, so it carries no HTTP status — see CL-668)
 *
 * Explicitly NOT covered:
 * - a 503 reporting missing upstream auth
 *   ({@link isUpstreamAuthUnavailableError}), which is deterministic rather
 *   than transient;
 * - LLMNetworkError, even when its cause carries the 5xx a network
 *   intermediary answered with ({@link isNetworkIntermediaryError}): no
 *   provider failed, so rotating would only abandon a warm prompt cache.
 */
export function isProviderCapacityError(error: unknown): boolean {
  const name = extractErrorName(error);
  if (name === 'LLMOverloadedError') return true;
  if (name === 'LLMNetworkError') return false;
  if (isUpstreamAuthUnavailableError(error)) return false;
  if (name === 'LLMInternalError') return true;

  const status = extractHttpStatus(error);

  // Provider request timeouts use the same retry and failover path as capacity.
  if (status === 408 || status === 529 || status === 503 || status === 502)
    return true;

  // HTTP 500 can be transient provider issues. Check the message to avoid
  // misclassifying deterministic server bugs as capacity errors.
  if (status === 500) {
    const message = extractErrorMessage(error) ?? '';
    return (
      /internal server error/i.test(message) ||
      /overloaded/i.test(message) ||
      /service unavailable/i.test(message) ||
      // Anthropic SDK produces "500 {"error":...}" -- treat as transient
      /^500\s/.test(message)
    );
  }

  return false;
}

/**
 * Checks if an error is a rate-limit / throttling error.
 * Handles both LLMThrottlingError (from Gemini/mapped paths) and raw
 * SDK errors (e.g. Anthropic RateLimitError with status 429).
 */
export function isThrottlingError(error: unknown): boolean {
  if (extractHttpStatus(error) === 429) return true;
  if (extractErrorName(error) === 'LLMThrottlingError') return true;
  return false;
}

/**
 * Checks if an error is a NaN/overflow error from model inference.
 * Fireworks returns this when the model weights produce NaN during generation.
 * Not retryable: the same input will consistently trigger the overflow.
 *
 * @param error - Any error object or value
 * @returns True if the error is a NaN/overflow inference error
 */
function isNaNOverflowError(error: unknown): boolean {
  const message = extractErrorMessage(error);
  if (
    message &&
    (/NaN.*not-a-number.*generation/i.test(message) ||
      /floating point NaN/i.test(message))
  ) {
    return true;
  }

  const cause = extractErrorCause(error);
  if (cause && isNaNOverflowError(cause)) return true;

  return false;
}

/**
 * Checks if an error is related to content moderation or provider policy checks
 *
 * @param error - Any error object or value
 * @returns True if the error appears to be a moderation/policy block
 */
export function isContentModerationError(error: unknown): boolean {
  if (extractErrorName(error) === 'LLMContentModerationError') return true;

  if (isContentModerationCode(extractErrorCode(error))) return true;

  if (isContentModerationMessage(extractErrorMessage(error))) return true;

  const cause = extractErrorCause(error);
  if (cause && isContentModerationError(cause)) return true;

  return false;
}

/**
 * Checks whether a provider rejected an LLM tool's JSON Schema.
 *
 * These errors are particularly common for MCP tools sent to custom
 * OpenAI-compatible endpoints that support only a JSON Schema subset.
 */
export function isToolSchemaCompatibilityError(error: unknown): boolean {
  const message = extractErrorMessage(error);
  if (
    message &&
    (/json schema (?:is )?not supported/i.test(message) ||
      /tools?\[\d+\]\.(?:function\.)?parameters.*(?:schema|invalid|not supported|unsupported)/i.test(
        message
      ) ||
      /(?:function|tool).*(?:parameters|schema).*(?:invalid|not supported|unsupported)/i.test(
        message
      ))
  ) {
    return true;
  }

  const cause = extractErrorCause(error);
  if (cause && isToolSchemaCompatibilityError(cause)) return true;

  return false;
}

/**
 * Checks if an error is an HTTP 402 Payment Required response.
 * This covers both upstream provider billing errors (e.g. Fireworks returning
 * 402 with no body) and provider-specific billing messages (insufficient credits,
 * quota exceeded, etc.).
 */
function isPaymentRequiredError(error: unknown): boolean {
  return isHttpStatusError(error, 402);
}

/**
 * Extracts the parsed Factory error body from a 402 response when the
 * backend has tagged it as user-displayable (`displayToUser: true`).
 *
 * SDK errors (e.g. Anthropic APIError) keep their HTTP status line as
 * `.message` and attach the parsed JSON body on `.error`. Other shapes
 * (raw `fetch` Response wrappers, `ResponseError`-style objects) put
 * the body on `.body` or in `.response.data`. We check the canonical
 * SDK shape and fall back to the message-as-JSON shape used by some
 * middleware/log flatteners.
 *
 * Returns the body object iff:
 *   1. The error is HTTP 402.
 *   2. The body contains `displayToUser === true`.
 *
 * Otherwise returns `null`. Callers MUST NOT regex-match on `detail`
 * to make rendering decisions — the `displayToUser` flag is the single
 * source of truth. `isProxyGateForbiddenError` is a deliberate exception: it
 * matches the gate's `code`, and the bare `detail === 'Forbidden'` that older
 * proxies send without `displayToUser`.
 */
function tryParseJsonObject(value: unknown): UnknownRecord | undefined {
  if (typeof value !== 'string') return undefined;
  const match = value.match(/\{[\s\S]*\}/);
  if (!match) return undefined;
  try {
    const parsed: unknown = JSON.parse(match[0]);
    return asRecord(parsed);
    // eslint-disable-next-line factory/require-catch-handling -- silent by design: invalid JSON in the message means there is no displayable body to extract; falling back to undefined is the intended behavior.
  } catch {
    return undefined;
  }
}

const QUOTA_EXHAUSTED_CODES = new Set([
  'insufficient_quota',
  'account_quota_exceeded',
  'billing_error',
  'billing_hard_limit_reached',
  'billing_not_active',
  'credit_balance_too_low',
]);

const QUOTA_DIAGNOSTIC_STATUS_PREFIX =
  /^(?:[1-5]\d{2}\s+|\[[1-5]\d{2}\s+[A-Za-z ]+\]\s*)/;

/**
 * Checks whether an error reports an exhausted spend or usage quota.
 *
 * Use this to distinguish long-lived quota exhaustion from short-lived 429
 * throttling, which should remain retryable.
 */
export function isQuotaExhaustedError(error: unknown): boolean {
  const obj = asRecord(error);
  const rawMessage =
    error instanceof LLMError
      ? LLMError.getLocalDiagnosticMessage(error)
      : extractErrorMessage(error);
  const serializedMessage = rawMessage
    ?.trimStart()
    .replace(QUOTA_DIAGNOSTIC_STATUS_PREFIX, '')
    .trimStart();
  const hasSerializedMessage =
    serializedMessage?.startsWith('{') || serializedMessage?.startsWith('[');
  const messageBody = serializedMessage?.startsWith('{')
    ? tryParseJsonObject(serializedMessage)
    : undefined;
  const sources = [
    obj,
    asRecord(obj?.error),
    asRecord(asRecord(obj?.response)?.error),
    messageBody,
    asRecord(messageBody?.error),
  ];
  if (
    sources.some((source) =>
      ['code', 'type', 'status'].some((key) => {
        const value = source?.[key];
        return (
          typeof value === 'string' &&
          QUOTA_EXHAUSTED_CODES.has(value.toLowerCase())
        );
      })
    )
  )
    return true;
  const messages = [
    hasSerializedMessage ? undefined : serializedMessage,
    ...sources.flatMap((source) => [
      source === obj && hasSerializedMessage ? undefined : source?.message,
      source?.detail,
    ]),
  ];
  if (
    messages.some((message) => {
      if (typeof message !== 'string') return false;
      const diagnosticPrefix =
        message
          .trimStart()
          .replace(QUOTA_DIAGNOSTIC_STATUS_PREFIX, '')
          .split(/[[{]/, 1)[0] ?? '';
      return (
        /\b(?:weekly|monthly|daily)\s*\/?\s*(?:weekly|monthly|daily)?\s*limit\s+exhausted\b/i.test(
          diagnosticPrefix
        ) ||
        /\bquota\s+exhausted\b|check (?:your )?plan and billing|\bbilling (?:hard )?limit\s+(?:(?:has been|was|is)\s+)?(?:reached|exceeded|exhausted)\b|\b(?:reached|exceeded|exhausted)\s+(?:your\s+)?billing (?:hard )?limit\b|\b(?:credits?|balance)\b[^.;]*\b(?:insufficient|exhausted|too low)\b|exhausted your available credits/i.test(
          diagnosticPrefix
        )
      );
    })
  ) {
    return true;
  }

  const cause = extractErrorCause(error);
  if (cause && isQuotaExhaustedError(cause)) return true;

  return false;
}

function extractFactoryErrorBodyShape(
  error: unknown
): UnknownRecord | undefined {
  // Anthropic-SDK / OpenAI-SDK shape: parsed body on `.error`.
  const obj = asRecord(error);
  const sdkBody = asRecord(obj?.error);
  if (sdkBody) return sdkBody;

  // ResponseError-style shape: body fields on the error itself.
  if (obj && (obj.detail !== undefined || obj.displayToUser !== undefined)) {
    return obj;
  }

  // JSON flattened into the message string (some middlewares).
  const message = extractErrorMessage(error);
  const messageBody = tryParseJsonObject(message);
  if (messageBody) return messageBody;

  // Wrapped error: recurse into `.cause` (matches isHttpStatusError).
  const cause = extractErrorCause(error);
  if (cause) return extractFactoryErrorBodyShape(cause);

  return undefined;
}

/** Matches only the proxy's exact public credit-exhaustion 503 body contract. */
export function isProviderCreditsExhaustedError(
  error: unknown,
  modelId: string
): boolean {
  if (
    extractErrorName(error) === 'LLMNetworkError' ||
    extractHttpStatus(error) !== 503
  ) {
    return false;
  }
  const body = extractFactoryErrorBodyShape(error);
  const detail = body?.detail ?? asRecord(body?.error)?.detail;
  return detail === `${modelId}${PROVIDER_CREDITS_EXHAUSTED_MESSAGE_SUFFIX}`;
}

const ProviderErrorMessageSchema = z.object({ message: z.string() });

function extractStructuredProviderErrorMessage(
  error: unknown
): string | undefined {
  const obj = asRecord(error);
  const messageBody = tryParseJsonObject(extractErrorMessage(error));
  for (const body of [
    obj?.error,
    asRecord(obj?.response)?.error,
    messageBody,
    messageBody?.error,
  ]) {
    const parsed = ProviderErrorMessageSchema.safeParse(body);
    if (parsed.success) return parsed.data.message;
  }

  const cause = extractErrorCause(error);
  return cause ? extractStructuredProviderErrorMessage(cause) : undefined;
}

const GoogleRpcErrorSchema = z.object({ status: z.string() });

/**
 * Reads the `status` of a Google RPC error envelope (`{ error: { status } }`).
 * Vertex sends the envelope inside a one-element array, which the Anthropic
 * SDK keeps verbatim on `.error` and flattens into the message.
 */
function extractGoogleRpcErrorStatus(error: unknown): string | undefined {
  const obj = asRecord(error);
  for (const candidate of [
    obj?.error,
    asRecord(obj?.response)?.error,
    tryParseJsonObject(extractErrorMessage(error)),
  ]) {
    const body: unknown = Array.isArray(candidate) ? candidate[0] : candidate;
    const parsed = GoogleRpcErrorSchema.safeParse(asRecord(body)?.error);
    if (parsed.success) return parsed.data.status;
  }

  const cause = extractErrorCause(error);
  return cause ? extractGoogleRpcErrorStatus(cause) : undefined;
}

export function getFactoryDisplayable402Body(
  error: unknown
): FactoryDisplayable402Body | null {
  if (!isPaymentRequiredError(error)) return null;
  const body = extractFactoryErrorBodyShape(error);
  if (!body) return null;
  if (body.displayToUser !== true) return null;
  if (typeof body.detail !== 'string' || body.detail.length === 0) return null;
  return body as FactoryDisplayable402Body;
}

/**
 * Whether a displayable 402 denies the request because the organization has
 * no active plan, as opposed to a usage limit it can wait out or raise.
 */
export function isNoActiveSubscription402Body(
  body: FactoryDisplayable402Body
): boolean {
  if (body.code === PROXY_NO_ACTIVE_SUBSCRIPTION_CODE) return true;
  const [firstLine] = body.detail.trimStart().split('\n', 1);
  return firstLine?.trimEnd() === PROXY_NO_ACTIVE_SUBSCRIPTION_FIRST_LINE;
}

/** Whether a displayable 402 refuses the call because its workstream reached its FSC limit. */
export function isWorkstreamBudgetReached402Body(
  body: FactoryDisplayable402Body
): boolean {
  return body.code === PROXY_WORKSTREAM_BUDGET_REACHED_CODE;
}

/**
 * Whether a displayable 402 refuses every model, so moving to Droid Core
 * cannot unblock it: an enterprise per-user cap, an organization with no
 * plan, or a workstream at its FSC limit. Core costs FSC too, and a swap would
 * also override the admin's model policy behind a misleading notice.
 */
export function isDroidCoreSwapIneligible402Body(
  body: FactoryDisplayable402Body
): boolean {
  return (
    body.reason === FACTORY_402_REASON_USER_OVER_QUOTA ||
    isNoActiveSubscription402Body(body) ||
    isWorkstreamBudgetReached402Body(body)
  );
}

/**
 * Convenience predicate for callers that only need a boolean. Equivalent
 * to `getFactoryDisplayable402Body(error) !== null`.
 *
 * "Factory-displayable 402" replaces the previous regex-based
 * `isFactoryUsageExhaustedError` — the backend now signals this
 * explicitly via the `displayToUser` field on the 402 body, so clients
 * never have to introspect copy.
 */
export function isFactoryDisplayable402(error: unknown): boolean {
  return getFactoryDisplayable402Body(error) !== null;
}

/**
 * Checks if an error is an HTTP 401 Unauthorized response from an LLM provider.
 *
 * This indicates an API key issue (expired, rotated, or invalid credentials).
 * These errors are non-retryable because retrying with the same credentials
 * will always fail — and retrying amplifies the error count in telemetry
 * (Axiom 2026-04: ~111 errors/5d from "401 status code (no body)", 4-5x of
 * which are retry duplicates).
 *
 * Covers:
 * - HTTP 401 status on error object (SDK errors with `.status`/`.statusCode`/`.response.status`/`.response.statusCode`)
 * - "401 ..." prefixed message patterns (e.g. "401 status code (no body)", "401 Unauthorized")
 * - `AuthenticationError` class (Factory internal auth errors)
 * - AWS SDK `CredentialsProviderError`, thrown by the default credential
 *   chain when no link yields an identity (expired SSO session, missing
 *   profile). It carries no HTTP status, so without this it would fall
 *   through to the retryable catch-all and be retried against the same
 *   dead credentials
 * - Any of the above wrapped in `error.cause`
 */
export function isAuthenticationError(error: unknown): boolean {
  if (error instanceof AuthenticationError) return true;
  if (extractErrorName(error) === AWS_CREDENTIALS_PROVIDER_ERROR_NAME) {
    return true;
  }

  const cause = extractErrorCause(error);
  if (cause && isAuthenticationError(cause)) return true;

  return isHttpStatusError(error, 401);
}

/**
 * Returns true when an error is a Factory billing or authentication denial
 * (a Factory-displayable 402 or an authentication failure). Callers use this
 * when a BYOK operation temporarily hops onto a Factory-managed fallback or
 * compaction model so the Factory denial does not masquerade as the user's
 * BYOK failure.
 */
export function isFactoryManagedBillingOrAuthError(error: unknown): boolean {
  return isFactoryDisplayable402(error) || isAuthenticationError(error);
}

/** A custom model credential whose `${VAR}` is unset, raised before any request. */
export function isMissingCredentialsError(error: unknown): boolean {
  if (
    error instanceof AuthenticationError &&
    error.metadata?.reason === 'unresolved_env_var_reference'
  ) {
    return true;
  }
  const cause = extractErrorCause(error);
  return !!cause && isMissingCredentialsError(cause);
}

/**
 * Checks if an error is an HTTP 403 Forbidden response from an LLM provider.
 *
 * This is emitted primarily when the Factory proxy's `enforceModelPolicy`
 * rejects a model for an org (Axiom 2026-04: ~3173 errors/5d from
 * "403 status code (no body)"). Retrying with the same credentials and
 * policy will always fail, and provider rotation does not help when the
 * block originates at the proxy layer rather than the upstream provider.
 *
 * Covers:
 * - HTTP 403 status on error object (SDK errors)
 * - "403 ..." prefixed message patterns (e.g. "403 status code (no body)", "403 Forbidden")
 * - Any of the above wrapped in `error.cause`
 */
function isForbiddenError(error: unknown): boolean {
  return isHttpStatusError(error, 403);
}

function isGoneError(error: unknown): boolean {
  return isHttpStatusError(error, 410);
}

/**
 * Checks if an error is a timeout error (connection or operation timeout).
 * Covers SDK timeout errors (APITimeoutError, TimeoutError), ETIMEDOUT/ECONNRESET
 * network errors, and provider-side timeout messages.
 */
export function isTimeoutError(error: unknown): boolean {
  if (error instanceof LLMStreamIdleTimeoutError) return true;

  const name = extractErrorName(error);
  if (
    name === 'TimeoutError' ||
    name === 'APITimeoutError' ||
    name === 'BodyTimeoutError'
  )
    return true;

  const code = extractErrorCode(error);
  if (
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT'
  )
    return true;

  const message = extractErrorMessage(error);
  if (message) {
    if (/timed?\s*out|ETIMEDOUT|ECONNRESET|connect\s+timeout/i.test(message))
      return true;
  }

  const cause = extractErrorCause(error);
  if (cause && isTimeoutError(cause)) return true;

  return false;
}

const OPENAI_ENCRYPTED_CONTENT_ERROR_PATTERN =
  /(?:encrypted[_ ]content.*(?:organization_id|could not be (?:verified|decrypted|parsed))|could not decrypt.*encrypted[_ ]content|encrypted[_ ]content`? was not issued to this caller|\binvalid encrypted reasoning\b)/i;

/**
 * Checks if an error is a reasoning-block signature validation failure
 * from any provider. All three variants share the same recovery strategy:
 * strip the offending reasoning artifacts from history and retry once.
 *
 * Anthropic patterns:
 *   - "Invalid `signature` in `thinking` block"
 *
 * Gemini patterns:
 *   - "Thought signature is not valid"
 *   - "Function call is missing a thought_signature"
 *   - "Invalid value at 'contents[N].parts[M].thought_signature' (TYPE_BYTES), Base64 decoding failed"
 *   - "Invalid Argument with thought_signature on text parts"
 *   - "missing a `thought_signature`"
 *
 * OpenAI patterns (the receiving endpoint rejects an encrypted reasoning
 * artifact it cannot validate in the current caller or organization context):
 *   - "Encrypted content organization_id did not match the target organization"
 *   - "The encrypted content could not be verified"
 *   - "The encrypted content could not be decrypted or parsed"
 *   - "Could not decrypt the provided encrypted_content"
 *   - "reasoning `encrypted_content` was not issued to this caller"
 *   - "invalid encrypted reasoning"
 *
 * Kimi patterns (Moonshot rejects a replayed `reasoning_details` entry):
 *   - "the reasoning_details at position 2 entry 0 must not contain streaming index"
 */
export function isThinkingSignatureError(error: unknown): boolean {
  // Raised before any request, so no signature was sent; its diagnostic can
  // name a user's variable that reads like a signature failure.
  if (isMissingCredentialsError(error)) return false;
  // Recovery may inspect private diagnostics without exposing them to telemetry.
  const message =
    error instanceof Error
      ? LLMError.getLocalDiagnosticMessage(error)
      : extractErrorMessage(error);
  if (!message) return false;
  return (
    // Anthropic: "Invalid `signature` in `thinking` block"
    /invalid.*signature.*thinking/i.test(message) ||
    // Gemini: "Thought signature is not valid", "thought_signature invalid", etc.
    /thought[-_ ]?signature.*(?:not |in)valid/i.test(message) ||
    // Gemini: "missing a thought_signature", "Invalid value at ... thought_signature"
    /(?:invalid|missing).*thought[-_ ]?signature/i.test(message) ||
    // OpenAI: encrypted reasoning issuer/caller mismatch or verification failure
    OPENAI_ENCRYPTED_CONTENT_ERROR_PATTERN.test(message) ||
    /reasoning_details at position \d+ entry \d+/i.test(message)
  );
}

const THINKING_DISPLAY_REJECTION_PATTERN =
  /thinking\.(?:adaptive|enabled)\.display|thinking-display-updates/;

/**
 * Whether a request sent with `thinking.display: "updates"` was refused
 * because of it: an HTTP 400 naming the display field or its beta. The
 * caller retries once without the display.
 */
export function isPossibleThinkingDisplayRejection(error: unknown): boolean {
  if (extractHttpStatus(error) !== 400) return false;
  return THINKING_DISPLAY_REJECTION_PATTERN.test(
    extractErrorMessage(error) ?? ''
  );
}

const THINKING_BLOCK_BINDING_FIELD_PATTERN = /thinking\.block_binding/i;
const THINKING_BLOCK_BINDING_BETA_PATTERN = /thinking-binding-controls/i;
const THINKING_BLOCK_BINDING_REJECTION_PATTERN =
  /block_binding|thinking-binding-controls/i;

/**
 * Whether an HTTP 400 error is Anthropic's preserved-thinking prefix-binding
 * rejection instructing the caller to send `thinking.block_binding` with the
 * `thinking-binding-controls` beta header.
 */
export function isThinkingBlockBindingRequiredError(error: unknown): boolean {
  if (extractHttpStatus(error) !== 400) return false;
  const message =
    (error instanceof Error
      ? LLMError.getLocalDiagnosticMessage(error)
      : undefined) ?? extractErrorMessage(error);
  if (!message) return false;
  return (
    THINKING_BLOCK_BINDING_FIELD_PATTERN.test(message) &&
    THINKING_BLOCK_BINDING_BETA_PATTERN.test(message)
  );
}

/**
 * Whether an HTTP 400 error rejected a request that already carried
 * `thinking.block_binding` (for example, a proxy rejecting the field or
 * stripping the `thinking-binding-controls` beta header).
 */
export function isThinkingBlockBindingRejectionError(error: unknown): boolean {
  if (extractHttpStatus(error) !== 400) return false;
  const message =
    (error instanceof Error
      ? LLMError.getLocalDiagnosticMessage(error)
      : undefined) ?? extractErrorMessage(error);
  if (!message) return false;
  return THINKING_BLOCK_BINDING_REJECTION_PATTERN.test(message);
}

/**
 * Checks if an error is related to Anthropic's PDF page limit.
 * Anthropic returns a 400 error with "A maximum of 100 PDF pages may be provided"
 * when a PDF exceeds their page limit. This error is deterministic and should not
 * be retried.
 */
function isPdfPageLimitError(error: unknown): boolean {
  const message = extractErrorMessage(error);
  if (!message) return false;
  return /maximum of \d+ PDF pages/i.test(message);
}

/**
 * Derives a bounded `ChatFailureReason` from any thrown value. This is the one
 * classification of an LLM failure: the send-level retry gate, turn
 * completion, transcript copy, the per-attempt client error log, and the
 * terminal outcome metric all read it, so every surface buckets the same error
 * identically. Classification never reads provider-controlled text into the
 * result: only the reason enum escapes.
 *
 * Priority-based, most specific first. Deterministic causes and explicit
 * statuses win over an `LLMError`'s own reason, so a wrapper never makes a
 * billing, policy, size, credential, or throttling failure look like a
 * transient stream fault. SDK errors (Anthropic / OpenAI APIError with
 * `.status`) are classified on equal footing with `ResponseError` /
 * `FetchError`.
 */
export function classifyLlmFailureReason(error: unknown): ChatFailureReason {
  if (isQuotaExhaustedError(error)) {
    return isPaymentRequiredError(error)
      ? ChatFailureReason.PaymentRequired
      : ChatFailureReason.QuotaExhausted;
  }
  if (isPaymentRequiredError(error)) {
    // Factory pre-request billing rejections (`canUseChatModel` -> 402) and
    // upstream-provider 402s share the same wire shape. Surfacing them under
    // their own reason keeps the LLM Traffic dashboard's `invalidRequest`
    // bucket actionable: Factory billing enforcement is working-as-designed
    // and was previously ~67% of the 4xx-class noise.
    return ChatFailureReason.PaymentRequired;
  }
  if (isContentModerationError(error)) {
    return ChatFailureReason.ContentModerationError;
  }
  if (isContextLimitError(error)) {
    return ChatFailureReason.LLMContextExceeded;
  }
  if (isRequestTooLargeError(error)) {
    return ChatFailureReason.RequestTooLarge;
  }
  // Deterministic for this request; status-less variants must not read as
  // transient unknowns.
  if (isThinkingSignatureError(error) || isPdfPageLimitError(error)) {
    return ChatFailureReason.InvalidRequest;
  }
  if (isMissingCredentialsError(error)) {
    return ChatFailureReason.MissingCredentials;
  }
  if (isAuthenticationError(error)) {
    // 401s are caller-class outcomes (expired/rotated/invalid credentials),
    // not Factory infrastructure failures. Carving them out of the generic
    // 4xx fallback lets the CL pod KPI scorecard exclude them from the
    // user-experienced LLM reliability metric without also losing real 400
    // signal.
    return ChatFailureReason.AuthError;
  }
  if (isForbiddenError(error)) {
    // 403s on /api/llm/* are dominated by Factory's own enforcement
    // (`enforceModelPolicy`, banned-substring rejection, allowlist
    // gating) — working-as-designed and not a reliability failure.
    // Keep separate from `invalidRequest` for the same scorecard reason
    // as `authError`.
    return ChatFailureReason.Forbidden;
  }
  if (isGoneError(error)) {
    // Factory's LLM proxies answer requests to disabled endpoints with 410.
    // Keep it separate from `invalidRequest` for the same scorecard reason as
    // `forbidden`.
    return ChatFailureReason.Gone;
  }
  if (isThrottlingError(error)) {
    return ChatFailureReason.Throttling;
  }
  // Everything else an LLMError classifies itself.
  if (error instanceof LLMError) {
    return error.getReason();
  }

  if (isProviderCapacityError(error) || isOverloadedError(error)) {
    return ChatFailureReason.Overloaded;
  }

  // Network / connection errors. Case-insensitive because Bun emits
  // "Fetch failed" (capital F) while Node emits "fetch failed".
  if (error instanceof Error) {
    const message = (error.message || '').toLowerCase();
    if (
      message.includes('fetch failed') ||
      message.includes('connection terminated') ||
      message.includes('terminated') ||
      message.includes('connection error') ||
      message.includes('econnreset') ||
      message.includes('econnrefused') ||
      message.includes('etimedout') ||
      message.includes('enotfound') ||
      message.includes('socket hang up') ||
      message.includes('network request failed')
    ) {
      return ChatFailureReason.NetworkError;
    }
  }

  // Generic HTTP status fallback. Covers SDK APIError (`.status`),
  // ResponseError (`.statusCode`) and FetchError (`.response.status`).
  const status = extractHttpStatus(error);
  if (status !== undefined) {
    if (status >= 400 && status < 500) {
      return ChatFailureReason.InvalidRequest;
    }
    if (status >= 500) {
      return ChatFailureReason.LLMInternalError;
    }
  }

  // Raw Anthropic SSE errors have a provider type but no HTTP status.
  const payload = asRecord(error);
  if (
    !(error instanceof Error) &&
    status === undefined &&
    typeof payload?.type === 'string' &&
    (payload.message === undefined || typeof payload.message === 'string')
  ) {
    return classifyAnthropicError({
      type: payload.type,
      message: extractErrorMessage(error) ?? '',
    }).getReason();
  }

  // Only statusless transport failures may use the timeout/socket fallback.
  // HTTP responses and raw SSE facts retain their authoritative reasons.
  if (
    status === undefined &&
    (isTimeoutError(error) ||
      (error instanceof Error &&
        error.message.toLowerCase().includes('socket connection was closed')))
  ) {
    return ChatFailureReason.NetworkError;
  }

  return ChatFailureReason.Unknown;
}

/**
 * Checks if an error indicates a corporate firewall blocking access to the
 * model endpoint. Enterprise environments (RBC, Morgan Stanley, and various
 * corporate networks) often return HTTP 403 with HTML block pages instead of
 * valid API responses. Not retryable -- the user must allowlist the domain.
 */
function isCorporateFirewallError(error: unknown): boolean {
  const message = extractErrorMessage(error);
  if (
    message &&
    (/Access Denied/i.test(message) ||
      /This Website Has Been Blocked/i.test(message) ||
      /not allowed by.*security policy/i.test(message) ||
      /Account is locked out/i.test(message) ||
      (/<html/i.test(message) && /403/i.test(message)) ||
      (/<!DOCTYPE/i.test(message) && /Forbidden/i.test(message)))
  ) {
    return true;
  }

  const cause = extractErrorCause(error);
  if (cause && isCorporateFirewallError(cause)) return true;

  return false;
}

/**
 * A 403 the Factory proxy issued itself: a provider error the proxy forwarded
 * carries the upstream-error header and is excluded.
 */
function isFactoryIssuedForbiddenError(error: unknown): boolean {
  return (
    isForbiddenError(error) &&
    !extractErrorHeaders(error)?.has(LLM_PROXY_UPSTREAM_ERROR_HEADER)
  );
}

/**
 * Checks for the Factory proxy's stable content-gate code on any route, or the
 * legacy bare `{"detail":"Forbidden"}` compatibility heuristic. The bare body
 * is ambiguous: older gates and current non-gate command-risk rejections can
 * both emit it. A provider error the proxy forwarded is marked by the
 * upstream-error header and is never the gate. Callers must exclude custom
 * (BYOK) models.
 */
export function isProxyGateForbiddenError(error: unknown): boolean {
  if (
    !isFactoryIssuedForbiddenError(error) ||
    isCorporateFirewallError(error)
  ) {
    return false;
  }
  const body = extractFactoryErrorBodyShape(error);
  return (
    body?.code === PROXY_CONTENT_POLICY_CODE ||
    body?.detail === PROXY_FORBIDDEN_MESSAGE
  );
}

/**
 * Checks for the Factory proxy's refusal to serve the requested model: its
 * 400 with the stable code. Over HTTP the upstream-error header excludes a
 * provider error the proxy forwarded. A Responses WebSocket frame carries no
 * such mark, so there the status and code alone decide, as they do for the
 * proxy's 401. Callers must exclude custom (BYOK) models.
 */
export function isProxyInvalidModelError(error: unknown): boolean {
  return (
    isHttpStatusError(error, 400) &&
    !extractErrorHeaders(error)?.has(LLM_PROXY_UPSTREAM_ERROR_HEADER) &&
    extractFactoryErrorBodyShape(error)?.code === PROXY_INVALID_MODEL_CODE
  );
}

/**
 * The sentence the Factory proxy sent when it rejected a reasoning level the
 * organization disabled for the requested model, or undefined for any other
 * error. The sentence is shown as sent: it already names the level and the
 * model. Callers must exclude custom (BYOK) models.
 */
export function getReasoningEffortPolicyRejectionMessage(
  error: unknown
): string | undefined {
  if (!isFactoryIssuedForbiddenError(error)) return undefined;
  const parsed = ProxyReasoningEffortPolicyRejectionBodySchema.safeParse(
    extractFactoryErrorBodyShape(error)
  );
  if (!parsed.success) return undefined;
  const { detail } = parsed.data;
  return detail.trim() !== '' ? detail : undefined;
}

const UPSTREAM_ERROR_CAUSE_PATTERN = /\blast upstream error:\s*([\s\S]*)$/i;
// Credential rejections observed in production `last upstream error` causes:
// OpenAI's "Incorrect API key provided", the OAuth `invalid_grant` code,
// OpenAI's `refresh_token_*` codes, and an authorization server's
// `error_description` about the refresh token. The words "refresh token"
// alone are not a rejection: a refresh request that failed in transit names
// the operation too.
const UPSTREAM_CREDENTIAL_REJECTION_PATTERN =
  /\b(?:incorrect|invalid) api key\b|\binvalid_grant\b|\brefresh_token_(?:expired|invalidated|reused)\b|\berror_description\W+refresh token\b/i;

function extractUpstreamErrorCause(error: unknown): string | undefined {
  const upstreamCause = UPSTREAM_ERROR_CAUSE_PATTERN.exec(
    extractErrorMessage(error) ?? ''
  )?.[1];
  if (upstreamCause !== undefined) return upstreamCause;
  const cause = extractErrorCause(error);
  return cause ? extractUpstreamErrorCause(cause) : undefined;
}

/**
 * Checks whether an upstream `auth_unavailable` is a credential the owner must
 * fix. Gateways also send `auth_unavailable` when every credential is cooling
 * down after transient upstream failures, and then name that failure as the
 * `last upstream error:`. With no such cause the gateway simply has no
 * credential configured; with one, only a cause that itself rejects a
 * credential counts, so connection resets and overloads stay provider
 * failures. An upstream 403 must also not be a firewall block page: callers'
 * own firewall checks see only the gateway's 503.
 */
export function isUpstreamAuthCredentialFailure(error: unknown): boolean {
  if (!isUpstreamAuthUnavailableError(error)) return false;
  const upstreamCause = extractUpstreamErrorCause(error);
  if (upstreamCause === undefined) return true;
  const upstreamError = new Error(upstreamCause);
  return (
    isAuthenticationError(upstreamError) ||
    (isForbiddenError(upstreamError) &&
      !isCorporateFirewallError(upstreamError)) ||
    UPSTREAM_CREDENTIAL_REJECTION_PATTERN.test(upstreamCause)
  );
}

/**
 * Checks if an SDK HTTP 408 or 5xx came from a network hop before the Factory
 * LLM proxy (a customer egress proxy, load balancer, or CDN error page)
 * rather than forwarded from a model provider. Such responses carry only a
 * status: the SDK reports no body (`"502 status code (no body)"`) or folds an
 * HTML page into the message, and the response lacks
 * {@link LLM_PROXY_UPSTREAM_ERROR_HEADER}, which the proxy sets on every
 * provider error it forwards.
 *
 * Only meaningful for the raw SDK error of a request sent to a Factory proxy:
 * a custom model's endpoint never sets the header. Returns false when the
 * error exposes no response headers, because the header's absence cannot be
 * observed then.
 */
export function isNetworkIntermediaryError(error: unknown): boolean {
  const obj = asRecord(error);
  if (
    typeof obj?.status !== 'number' ||
    (obj.status !== 408 && (obj.status < 500 || obj.status > 599)) ||
    !(obj.headers instanceof Headers) ||
    obj.headers.has(LLM_PROXY_UPSTREAM_ERROR_HEADER)
  ) {
    return false;
  }
  const message = extractErrorMessage(error) ?? '';
  return (
    /^\d{3} status code \(no body\)$/.test(message) ||
    /^\d{3}\s+(?:<!doctype\s+html|<html)/i.test(message)
  );
}

function isDnsLookupError(error: unknown): boolean {
  const code = extractErrorCode(error);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return true;

  const message = extractErrorMessage(error);
  if (message && /ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(message)) return true;

  const cause = extractErrorCause(error);
  return cause ? isDnsLookupError(cause) : false;
}

/**
 * Checks if an error indicates a DNS resolution failure or complete network
 * unreachability (the machine cannot reach the model endpoint at all).
 * Not retryable -- the user must fix DNS/network.
 */
function isDnsOrConnectionError(error: unknown): boolean {
  if (isDnsLookupError(error)) return true;
  const code = extractErrorCode(error);
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return true;

  const message = extractErrorMessage(error);
  if (message && /Unable to connect/i.test(message)) return true;

  const cause = extractErrorCause(error);
  return cause ? isDnsOrConnectionError(cause) : false;
}

/**
 * The first of `codes` found as the error code of an error, its body, or
 * anything in its cause chain.
 */
export function findErrorCode<T extends string>(
  error: unknown,
  codes: readonly T[]
): T | undefined {
  const code = extractErrorCode(error);
  const match = codes.find((candidate) => candidate === code);
  if (match) return match;
  const cause = extractErrorCause(error);
  return cause ? findErrorCode(cause, codes) : undefined;
}

const TRANSIENT_CONNECTION_CODES: readonly string[] = [
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
];

/**
 * Checks for transient transport codes anywhere in an error's cause chain.
 * This predicate deliberately carries no retry policy: callers decide whether
 * the transport failure is retryable in their own execution context.
 */
export function hasTransientConnectionCode(error: unknown): boolean {
  const code = extractErrorCode(error);
  if (code !== undefined && TRANSIENT_CONNECTION_CODES.includes(code)) {
    return true;
  }

  const cause = extractErrorCause(error);
  return cause ? hasTransientConnectionCode(cause) : false;
}

const TLS_CERTIFICATE_ERROR_CODES: readonly string[] = [
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  // Since 1.4.5, Bun rejects a chain whose trusted root breaks its own
  // extensions: a v3 root with neither basicConstraints nor keyCertSign, an
  // EKU without serverAuth, a pathlen violation, policyConstraints, or a
  // critical extension it does not handle (e.g. CRL distribution points).
  'INVALID_PURPOSE',
  'PATH_LENGTH_EXCEEDED',
  'NO_EXPLICIT_POLICY',
  'UNHANDLED_CRITICAL_EXTENSION',
];

/**
 * Checks if an error indicates a TLS certificate verification failure.
 * Common with corporate MITM/SSL inspection proxies that inject untrusted root
 * CAs. Not retryable -- the user must configure NODE_EXTRA_CA_CERTS or trust
 * the corporate CA.
 */
function isTlsCertificateError(error: unknown): boolean {
  const code = extractErrorCode(error);
  if (code !== undefined && TLS_CERTIFICATE_ERROR_CODES.includes(code)) {
    return true;
  }

  const message = extractErrorMessage(error);
  if (
    message &&
    (/certificate verification/i.test(message) ||
      /UNABLE_TO_VERIFY_LEAF_SIGNATURE/i.test(message) ||
      /self.signed certificate/i.test(message) ||
      /CERT_HAS_EXPIRED/i.test(message) ||
      /DEPTH_ZERO_SELF_SIGNED_CERT/i.test(message) ||
      /unable to get local issuer certificate/i.test(message))
  ) {
    return true;
  }

  const cause = extractErrorCause(error);
  if (cause && isTlsCertificateError(cause)) return true;

  return false;
}

/**
 * Bounded cause of a network-path failure: something between the machine and
 * the endpoint intercepts the request, or the machine cannot reach it at all.
 * These failures share `networkError` / `unknown` with transient transport
 * faults, so this tells them apart for retry, completion, copy, and metrics.
 */
export function classifyNetworkFailureCause(
  error: unknown
): NetworkFailureCause | undefined {
  if (isCorporateFirewallError(error)) return NetworkFailureCause.Firewall;
  if (isTlsCertificateError(error)) return NetworkFailureCause.Tls;
  if (isDnsLookupError(error)) return NetworkFailureCause.Dns;
  return isDnsOrConnectionError(error)
    ? NetworkFailureCause.Connect
    : undefined;
}

/**
 * Reasons whose failure may succeed when the same request is sent again. The
 * retry gate and turn completion both read this, so a reason counts as a
 * provider outage exactly when it is worth retrying.
 */
export function isTransientLlmFailureReason(
  reason: ChatFailureReason
): boolean {
  return [
    ChatFailureReason.Throttling,
    ChatFailureReason.Overloaded,
    ChatFailureReason.NetworkError,
    ChatFailureReason.StreamError,
    ChatFailureReason.InvalidResponseData,
    ChatFailureReason.LLMInternalError,
    ChatFailureReason.Unknown,
  ].includes(reason);
}

/**
 * Whether an HTTP status is a deterministic client error that should not be
 * retried. Request timeouts (408) and throttling (429) remain retryable.
 */
export function isNonRetryableClientStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Whether the same request is worth sending again, read from
 * {@link classifyLlmFailureReason}. The checks before the reason cover
 * deterministic failures whose reason they share with transient ones.
 */
export function isRetryableLLMError(error: unknown): boolean {
  if (extractErrorHeaders(error)?.get('x-should-retry') === 'false')
    return false;
  // Empty-response errors carry their own retry decision: the thrower caps
  // per-send empty retries and marks deterministic refusals non-retryable.
  if (error instanceof LLMEmptyResponseError) return error.shouldRetry();
  if (
    isAbortError(error) ||
    isUpstreamAuthUnavailableError(error) ||
    isNaNOverflowError(error) ||
    classifyNetworkFailureCause(error) !== undefined
  ) {
    return false;
  }
  // Remaining raw 4xx responses are deterministic whatever their body says;
  // request timeouts (408) and throttling (429) stay retryable.
  const status = extractHttpStatus(error);
  if (
    !(error instanceof LLMError) &&
    status !== undefined &&
    isNonRetryableClientStatus(status)
  ) {
    return false;
  }
  if (!isTransientLlmFailureReason(classifyLlmFailureReason(error))) {
    return false;
  }
  // Classified errors keep their own decision, e.g. a host-limit cut that
  // already used its one retry.
  return !(error instanceof LLMError) || error.shouldRetry();
}

/**
 * Whether an error is non-retryable on the same endpoint but may succeed
 * on a different provider via rotation.
 * Pass the provider that produced the failed attempt; omission preserves
 * generic recovery only and disables provider-specific classification.
 */
export function isRetryableOnAnotherProvider(
  error: unknown,
  apiProvider?: ApiProvider
): boolean {
  if (extractErrorHeaders(error)?.get('x-should-retry') === 'false')
    return false;
  if (extractHttpStatus(error) === 404) return true;
  if (isContentModerationError(error)) return true;
  if (isNaNOverflowError(error)) return true;
  if (
    apiProvider === ApiProvider.BEDROCK_ANTHROPIC &&
    extractHttpStatus(error) === 400 &&
    extractStructuredProviderErrorMessage(error) ===
      'The provided model identifier is invalid.'
  ) {
    return true;
  }
  // Vertex denies a model the Factory project is not enrolled for (for
  // example, publisher data sharing disabled); other providers can serve it.
  if (
    apiProvider === ApiProvider.VERTEX_ANTHROPIC &&
    extractHttpStatus(error) === 403 &&
    extractGoogleRpcErrorStatus(error) === 'PERMISSION_DENIED'
  ) {
    return true;
  }
  return false;
}

/**
 * Pull empty-response telemetry from an error or its cause chain (the
 * compaction Summarizer wraps {@link LLMEmptyResponseError} in a MetaError),
 * so the compaction-end log/metric can record *why* the summary was empty —
 * burn (`length`/`max-tokens`), refusal (`content-filter`), or transient
 * empty (`none`) — turning post-deploy verification into a single query.
 */
export function extractEmptyResponseTelemetry(
  error: unknown
): EmptyResponseTelemetry | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (current instanceof LLMEmptyResponseError) {
      return {
        failureReason: current.stopReason ?? 'none',
        outputTokens: current.outputTokens,
        length: current.thinkingContentLength,
        attempt: current.emptyAttempts,
      };
    }
    current = extractErrorCause(current);
  }
  return undefined;
}

/**
 * Whether (and why) a failed Auto Model turn should retry on the next
 * router fallback candidate.
 *
 * The router, not the user, chose the failing model, so any failure that
 * another candidate could serve rotates, including deterministic ones such
 * as a 400 for a deprecated or rejected model. Send-level retryability is
 * the wrong test here: it asks whether the same request can succeed on the
 * same model, and a deterministic 400 is exactly the case where it cannot.
 *
 * Excluded are explicit server retry vetoes and failures no candidate can fix,
 * because every candidate goes
 * through the same client, network, and Factory account (user abort,
 * authentication, DNS/TLS/firewall), and failures whose dedicated
 * agent-loop recovery owns them (Factory billing 402 via the Droid Core
 * swap, context limit via compaction). A host-limit cut that reaches the
 * caller has used its send-level retry, and every candidate runs under the
 * same host limit, so it ends the turn instead.
 */
export function getAutoModelFallbackReason(error: unknown): string | undefined {
  if (
    extractErrorHeaders(error)?.get('x-should-retry') === 'false' ||
    error instanceof LLMHostDurationLimitError ||
    isAbortError(error) ||
    isAuthenticationError(error) ||
    classifyNetworkFailureCause(error) !== undefined ||
    isFactoryDisplayable402(error) ||
    isContextLimitError(error) ||
    isRequestTooLargeError(error)
  ) {
    return undefined;
  }
  if (isToolSchemaCompatibilityError(error)) return 'tool_schema';
  return isRetryableLLMError(error) ? 'retry_exhausted' : 'model_specific';
}

/**
 * True when a 400 names `fallback_credit_token`, meaning the credit could not
 * be redeemed (malformed, expired, wrong organization, or not valid for the
 * retry model). The documented recovery is to re-send without the token and
 * treat the credit as forfeited, so the turn still completes.
 */
export function isFallbackCreditRejection(error: unknown): boolean {
  const message = extractErrorMessage(error);
  return message !== undefined && /fallback_credit_token/i.test(message);
}

/**
 * The facts of a failed model request, read from the error once: the HTTP
 * status, the network-path cause, and whether a managed error response carried
 * {@link LLM_PROXY_UPSTREAM_ERROR_HEADER}, which the proxy sets on provider
 * errors it forwards. The per-request client failure counter and the terminal
 * turn record share these request facts. The turn record separately falls back
 * to AWS `$metadata` for status, and keeps a firewall cause only for a 403 or
 * an absent status.
 *
 * `upstreamErrorHeader` is `undefined` where it cannot be observed: BYOK
 * endpoints never set it, mid-stream failures have no HTTP response, and a
 * synthesized Responses WebSocket rejection is not a proxy response.
 */
export function classifyLlmRequestFailure(
  error: unknown,
  { isCustomModel }: { isCustomModel: boolean }
): {
  status: number | undefined;
  networkCause: NetworkFailureCause | undefined;
  upstreamErrorHeader: boolean | undefined;
} {
  const status = extractHttpStatus(error);
  const headers = extractErrorHeaders(error);
  const observable =
    !isCustomModel &&
    status !== undefined &&
    !headers?.has(RESPONSES_WS_REJECTION_HEADER);
  return {
    status,
    networkCause: classifyNetworkFailureCause(error),
    upstreamErrorHeader: observable
      ? headers?.has(LLM_PROXY_UPSTREAM_ERROR_HEADER)
      : undefined,
  };
}

/**
 * HTTP facts a provider mapper kept on the error, or on a cause: an agent-loop
 * recovery that gives up rethrows a new error wrapping the mapped one.
 */
function extractRetainedHttpFailureFacts(
  error: unknown
): LlmHttpFailureFacts | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    const facts = LLMError.getHttpFailureFacts(current);
    if (facts) return facts;
    current = extractErrorCause(current);
  }
  return undefined;
}

/**
 * Raw AWS SDK status and exception name, for telemetry only. Kept out of
 * {@link extractHttpStatus} because retries use it.
 */
function extractAwsServiceError(
  error: unknown
): { status: number; name: string | undefined } | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (
    typeof current === 'object' &&
    current !== null &&
    !seen.has(current)
  ) {
    seen.add(current);
    const metadata = asRecord(asRecord(current)?.$metadata);
    if (typeof metadata?.httpStatusCode === 'number') {
      return {
        status: metadata.httpStatusCode,
        name: extractErrorName(current),
      };
    }
    current = extractErrorCause(current);
  }
  return undefined;
}

/**
 * The HTTP status of a failed model request, for telemetry: the response's,
 * else the AWS SDK's `$metadata` (raw send errors carry it only there), else
 * the status a provider mapper kept when its mapped error carries none, as
 * Google's throttling error does.
 */
export function extractFailureHttpStatus(error: unknown): number | undefined {
  return (
    extractHttpStatus(error) ??
    extractAwsServiceError(error)?.status ??
    extractRetainedHttpFailureFacts(error)?.failureStatus
  );
}

/** Node, undici and Bun transport failure codes. */
const TRANSPORT_FAILURE_ERROR_CODES: readonly string[] = [
  ...TRANSIENT_CONNECTION_CODES,
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  // A TLS handshake that failed
  'EPROTO',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
];

/** Bun's code when the configured proxy answers CONNECT with an error status. */
const PROXY_TUNNEL_ERROR_CODE = 'ERR_PROXY_TUNNEL';

/** Closed so provider- or user-controlled text never reaches telemetry. */
const RECORDED_FAILURE_ERROR_CODES = [
  ...TRANSPORT_FAILURE_ERROR_CODES,
  PROXY_TUNNEL_ERROR_CODE,
  ...TLS_CERTIFICATE_ERROR_CODES,
  // Recorded only: the certificate check matches this failure by its message,
  // so a provider body carrying the code cannot turn off retries.
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  // Provider and gateway request codes
  'auth_unavailable',
  'invalid_api_key',
  'model_not_found',
  'context_length_exceeded',
  ...QUOTA_EXHAUSTED_CODES,
  'content_filter',
  'cyber_policy',
  'moderation_blocked',
  // AWS exception names: those the Bedrock runtime client models, and two
  // unmodeled ones for a rejected credential
  'AccessDeniedException',
  'ConflictException',
  'InternalServerException',
  'ModelErrorException',
  'ModelNotReadyException',
  'ModelStreamErrorException',
  'ModelTimeoutException',
  'ResourceNotFoundException',
  'ServiceQuotaExceededException',
  'ServiceUnavailableException',
  'ThrottlingException',
  'ValidationException',
  'ExpiredTokenException',
  'UnrecognizedClientException',
];

function classifyLlmFailureDetail(
  error: unknown,
  {
    isCustomModel,
    modelId,
    leasedCredentialFailure,
    apiKeyHelperTimeout,
  }: LlmFailureFactsInput
): LlmFailureDetail {
  if (apiKeyHelperTimeout === true) return LlmFailureDetail.ApiKeyHelperTimeout;
  if (leasedCredentialFailure === true)
    return LlmFailureDetail.LeasedCredential;
  if (isUpstreamAuthCredentialFailure(error)) {
    return LlmFailureDetail.UpstreamCredentialFailure;
  }
  if (isUpstreamAuthUnavailableError(error)) {
    return LlmFailureDetail.UpstreamCredentialsCoolingDown;
  }
  // The Bedrock resolver also gives this reason when a required credential
  // source is missing: the credentials command, AWS_BEARER_TOKEN_BEDROCK, or a
  // hosted resolver.
  if (
    extractErrorName(error) === AWS_CREDENTIALS_PROVIDER_ERROR_NAME ||
    (error instanceof AuthenticationError &&
      error.metadata?.reason === 'aws_credentials_unavailable')
  ) {
    return LlmFailureDetail.AwsCredentialChain;
  }
  // Only the gate's code: the legacy bare `Forbidden` body is also sent by
  // non-gate rejections, and a BYOK endpoint never runs the gate.
  if (
    !isCustomModel &&
    isProxyGateForbiddenError(error) &&
    extractFactoryErrorBodyShape(error)?.code === PROXY_CONTENT_POLICY_CODE
  ) {
    return LlmFailureDetail.FactoryContentGate;
  }
  const displayable402 = getFactoryDisplayable402Body(error);
  if (displayable402) {
    return isNoActiveSubscription402Body(displayable402)
      ? LlmFailureDetail.FactoryNoSubscription
      : LlmFailureDetail.FactoryAllowance;
  }
  if (
    modelId !== undefined &&
    isProviderCreditsExhaustedError(error, modelId)
  ) {
    return LlmFailureDetail.ProviderCreditsExhausted;
  }
  if (isQuotaExhaustedError(error)) return LlmFailureDetail.ProviderBilling;
  if (isProviderCapacityError(error)) return LlmFailureDetail.ProviderCapacity;
  return LlmFailureDetail.Unknown;
}

/** Details only Factory's own responses carry, on either route. */
function isFactoryResponseDetail(detail: LlmFailureDetail): boolean {
  return (
    detail === LlmFailureDetail.FactoryContentGate ||
    detail === LlmFailureDetail.FactoryAllowance ||
    detail === LlmFailureDetail.FactoryNoSubscription ||
    detail === LlmFailureDetail.ProviderCreditsExhausted
  );
}

/**
 * Whether the client's own transport set one of `codes`: the `code` of an
 * Error in the cause chain that holds no response body. An SDK error copies
 * the provider's code from the body, and a mapped stream error keeps the
 * received frame as its cause; neither says which connection failed.
 */
function hasClientTransportErrorCode(
  error: unknown,
  codes: readonly string[]
): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    const code =
      'error' in current || 'response' in current
        ? undefined
        : getErrorCode(current);
    if (code !== undefined && codes.includes(code)) return true;
    current = extractErrorCause(current);
  }
  return false;
}

/** A managed send wraps the first intermediary response it retries. */
function hasNetworkIntermediaryError(error: unknown): boolean {
  if (isNetworkIntermediaryError(error)) return true;
  const cause = extractErrorCause(error);
  return cause ? hasNetworkIntermediaryError(cause) : false;
}

function classifyLlmFailureOrigin(
  error: unknown,
  {
    status,
    networkCause,
    detail,
    isCustomModel,
    upstreamErrorHeader,
  }: {
    status: number | undefined;
    networkCause: NetworkFailureCause | undefined;
    detail: LlmFailureDetail;
    isCustomModel: boolean;
    upstreamErrorHeader: boolean | undefined;
  }
): LlmFailureOrigin {
  if (
    networkCause === NetworkFailureCause.Firewall ||
    hasClientTransportErrorCode(error, [PROXY_TUNNEL_ERROR_CODE]) ||
    (!isCustomModel && hasNetworkIntermediaryError(error))
  ) {
    return LlmFailureOrigin.NetworkIntermediary;
  }
  if (isFactoryResponseDetail(detail)) return LlmFailureOrigin.Factory;
  if (networkCause !== undefined) return LlmFailureOrigin.LocalTransport;
  if (status === undefined) {
    // No response arrived: the connection was refused, reset, unreachable,
    // timed out, or failed its TLS handshake on the way to the endpoint.
    return hasClientTransportErrorCode(error, TRANSPORT_FAILURE_ERROR_CODES)
      ? LlmFailureOrigin.LocalTransport
      : LlmFailureOrigin.Unknown;
  }
  // The lease is requested from Factory before any model request is sent.
  if (detail === LlmFailureDetail.LeasedCredential) {
    return LlmFailureOrigin.Factory;
  }
  if (isCustomModel) return LlmFailureOrigin.Provider;
  // A missing header does not place the failure: a Factory error and an
  // unmarked response from a hop in front of the proxy both lack it.
  if (upstreamErrorHeader === true) return LlmFailureOrigin.Provider;
  return LlmFailureOrigin.Unknown;
}

/**
 * Bounded, content-free facts about the model request failure that ended a
 * turn. Facts no existing predicate establishes are `'unknown'`.
 */
export function classifyLlmFailureFacts(
  error: unknown,
  input: LlmFailureFactsInput
): LlmFailureFacts {
  const { isCustomModel } = input;
  const httpFacts = extractRetainedHttpFailureFacts(error);
  const {
    networkCause: requestNetworkCause,
    upstreamErrorHeader: responseUpstreamErrorHeader,
  } = classifyLlmRequestFailure(error, { isCustomModel });
  const upstreamErrorHeader =
    responseUpstreamErrorHeader ??
    (isCustomModel ? undefined : httpFacts?.upstreamErrorHeader);
  const aws = extractAwsServiceError(error);
  const status = extractFailureHttpStatus(error);
  // Provider errors can contain the same firewall wording, as Azure's
  // invalid-key 401 does. Keep this hint only for 403 or an absent status, as
  // completion classification does.
  const observedNetworkCause = requestNetworkCause ?? httpFacts?.networkCause;
  const networkCause =
    observedNetworkCause === NetworkFailureCause.Firewall &&
    status !== undefined &&
    status !== 403
      ? undefined
      : observedNetworkCause;
  const errorDetail = classifyLlmFailureDetail(error, input);
  const detail =
    errorDetail === LlmFailureDetail.Unknown
      ? (httpFacts?.factory402Detail ?? errorDetail)
      : errorDetail;
  return {
    failureReason: classifyLlmFailureReason(error),
    failureStatus: status ?? 'unknown',
    failureNetworkCause: networkCause ?? 'unknown',
    failureErrorCode:
      findErrorCode(error, RECORDED_FAILURE_ERROR_CODES) ??
      RECORDED_FAILURE_ERROR_CODES.find((code) => code === aws?.name) ??
      'unknown',
    failureOrigin: classifyLlmFailureOrigin(error, {
      status,
      networkCause,
      detail,
      isCustomModel,
      upstreamErrorHeader,
    }),
    failureRoute: isCustomModel
      ? LlmFailureRoute.Byok
      : LlmFailureRoute.Managed,
    failureDetail: detail,
    ...(upstreamErrorHeader !== undefined ? { upstreamErrorHeader } : {}),
  };
}
