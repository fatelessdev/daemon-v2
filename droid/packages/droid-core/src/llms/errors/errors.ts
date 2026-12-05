import { LogMetadata } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { ChatFailureReason } from '../../core/enums';
import { LanguageModelFinishReason } from '../../streaming/enums';
import {
  DEFAULT_STREAMING_ERROR_MESSAGE,
  LLM_THROTTLING_ERROR_MESSAGE,
  LLM_TEXT_FIELDS_TOO_LARGE_ERROR_MESSAGE,
  LLM_REQUEST_TOO_LARGE_ERROR_MESSAGE,
  LLM_PROVIDER_ERROR_MESSAGE,
  OVERLOADED_ERROR_MESSAGE,
  LLM_NETWORK_ERROR_MESSAGE,
  INVALID_REQUEST_MESSAGE,
  LLM_CONTENT_MODERATION_ERROR_MESSAGE,
  LLM_CONTEXT_LIMIT_ERROR_MESSAGE,
  LLM_EMPTY_RESPONSE_DIAGNOSTIC,
  LLM_EMPTY_RESPONSE_CUT_OFF_ERROR_MESSAGE,
  LLM_EMPTY_RESPONSE_ERROR_MESSAGE,
  LLM_EMPTY_RESPONSE_OUTPUT_BUDGET_ERROR_MESSAGE,
  LLM_OUTPUT_DEGENERATION_ERROR_MESSAGE,
  LLM_HOST_DURATION_LIMIT_ERROR_MESSAGE,
  LLM_GATEWAY_LONG_RESPONSE_RESET_ERROR_MESSAGE,
} from './constants';

import type { LlmHttpFailureFacts, LlmSentModel } from './types';
import type { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';

/**
 * Error that occurs we encounter a known type of error in the language model.
 * Known errors are specified in the errors directory.
 */
export class LLMError extends MetaError {
  /**
   * Diagnostics kept out of `message`, `stack`, and JSON serialization.
   * Text remains local-only; only the bounded HTTP facts and the sent model
   * may reach turn telemetry. Keyed on any `Error`, including credential
   * failures.
   */
  private static readonly localDiagnostics = new WeakMap<
    Error,
    {
      message?: string;
      httpFailureFacts?: LlmHttpFailureFacts;
      sentModel?: LlmSentModel;
    }
  >();

  private isRetryable: boolean = false;

  private humanReadableMessage: string;

  private reason: ChatFailureReason;

  constructor({
    reason,
    isRetryable,
    humanReadableMessage,
    internalMessage,
    cause,
    metadata,
  }: {
    reason: ChatFailureReason;
    isRetryable: boolean;
    humanReadableMessage?: string;
    internalMessage?: string;
    cause?: unknown;
    metadata?: LogMetadata;
  }) {
    if (!reason) {
      throw new MetaError('reason is required');
    }

    const internalMessageWithDefault =
      internalMessage ||
      humanReadableMessage ||
      DEFAULT_STREAMING_ERROR_MESSAGE;
    super(internalMessageWithDefault, { cause, ...(metadata || {}) });
    this.reason = reason;
    this.isRetryable = isRetryable;
    this.humanReadableMessage =
      humanReadableMessage ?? DEFAULT_STREAMING_ERROR_MESSAGE;
    LLMError.withLocalDiagnosticMessage(this, internalMessageWithDefault);

    this.name = 'LLMError';
    Object.setPrototypeOf(this, LLMError.prototype);
  }

  public getReason(): ChatFailureReason {
    return this.reason;
  }

  public shouldRetry(): boolean {
    return this.isRetryable;
  }

  public getHumanReadableMessage(): string {
    return this.humanReadableMessage;
  }

  /**
   * Returns the local diagnostic attached to any error, or `error.message`
   * when none was attached. The text may contain provider-controlled content
   * or configuration identifiers: use only for local, user-visible surfaces
   * (transcript notices, exec stdout), never telemetry.
   */
  static getLocalDiagnosticMessage(error: Error): string {
    return LLMError.localDiagnostics.get(error)?.message ?? error.message;
  }

  static withLocalDiagnosticMessage<T extends Error>(
    error: T,
    message: string
  ): T {
    LLMError.localDiagnostics.set(error, {
      ...LLMError.localDiagnostics.get(error),
      message,
    });
    return error;
  }

  static getHttpFailureFacts(error: Error): LlmHttpFailureFacts | undefined {
    return LLMError.localDiagnostics.get(error)?.httpFailureFacts;
  }

  static withHttpFailureFacts<T extends Error>(
    error: T,
    httpFailureFacts: LlmHttpFailureFacts
  ): T {
    LLMError.localDiagnostics.set(error, {
      ...LLMError.localDiagnostics.get(error),
      httpFailureFacts,
    });
    return error;
  }

  /** The model the failed send was for, when the sender recorded it. */
  static getSentModel(error: Error): LlmSentModel | undefined {
    return LLMError.localDiagnostics.get(error)?.sentModel;
  }

  static withSentModel<T extends Error>(error: T, sentModel: LlmSentModel): T {
    LLMError.localDiagnostics.set(error, {
      ...LLMError.localDiagnostics.get(error),
      sentModel,
    });
    return error;
  }

  /**
   * Returns diagnostic text that may contain provider-controlled content.
   * Use only for local, user-visible BYOK diagnostics, never telemetry.
   */
  public getLocalDiagnosticMessage(): string {
    return LLMError.getLocalDiagnosticMessage(this);
  }

  public withLocalDiagnosticMessage(message: string): this {
    return LLMError.withLocalDiagnosticMessage(this, message);
  }
}
export class LLMUnknownError extends LLMError {
  constructor({ cause }: { cause?: unknown } = {}) {
    super({
      reason: ChatFailureReason.Unknown,
      isRetryable: true,
      cause,
    });
    this.name = 'LLMUnknownError';
    Object.setPrototypeOf(this, LLMUnknownError.prototype);
  }
}
export class LLMThrottlingError extends LLMError {
  /** Server-suggested retry delay in milliseconds, parsed from Google's RetryInfo or error message. */
  retryAfterMs?: number;

  constructor({
    message,
    cause,
    retryAfterMs,
  }: {
    message: string;
    cause?: unknown;
    retryAfterMs?: number;
  }) {
    super({
      reason: ChatFailureReason.Throttling,
      isRetryable: true,
      humanReadableMessage: LLM_THROTTLING_ERROR_MESSAGE,
      internalMessage: message,
      cause,
    });
    this.name = 'LLMThrottlingError';
    this.retryAfterMs = retryAfterMs;
    Object.setPrototypeOf(this, LLMThrottlingError.prototype);
  }
}
export class LLMTextFieldsTooLargeError extends LLMError {
  constructor({ cause }: { cause?: unknown } = {}) {
    super({
      reason: ChatFailureReason.TextFieldsTooLarge,
      isRetryable: false,
      humanReadableMessage: LLM_TEXT_FIELDS_TOO_LARGE_ERROR_MESSAGE,
      cause,
    });
    this.name = 'LLMTextFieldsTooLargeError';
    Object.setPrototypeOf(this, LLMTextFieldsTooLargeError.prototype);
  }
}
/**
 * The provider or proxy refused the request body by size (HTTP 413), not the
 * token window. Not retryable at the send level; the agent loop still applies
 * its bounded context-limit compaction recovery to it.
 */
export class LLMRequestTooLargeError extends LLMError {
  constructor({ cause }: ErrorOptions = {}) {
    super({
      reason: ChatFailureReason.RequestTooLarge,
      isRetryable: false,
      humanReadableMessage: LLM_REQUEST_TOO_LARGE_ERROR_MESSAGE,
      cause,
    });
    this.name = 'LLMRequestTooLargeError';
    Object.setPrototypeOf(this, LLMRequestTooLargeError.prototype);
  }
}
export class LLMStreamError extends LLMError {
  constructor({
    cause,
    retryable = true,
    humanReadableMessage = LLM_PROVIDER_ERROR_MESSAGE,
  }: {
    cause?: unknown;
    retryable?: boolean;
    humanReadableMessage?: string;
  } = {}) {
    super({
      reason: ChatFailureReason.StreamError,
      isRetryable: retryable,
      humanReadableMessage,
      cause,
    });
    this.name = 'LLMStreamError';
    Object.setPrototypeOf(this, LLMStreamError.prototype);
  }
}

/**
 * An OpenAI-compatible gateway reported that its own HTTP/2 connection to the
 * upstream provider reset mid-response. Retried like any stream failure,
 * except once an attempt has streamed past the replay cost cap in
 * `classifyStreamErrorAtHostLimit`, where a retry would regenerate and bill
 * the whole response again.
 */
export class LLMGatewayStreamResetError extends LLMStreamError {
  constructor({
    afterLongResponse = false,
    cause,
  }: { afterLongResponse?: boolean; cause?: unknown } = {}) {
    super({
      cause,
      ...(afterLongResponse
        ? {
            retryable: false,
            humanReadableMessage: LLM_GATEWAY_LONG_RESPONSE_RESET_ERROR_MESSAGE,
          }
        : {}),
    });
    this.name = 'LLMGatewayStreamResetError';
    Object.setPrototypeOf(this, LLMGatewayStreamResetError.prototype);
  }
}

/**
 * Transport-level failure on the OpenAI Responses WebSocket path (connect,
 * mid-turn socket drop, idle timeout, malformed frame, stale connection
 * authorization). Distinct from HTTP-status-like turn rejections, which
 * surface as `OpenAI.APIError`.
 * Retryable: the session reconnects (or disables itself and the engine
 * falls back to the HTTP transport) on the next attempt.
 */
export class ResponsesWsTransportError extends LLMError {
  constructor({
    transportReason,
    internalMessage,
    cause,
    closeCode,
    closeReason,
  }: {
    transportReason: ResponsesWsTransportError['transportReason'];
    internalMessage: string;
    cause?: unknown;
    closeCode?: number;
    closeReason?: string;
  }) {
    super({
      reason: ChatFailureReason.StreamError,
      isRetryable: true,
      humanReadableMessage: LLM_PROVIDER_ERROR_MESSAGE,
      internalMessage,
      cause,
    });
    this.name = 'ResponsesWsTransportError';
    this.transportReason = transportReason;
    this.closeCode = closeCode;
    this.closeReason = closeReason;
    Object.setPrototypeOf(this, ResponsesWsTransportError.prototype);
  }

  public readonly closeCode?: number;

  public readonly closeReason?: string;

  public readonly transportReason:
    | 'connect_failed'
    /** A turn stopped waiting for a handshake that is still in progress. */
    | 'connect_pending'
    | 'socket_closed'
    | 'idle_timeout'
    | 'authorization_rejected'
    | 'protocol';
}

/** A managed pre-stream rejection that is safe to replay over HTTP. */
export class ResponsesWsHttpFallbackError extends MetaError {
  constructor(rejection: Error) {
    super('Responses WebSocket rejection requires HTTP fallback', {
      cause: rejection,
    });
    this.name = 'ResponsesWsHttpFallbackError';
    Object.setPrototypeOf(this, ResponsesWsHttpFallbackError.prototype);
  }
}
export class LLMOverloadedError extends LLMError {
  constructor({ cause }: { cause?: unknown } = {}) {
    super({
      reason: ChatFailureReason.Overloaded,
      isRetryable: true,
      humanReadableMessage: OVERLOADED_ERROR_MESSAGE,
      cause,
    });
    this.name = 'LLMOverloadedError';
    Object.setPrototypeOf(this, LLMOverloadedError.prototype);
  }
}
export class LLMNetworkError extends LLMError {
  constructor({ cause }: { cause?: unknown } = {}) {
    super({
      reason: ChatFailureReason.NetworkError,
      isRetryable: true,
      humanReadableMessage: LLM_NETWORK_ERROR_MESSAGE,
      cause,
    });
    this.name = 'LLMNetworkError';
    Object.setPrototypeOf(this, LLMNetworkError.prototype);
  }
}

/**
 * A managed stream the proxy ended at its stream deadline. Every attempt runs
 * under the same deadline, so the thrower allows one retry on the same
 * provider and marks a repeat cut non-retryable.
 */
export class LLMHostDurationLimitError extends LLMError {
  constructor({ retryable, cause }: { retryable: boolean; cause?: unknown }) {
    super({
      reason: ChatFailureReason.NetworkError,
      isRetryable: retryable,
      humanReadableMessage: LLM_HOST_DURATION_LIMIT_ERROR_MESSAGE,
      cause,
    });
    this.name = 'LLMHostDurationLimitError';
    Object.setPrototypeOf(this, LLMHostDurationLimitError.prototype);
  }
}

/** An active provider stream stopped producing protocol events. */
export class LLMStreamIdleTimeoutError extends LLMError {
  constructor({ idleTimeoutMs }: { idleTimeoutMs: number }) {
    super({
      reason: ChatFailureReason.NetworkError,
      isRetryable: true,
      humanReadableMessage: LLM_NETWORK_ERROR_MESSAGE,
      internalMessage: 'LLM stream timed out while waiting for the next event',
      metadata: { timeout: idleTimeoutMs },
    });
    this.name = 'LLMStreamIdleTimeoutError';
    Object.setPrototypeOf(this, LLMStreamIdleTimeoutError.prototype);
  }
}

export class LLMOutputDegenerationError extends LLMError {
  public readonly cycleLength: number;

  public readonly repetitionCount: number;

  constructor({
    cycleLength,
    repetitionCount,
  }: {
    cycleLength: number;
    repetitionCount: number;
  }) {
    super({
      reason: ChatFailureReason.OutputDegeneration,
      isRetryable: false,
      humanReadableMessage: LLM_OUTPUT_DEGENERATION_ERROR_MESSAGE,
      internalMessage: 'LLM output entered an exact repetition cycle',
      metadata: {
        size: cycleLength,
        count: repetitionCount,
      },
    });
    this.name = 'LLMOutputDegenerationError';
    this.cycleLength = cycleLength;
    this.repetitionCount = repetitionCount;
    Object.setPrototypeOf(this, LLMOutputDegenerationError.prototype);
  }
}

export class LLMInternalError extends LLMError {
  constructor({ cause }: { cause?: unknown } = {}) {
    super({
      reason: ChatFailureReason.LLMInternalError,
      isRetryable: true,
      humanReadableMessage: LLM_PROVIDER_ERROR_MESSAGE,
      cause,
    });
    this.name = 'LLMInternalError';
    Object.setPrototypeOf(this, LLMInternalError.prototype);
  }
}

export class LLMInvalidRequestError extends LLMError {
  constructor({ message, cause }: { message: string; cause?: unknown }) {
    super({
      reason: ChatFailureReason.InvalidRequest,
      isRetryable: false,
      internalMessage: message,
      humanReadableMessage: INVALID_REQUEST_MESSAGE,
      cause,
    });
    this.name = 'LLMInvalidRequestError';
    Object.setPrototypeOf(this, LLMInvalidRequestError.prototype);
  }
}

export class LLMContentModerationError extends LLMError {
  /**
   * Provider-supplied refusal category, when available (e.g. Anthropic's
   * `reasoning_extraction`, `cyber`, `bio`). Used by callers to branch
   * messaging and by logs/metrics to distinguish refusal types.
   */
  public readonly refusalCategory?: string;

  /**
   * Provider-supplied human-readable explanation, when available. Per
   * Anthropic's docs the wording is not stable; treat as opaque diagnostic
   * text and do not parse it programmatically.
   */
  public readonly refusalExplanation?: string;

  /**
   * Model the provider recommends retrying on directly, when it supplied one.
   * Anthropic sets this only when a configured server-side fallback could not
   * run (rate-limited/overloaded), so it means a direct retry may succeed.
   */
  public readonly recommendedModel?: string;

  /**
   * Provider-minted credit token that makes one client-driven retry of this
   * declined turn free. Held on the error so the retry can echo it, and
   * deliberately kept out of `metadata` so it is never logged.
   */
  public readonly creditToken?: string;

  /**
   * True when the provider expects the retry to echo the refused response's
   * content back as an assistant prefill. Redeeming a credit without doing so
   * fails the body match, so callers that cannot echo must skip the credit.
   */
  public readonly hasPrefillClaim?: boolean;

  /**
   * Models that already ran and declined during this turn, including any the
   * provider's own server-side chain attempted. A client-driven retry must skip
   * these: re-asking a model that just declined the same request wastes a turn.
   */
  public readonly attemptedModels?: readonly string[];

  constructor({
    cause,
    refusalCategory,
    refusalExplanation,
    recommendedModel,
    creditToken,
    hasPrefillClaim,
    attemptedModels,
    apiProvider,
    upstreamRequestId,
    upstreamResponseId,
  }: {
    cause?: unknown;
    refusalCategory?: string;
    refusalExplanation?: string;
    recommendedModel?: string;
    creditToken?: string;
    hasPrefillClaim?: boolean;
    attemptedModels?: readonly string[];
    apiProvider?: string;
    upstreamRequestId?: string;
    upstreamResponseId?: string;
  } = {}) {
    super({
      reason: ChatFailureReason.ContentModerationError,
      isRetryable: false,
      humanReadableMessage: LLM_CONTENT_MODERATION_ERROR_MESSAGE,
      cause,
      metadata: {
        ...(refusalCategory ? { refusalCategory } : {}),
        ...(refusalExplanation ? { refusalExplanation } : {}),
        ...(recommendedModel ? { recommendedModel } : {}),
        ...(apiProvider ? { apiProvider } : {}),
        ...(upstreamRequestId ? { upstreamRequestId } : {}),
        ...(upstreamResponseId ? { upstreamResponseId } : {}),
      },
    });
    this.refusalCategory = refusalCategory;
    this.refusalExplanation = refusalExplanation;
    this.recommendedModel = recommendedModel;
    this.creditToken = creditToken;
    this.hasPrefillClaim = hasPrefillClaim;
    this.attemptedModels = attemptedModels;
    this.name = 'LLMContentModerationError';
    Object.setPrototypeOf(this, LLMContentModerationError.prototype);
  }
}
export class LLMContextLengthExceededError extends LLMError {
  constructor({ cause }: { cause?: unknown } = {}) {
    super({
      reason: ChatFailureReason.LLMContextExceeded,
      isRetryable: false,
      humanReadableMessage: LLM_CONTEXT_LIMIT_ERROR_MESSAGE,
      cause,
    });
    this.name = 'LLMContextLengthExceededError';
    Object.setPrototypeOf(this, LLMContextLengthExceededError.prototype);
  }
}

/**
 * A 200 stream that produced no usable assistant output. Retryability is
 * decided by the thrower (`assertNonEmptyLLMResponse`): per-send empty
 * retries are capped. Refusals (`content-filter` stop reason) are not
 * raised as this error; they surface as `LLMContentModerationError` via
 * the post-stream mapping in `sendMessage`.
 */
export class LLMEmptyResponseError extends LLMError {
  constructor({
    retryable,
    stopReason,
    outputTokens,
    thinkingContentLength,
    modelId,
    providerName,
    emptyAttempts,
  }: {
    retryable: boolean;
    stopReason?: LanguageModelFinishReason;
    outputTokens?: number;
    thinkingContentLength?: number;
    modelId: string;
    providerName: ModelProvider;
    emptyAttempts: number;
  }) {
    super({
      reason: ChatFailureReason.EmptyResponse,
      isRetryable: retryable,
      humanReadableMessage: LLMEmptyResponseError.messageFor(stopReason),
      internalMessage: LLM_EMPTY_RESPONSE_DIAGNOSTIC,
      metadata: {
        // LogMetadata schema: `reason` = mapped finish reason of the empty
        // stream, `length` = thinking/reasoning character length.
        reason: stopReason ?? 'none',
        outputTokens: outputTokens ?? 0,
        length: thinkingContentLength ?? 0,
        modelId,
        modelProvider: providerName,
        attempt: emptyAttempts,
      },
    });
    this.name = 'LLMEmptyResponseError';
    this.stopReason = stopReason;
    this.outputTokens = outputTokens;
    this.thinkingContentLength = thinkingContentLength;
    this.emptyAttempts = emptyAttempts;
    this.modelId = modelId;
    Object.setPrototypeOf(this, LLMEmptyResponseError.prototype);
  }

  private static messageFor(
    stopReason: LanguageModelFinishReason | undefined
  ): string {
    if (stopReason === LanguageModelFinishReason.Length) {
      return LLM_EMPTY_RESPONSE_OUTPUT_BUDGET_ERROR_MESSAGE;
    }
    if (
      stopReason === undefined ||
      stopReason === LanguageModelFinishReason.Unknown
    ) {
      return LLM_EMPTY_RESPONSE_CUT_OFF_ERROR_MESSAGE;
    }
    return LLM_EMPTY_RESPONSE_ERROR_MESSAGE;
  }

  /** Mapped finish reason of the empty stream, when the provider sent one. */
  public readonly stopReason?: LanguageModelFinishReason;

  /** The model that actually produced the empty stream (post-rotation). */
  public readonly modelId: string;

  /** Output tokens reported for the empty stream. */
  public readonly outputTokens?: number;

  /** Thinking/reasoning content length captured before the empty result. */
  public readonly thinkingContentLength?: number;

  /** How many empty streams this send produced (including this one). */
  public readonly emptyAttempts: number;
}

export class LLMInvalidResponseDataError extends LLMError {
  constructor() {
    super({
      reason: ChatFailureReason.InvalidResponseData,
      isRetryable: true,
    });
    this.name = 'LLMInvalidResponseDataError';
    Object.setPrototypeOf(this, LLMInvalidResponseDataError.prototype);
  }
}
