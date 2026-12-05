import {
  LLMError,
  LLMThrottlingError,
  ResponsesWsTransportError,
  classifyLlmFailureReason,
  extractFailureHttpStatus,
} from '@factory/droid-core/llms/errors';
import { logInfo, logWarn } from '@factory/logging';
import { isAbortError } from '@factory/utils/function';

import type {
  HandleLlmErrorRequest,
  SendMessagePlatform,
} from '@factory/droid-core/llms/client/types';

/**
 * Handler for logging LLM errors during streaming.
 */
export function handleLlmError({
  error,
  attempt,
  model,
  apiProvider,
  provider,
  assistantMessageId,
  upstreamRequestId,
  streamDiagnostics,
  connectionId,
  upstreamResponseId,
}: HandleLlmErrorRequest): void {
  // Skip logging for user-initiated aborts (defensive: shouldn't be called for aborts)
  if (isAbortError(error)) {
    return;
  }

  // Log the error with structured fields for Axiom filtering
  logWarn('[LLM] LLM error', {
    attempt,
    modelId: model,
    providerType: provider,
    ...(apiProvider && { apiProvider }),
    // Provider errors can embed response bodies derived from user content, so
    // retain only bounded classification instead of logging the full cause.
    // `error.name` is set explicitly by our error classes and survives
    // minification; `constructor.name` does not.
    errorName: error instanceof Error ? error.name : 'unknown',
    failureReason: classifyLlmFailureReason(error),
    statusCode: extractFailureHttpStatus(error),
    ...(error instanceof LLMError && {
      isRetryable: error.shouldRetry(),
    }),
    ...(error instanceof LLMThrottlingError &&
      error.retryAfterMs !== undefined && {
        retryAfterMs: error.retryAfterMs,
      }),
    ...(error instanceof ResponsesWsTransportError && {
      reason: error.transportReason,
      code: error.closeCode,
    }),
    ...(streamDiagnostics && {
      type: streamDiagnostics.streamLastEventType,
      count: streamDiagnostics.streamEventCount,
      streamLastEventToEndMs: streamDiagnostics.streamLastEventToEndMs,
      streamSawTerminalEvent: streamDiagnostics.streamSawTerminalEvent,
      streamDeliveredContent: streamDiagnostics.streamDeliveredContent,
    }),
    assistantMessageId,
    connectionId,
    upstreamResponseId,
    upstreamRequestId:
      upstreamRequestId ?? streamDiagnostics?.upstreamRequestId,
  });
}

/**
 * Logs the wait the retry runner hands to its timer before a model retry. The
 * attempt's `[LLM] LLM error` record is written before the wait is chosen, in
 * the same synchronous step of the runner, so the wait gets its own record and
 * no other request's record is written between the two. A wait belongs to the
 * closest earlier error record with its assistant message id and attempt. The
 * exception is an error `handleLlmError` skips as an abort while the runner
 * still retries it: that wait has no error record, and the closest earlier one
 * with its keys, if any, belongs to another retry loop or send.
 * Those keys alone can repeat, because one message id can cover more than one
 * retry loop, each counting attempts from 1: the thinking-display fallback and
 * the one resend after a rejected leased or `apiKeyHelper` token run a send
 * again, a caller can send again under an id it reuses, and sends that name
 * their id from the millisecond they start can start in the same one.
 */
export function logLlmRetryWait({
  attempt,
  error,
  waitMs,
  modelId,
  apiProvider,
  assistantMessageId,
}: Parameters<
  NonNullable<SendMessagePlatform['onLlmRetryScheduled']>
>[0]): void {
  logInfo('[LLM] Retry wait scheduled', {
    attempt,
    modelId,
    ...(apiProvider && { apiProvider }),
    assistantMessageId,
    delay: Math.round(waitMs),
    failureReason: classifyLlmFailureReason(error),
    statusCode: extractFailureHttpStatus(error),
  });
}
