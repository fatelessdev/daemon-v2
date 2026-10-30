import {
  LLMError,
  LLMThrottlingError,
  ResponsesWsTransportError,
  classifyLlmFailureReason,
  extractHttpStatus,
  isContextLimitError,
  isRequestTooLargeError,
} from '@factory/droid-core/llms/errors';
import { logWarn } from '@factory/logging';
import { isAbortError } from '@factory/utils/function';

import { logFailedLLMRequestToS3 } from '@/utils/logFailedLLMRequestToS3';

import type { HandleLlmErrorRequest } from '@factory/droid-core/llms/client/types';

/**
 * Handler for logging LLM errors during streaming.
 * Logs warnings and optionally sends failed requests to S3.
 */
export function handleLlmError({
  error,
  attempt,
  model,
  apiProvider,
  rawRequest,
  provider,
  sessionId,
  assistantMessageId,
  isS3LoggingEnabled,
  allowContextLimitS3Logging,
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
    statusCode: extractHttpStatus(error),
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
    // Whether the failed request is eligible for S3 upload; reuses the shared
    // `isEnabled` field instead of adding a new LogMetadata key.
    isEnabled: isS3LoggingEnabled,
  });

  if (
    isS3LoggingEnabled &&
    ((!isContextLimitError(error) && !isRequestTooLargeError(error)) ||
      allowContextLimitS3Logging)
  ) {
    void logFailedLLMRequestToS3({
      error,
      rawRequest,
      sessionId,
      assistantMessageId,
      model,
      provider,
      ...(apiProvider && { apiProvider }),
    });
  }
}
