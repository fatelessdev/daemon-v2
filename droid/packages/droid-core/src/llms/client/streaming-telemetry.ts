import {
  LLM_PROXY_DEFAULT_STREAM_DEADLINE_MS,
  ResponsesWsCloseReason,
} from '@factory/common/api/llm-proxy';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  ChatCompletionReasoningField,
  type ApiProvider,
  type ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  logWarn,
  type LogMetadata,
  Metric,
  type MetricLabels,
  Metrics,
} from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';
import { parseStreamDeadlineHeader } from '@factory/utils/llm';

import { ChatFailureReason } from '../../core/enums';
import {
  classifyLlmFailureReason,
  LLMGatewayStreamResetError,
  LLMHostDurationLimitError,
  LLMNetworkError,
  LLMStreamIdleTimeoutError,
  ResponsesWsTransportError,
} from '../errors';
import { parseChatCompletionReasoningDetails } from '../provider/openai/chunk-schema';
import {
  getStreamingThinkingOrReasoningContent,
  hasStreamingOutput,
  hasStreamingThinkingOrReasoningContent,
  isEmptyResponseError,
} from './chunk-processing';

import type {
  ManagedStreamCompletion,
  StreamAttemptTracker,
  StreamingState,
  StreamTruncationRetryState,
} from './types';
import type { APIRequest, MiddlewareNext } from '@anthropic-ai/sdk';
import type { LLMMessageCallType } from '@factory/common/llm';
import type { SettingsOrigin } from '@factory/runtime/settings';
import type { FetchLike } from '@factory/utils/api/types';
import type OpenAI from 'openai';

const STREAM_STALL_WARNING_MS = 90_000;

/** `response` with a body that reports each chunk of bytes as it arrives. */
function watchBodyBytes(
  response: Response,
  onBytes: (chunk: Uint8Array) => void
): Response {
  if (!response.body) return response;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, output) {
        if (chunk.byteLength > 0) onBytes(chunk);
        output.enqueue(chunk);
      },
    })
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Observes response bytes before the Anthropic SDK discards SSE heartbeats.
 * Pass `middleware` as a per-request SDK middleware; the SDK remains
 * responsible for parsing events and propagating stream errors.
 */
export function createAnthropicStreamActivityMonitor() {
  let lastActivityAt = Date.now();
  return {
    getLastActivityAt: () => lastActivityAt,
    async middleware(
      request: APIRequest,
      next: MiddlewareNext
    ): Promise<Response> {
      return watchBodyBytes(await next(request), () => {
        lastActivityAt = Date.now();
      });
    },
  };
}

interface ResponseActivity {
  lastActivityAt: number;
  /** Set by {@link watchForSseDone}: the line being read, and the marker. */
  done?: { decoder: TextDecoder; line: string; seen: boolean };
}

const responseActivity = new WeakMap<Response, ResponseActivity>();

/** The SSE end marker as the OpenAI SDK reads it, byte order mark included. */
const SSE_DONE_LINE = /^\uFEFF?data: ?\[DONE\]$/;

/**
 * A fetch whose responses record when their bytes last arrived, for an SDK
 * that discards SSE comments and has no per-request middleware, as the OpenAI
 * SDK does. Read it with {@link getResponseLastActivityAt}.
 */
export function withResponseActivity(fetch: FetchLike): FetchLike {
  return async (input, init) => {
    const activity: ResponseActivity = { lastActivityAt: Date.now() };
    const response = watchBodyBytes(await fetch(input, init), (chunk) => {
      activity.lastActivityAt = Date.now();
      const { done } = activity;
      if (!done || done.seen) return;
      const text = done.line + done.decoder.decode(chunk, { stream: true });
      const lines = text.split(/\r\n|\r|\n/);
      const rest = lines.pop() ?? '';
      // A longer line cannot be the marker, so only a short one is kept.
      done.line = rest.length > 16 ? '\0' : rest;
      done.seen = lines.some((line) => SSE_DONE_LINE.test(line));
    });
    responseActivity.set(response, activity);
    return response;
  };
}

/** When a response from {@link withResponseActivity} last received bytes. */
function getResponseLastActivityAt(response: Response): number | undefined {
  return responseActivity.get(response)?.lastActivityAt;
}

/** Whether the body read since this call carried a `data: [DONE]` line. */
function watchForSseDone(response: Response): () => boolean {
  const activity = responseActivity.get(response);
  if (!activity) return () => false;
  activity.done ??= { decoder: new TextDecoder(), line: '', seen: false };
  const { done } = activity;
  return () => done.seen || SSE_DONE_LINE.test(done.line);
}

/**
 * Bounds inactivity between iterator events. Supply transport activity when
 * the provider SDK filters heartbeats before yielding events. A function
 * `idleTimeoutMs` is read before each wait, so the bound can follow what the
 * consumer saw in the previous event.
 */
export async function* withStreamIdleTimeout<T>(
  stream: AsyncIterable<T>,
  {
    idleTimeoutMs,
    onTimeout,
    getLastActivityAt,
  }: {
    idleTimeoutMs: number | (() => number);
    onTimeout: () => void;
    getLastActivityAt?: () => number;
  }
): AsyncGenerator<T, void, undefined> {
  const iterator = stream[Symbol.asyncIterator]();
  const status = { finished: false, timedOut: false };

  try {
    while (true) {
      const waitStartedAt = Date.now();
      const waitIdleTimeoutMs =
        typeof idleTimeoutMs === 'function' ? idleTimeoutMs() : idleTimeoutMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        iterator.next(),
        new Promise<never>((_resolve, reject) => {
          const checkDeadline = () => {
            const lastActivityAt = Math.max(
              waitStartedAt,
              getLastActivityAt?.() ?? waitStartedAt
            );
            const remainingMs =
              waitIdleTimeoutMs - (Date.now() - lastActivityAt);
            if (remainingMs > 0) {
              timer = setTimeout(checkDeadline, remainingMs);
              return;
            }
            status.timedOut = true;
            reject(
              new LLMStreamIdleTimeoutError({
                idleTimeoutMs: waitIdleTimeoutMs,
              })
            );
            onTimeout();
          };
          timer = setTimeout(checkDeadline, waitIdleTimeoutMs);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });

      if (result.done) {
        status.finished = true;
        return;
      }
      yield result.value;
    }
  } finally {
    if (!status.finished && !status.timedOut) {
      await iterator.return?.();
    }
  }
}

const COMPLETION_GRACE_EXPIRED = Symbol('completionGraceExpired');

function createCompletionExpiration(completionGraceMs: number): {
  promise: Promise<typeof COMPLETION_GRACE_EXPIRED>;
  timer: ReturnType<typeof setTimeout>;
} {
  const { promise, resolve } =
    Promise.withResolvers<typeof COMPLETION_GRACE_EXPIRED>();
  const timer = setTimeout(() => {
    resolve(COMPLETION_GRACE_EXPIRED);
  }, completionGraceMs);
  return { promise, timer };
}

/**
 * Wraps provider streams whose semantic terminal event may precede transport
 * EOF. Use it to yield through semantic completion, drain trailing events, and
 * bound transport teardown with `onCompletionGraceExpired`.
 *
 * Pre-completion iterator errors propagate. After semantic completion, iterator
 * errors call `onPostCompletionError` and are suppressed.
 */
export async function* withStreamCompletionGrace<T>(
  stream: AsyncIterable<T>,
  {
    completionGraceMs,
    isTerminalEvent,
    onCompletionGraceExpired,
    onPostCompletionError,
  }: {
    completionGraceMs: number;
    isTerminalEvent: (event: T) => boolean;
    onCompletionGraceExpired: () => void;
    onPostCompletionError: (error: unknown) => void;
  }
): AsyncGenerator<T, void, undefined> {
  const iterator = stream[Symbol.asyncIterator]();
  let completionTimer: ReturnType<typeof setTimeout> | undefined;
  let completionExpiration:
    | Promise<typeof COMPLETION_GRACE_EXPIRED>
    | undefined;
  let shouldCloseIterator = true;

  try {
    while (true) {
      let result: IteratorResult<T> | typeof COMPLETION_GRACE_EXPIRED;

      try {
        result = completionExpiration
          ? await Promise.race([completionExpiration, iterator.next()])
          : await iterator.next();
      } catch (error) {
        if (completionExpiration) {
          onPostCompletionError(error);
          return;
        }
        throw error;
      }

      if (result === COMPLETION_GRACE_EXPIRED) {
        shouldCloseIterator = false;
        onCompletionGraceExpired();
        return;
      }

      if (result.done) {
        shouldCloseIterator = false;
        return;
      }

      if (!completionExpiration) {
        const terminal = isTerminalEvent(result.value);
        yield result.value;
        if (terminal) {
          const expiration = createCompletionExpiration(completionGraceMs);
          completionExpiration = expiration.promise;
          completionTimer = expiration.timer;
        }
      }
    }
  } finally {
    if (completionTimer) clearTimeout(completionTimer);
    if (shouldCloseIterator) {
      await iterator.return?.();
    }
  }
}

/** Usage arrives in its own chunk after `finish_reason`, so allow a slow close. */
const CHAT_COMPLETIONS_COMPLETION_GRACE_MS = 5_000;

/**
 * Guards one Chat Completions attempt. It ends the attempt after
 * `llmRequestTimeout` without response bytes and, once the wire
 * `finish_reason` arrives (not `state.stopReason`, which text-encoded
 * tool-call recovery sets), ends a transport that then stalls and keeps the
 * answer. A custom model's stream also counts as finished by `data: [DONE]`,
 * for endpoints that never send `finish_reason`.
 */
export function guardChatStream(
  deps: { settings: { getLlmRequestTimeout(): number } },
  customModel: object | null | undefined
) {
  let response: Response | undefined;
  let sawDone = () => false;
  let finished = false;
  let deadline = 0;

  async function* watch<T extends OpenAI.Chat.ChatCompletionChunk>(
    stream: AsyncIterable<T> & { controller?: AbortController },
    getCompletion: () => Pick<
      ManagedStreamCompletion,
      'modelId' | 'modelProvider' | 'apiProvider'
    >
  ): AsyncGenerator<T, void, undefined> {
    const idleTimeoutMs = deps.settings.getLlmRequestTimeout();
    try {
      for await (const chunk of withStreamIdleTimeout(stream, {
        // After the finish, trailing chunks share one fixed window.
        idleTimeoutMs: () =>
          finished ? deadline - performance.now() : idleTimeoutMs,
        getLastActivityAt: () =>
          (!finished && response && getResponseLastActivityAt(response)) || 0,
        onTimeout: () => stream.controller?.abort(),
      })) {
        if (chunk.choices?.some((choice) => choice.finish_reason)) {
          finished = true;
          deadline ||= performance.now() + CHAT_COMPLETIONS_COMPLETION_GRACE_MS;
        }
        yield chunk;
      }
    } catch (error) {
      if (!finished || !(error instanceof LLMStreamIdleTimeoutError)) {
        throw error;
      }
      const { modelId, modelProvider, apiProvider } = getCompletion();
      logWarn('[LLM] Chat Completions transport outlived its close grace', {
        modelId,
        modelProvider,
        apiProvider,
        reason: 'completion_grace_expired',
      });
    }
  }

  return {
    /** Takes the attempt's response from the SDK's `withResponse()`. */
    attach: <R extends { response: Response }>(result: R): R => {
      response = result.response;
      if (customModel) sawDone = watchForSseDone(result.response);
      return result;
    },
    watch,
    completion: () => ({
      sawTerminalEvent: finished || sawDone(),
      customModelRequiresTerminalEvent: getFlag(
        FactoryFeatureFlags.ByokChatCompletionsTerminalEvent
      ),
      message: 'Chat Completions stream ended without a finish reason',
    }),
  };
}

export function createStreamAttemptTracker({
  model,
  provider,
  attempt,
  sessionId,
  assistantMessageId,
  getApiProvider,
  onStall = (metadata) => {
    const { streamLastEventType, streamEventCount, ...rest } = metadata;
    logWarn('[LLM] Stream appears stalled', {
      ...rest,
      type: streamLastEventType,
      count: streamEventCount,
    });
  },
}: {
  model: string;
  provider: ModelProvider;
  attempt: number;
  sessionId: string;
  assistantMessageId: string;
  getApiProvider?: () => ApiProvider | undefined;
  onStall?: (metadata: {
    modelId: string;
    modelProvider: ModelProvider;
    apiProvider?: ApiProvider;
    attempt: number;
    sessionId: string;
    assistantMessageId: string;
    streamLastEventType?: string;
    streamEventCount: number;
    streamLastEventToWarningMs: number;
    streamSawTerminalEvent: boolean;
    streamDeliveredContent: boolean;
    upstreamRequestId?: string;
  }) => void;
}): StreamAttemptTracker {
  const startedAt = Date.now();
  let lastEventAt: number | undefined;
  let lastEventType: string | undefined;
  let eventCount = 0;
  let sawTerminalEvent = false;
  let deliveredContent = false;
  let upstreamRequestId: string | undefined;
  let finished = false;
  let warned = false;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;

  const clearStallTimer = () => {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    }
  };

  const scheduleStallWarning = () => {
    clearStallTimer();
    if (warned || finished) return;
    stallTimer = setTimeout(() => {
      warned = true;
      const now = Date.now();
      onStall({
        modelId: model,
        modelProvider: provider,
        apiProvider: getApiProvider?.(),
        attempt,
        sessionId,
        assistantMessageId,
        streamLastEventType: lastEventType,
        streamEventCount: eventCount,
        streamLastEventToWarningMs: now - (lastEventAt ?? startedAt),
        streamSawTerminalEvent: sawTerminalEvent,
        streamDeliveredContent: deliveredContent,
        upstreamRequestId,
      });
    }, STREAM_STALL_WARNING_MS);
  };

  scheduleStallWarning();

  return {
    recordEvent(eventType, options) {
      lastEventAt = Date.now();
      lastEventType = eventType;
      eventCount += 1;
      deliveredContent ||= options?.deliveredContent ?? false;
      sawTerminalEvent ||= options?.terminal ?? false;
      scheduleStallWarning();
    },
    setUpstreamRequestId(value) {
      upstreamRequestId = value;
    },
    finish() {
      if (!finished) {
        finished = true;
        clearStallTimer();
      }
      return {
        streamLastEventType: lastEventType,
        streamEventCount: eventCount,
        streamLastEventToEndMs:
          lastEventAt === undefined ? undefined : Date.now() - lastEventAt,
        streamSawTerminalEvent: sawTerminalEvent,
        streamDeliveredContent: deliveredContent,
        upstreamRequestId,
      };
    },
  };
}

export function createTimeToFirstTokenRecorder({
  model,
  provider,
  isSpecMode,
  messageCallType,
  modelSource,
  streamStartTime,
  getApiProvider,
  getBaseUrl,
  onRecord,
}: {
  model: string;
  provider: ModelProvider;
  isSpecMode: boolean;
  messageCallType?: LLMMessageCallType;
  modelSource?: SettingsOrigin;
  streamStartTime: number;
  getApiProvider?: () => ApiProvider | undefined;
  getBaseUrl?: () => string | undefined;
  /**
   * Fired once per request with the measured time-to-first-token in
   * milliseconds. Hosts accumulate these samples to surface a per-run TTFT
   * (e.g. eval metrics) alongside the Axiom histogram below.
   */
  onRecord?: (ttftMs: number) => void;
}): () => void {
  let recorded = false;

  return () => {
    if (recorded) {
      return;
    }
    recorded = true;
    const ttftMs = Date.now() - streamStartTime;
    const metricDimensions: MetricLabels = {
      modelId: model,
      modelProvider: provider,
      isSpecMode,
      surface: 'factory-cli',
      ...(messageCallType ? { messageCallType } : {}),
      ...(modelSource ? { source: modelSource } : {}),
    };
    const apiProvider = getApiProvider?.();
    if (apiProvider) {
      metricDimensions.apiProvider = apiProvider;
    }
    const baseUrl = getBaseUrl?.();
    if (baseUrl) {
      metricDimensions.baseUrl = baseUrl;
    }
    Metrics.recordHistogram(
      Metric.CHAT_CLIENT_TIME_TO_FIRST_TOKEN,
      ttftMs / 1000,
      metricDimensions
    );
    onRecord?.(ttftMs);
  };
}

export function hasOpenAIChatTimeToFirstTokenDelta(
  choice: OpenAI.Chat.ChatCompletionChunk.Choice
): boolean {
  const delta = choice.delta as Record<string, unknown> | undefined;
  return Boolean(
    delta?.content ||
    delta?.tool_calls ||
    delta?.[ChatCompletionReasoningField.Reasoning] ||
    delta?.[ChatCompletionReasoningField.ReasoningContent] ||
    parseChatCompletionReasoningDetails(delta?.reasoning_details).length > 0
  );
}

export function logProviderResponseDiagnostics({
  state,
  model,
  providerName,
  wasAborted,
}: {
  state: StreamingState;
  model: string;
  providerName: ModelProvider;
  wasAborted: boolean;
}): void {
  if (isEmptyResponseError(state, wasAborted)) {
    logWarn('[LLM] 200 OK response body was empty — treating as empty turn', {
      modelId: model,
      modelProvider: providerName,
    });
  }

  const thinkingOrReasoningContent =
    getStreamingThinkingOrReasoningContent(state);
  if (
    hasStreamingOutput(state) ||
    !hasStreamingThinkingOrReasoningContent(state) ||
    wasAborted
  ) {
    return;
  }

  logWarn(
    '[LLM] Response contained only thinking content with no text or tool calls',
    {
      modelId: model,
      modelProvider: providerName,
      outputTokens: state.usage.outputTokens,
      length: thinkingOrReasoningContent?.trim().length ?? 0,
      reason: state.stopReason,
    }
  );
}

/**
 * The client times an attempt from before the request reaches the host, so a
 * cut at the host's limit measures close to the limit rather than exactly at
 * it. The margin absorbs that difference.
 */
const HOST_DURATION_LIMIT_MARGIN_MS = 5_000;

/**
 * Extended deadlines start at 1200s, so an attempt cut after this ran past
 * the default deadline. Regenerating such a response from scratch rarely
 * finishes and would double a call that already took 20 to 29 minutes.
 * This relies on every extended deadline starting above it, which the
 * server's stream-deadline policy test asserts.
 */
const EXTENDED_DEADLINE_CUT_MIN_MS =
  LLM_PROXY_DEFAULT_STREAM_DEADLINE_MS + 60_000;

/**
 * A Factory-hosted proxy ends a still-streaming response at the deadline its
 * response advertised, or at the default when none was advertised. A
 * customer-hosted Prem runs without that limit.
 */
export function resolveHostDeadlineMs(
  hasHostDurationLimit: boolean,
  headers: Headers | undefined
): number | undefined {
  if (!hasHostDurationLimit) return undefined;
  return (
    parseStreamDeadlineHeader(headers) ?? LLM_PROXY_DEFAULT_STREAM_DEADLINE_MS
  );
}

function isProxyDeadlineClose(error: unknown): boolean {
  return (
    error instanceof ResponsesWsTransportError &&
    error.transportReason === 'socket_closed' &&
    error.closeReason === ResponsesWsCloseReason.TurnDeadline
  );
}

export function createStreamTruncationRetryState(): StreamTruncationRetryState {
  return { hostLimitCuts: 0 };
}

/**
 * Content-free progress of a stream attempt: how long it ran and how much it
 * produced. `count` is the streamed text's character count and `length` the
 * thinking or reasoning character count, matching the empty-response logs, so
 * no new log fields are needed. Usage counts are absent because providers
 * report output usage only in terminal events, which a cut stream never
 * reaches.
 */
export function getStreamProgressLogMetadata(
  state: StreamingState,
  attemptStartedAt: number
): Pick<LogMetadata, 'durationMs' | 'count' | 'length' | 'toolCallCount'> {
  return {
    durationMs: Date.now() - attemptStartedAt,
    count: state.streamingContent.length,
    length: getStreamingThinkingOrReasoningContent(state)?.length ?? 0,
    toolCallCount: state.toolUses.filter((toolUse) => toolUse !== null).length,
  };
}

/**
 * Custom (BYOK) endpoints are not held to the managed proxy's contract unless
 * their protocol requires the terminal marker, and an aborted attempt is a
 * cancellation, so neither counts as truncated.
 */
function isTruncatedManagedStream({
  sawTerminalEvent,
  isCustomModel,
  customModelRequiresTerminalEvent,
  wasAborted,
}: ManagedStreamCompletion): boolean {
  return (
    !sawTerminalEvent &&
    !wasAborted &&
    (!isCustomModel || customModelRequiresTerminalEvent === true)
  );
}

/**
 * Records what the retry discards in the error's metadata, because the retry
 * regenerates the whole response, including reasoning already streamed.
 */
function createTruncationCause(
  completion: ManagedStreamCompletion,
  transportError?: unknown
): MetaError {
  const { message, modelId, modelProvider, apiProvider } = completion;
  return new MetaError(message, {
    modelId,
    modelProvider,
    apiProvider,
    ...getStreamProgressLogMetadata(
      completion.state,
      completion.attemptStartedAt
    ),
    ...(transportError !== undefined && { cause: transportError }),
  });
}

function createHostLimitError(
  completion: ManagedStreamCompletion,
  transportError?: unknown
): LLMHostDurationLimitError | undefined {
  if (completion.isCustomModel || !isTruncatedManagedStream(completion))
    return undefined;
  const elapsedMs = Date.now() - completion.attemptStartedAt;
  if (!isProxyDeadlineClose(transportError)) {
    if (completion.hostDeadlineMs === undefined) return undefined;
    if (elapsedMs < completion.hostDeadlineMs - HOST_DURATION_LIMIT_MARGIN_MS)
      return undefined;
  }
  const cause = createTruncationCause(completion, transportError);
  completion.retryState.hostLimitCuts += 1;
  return new LLMHostDurationLimitError({
    retryable:
      completion.retryState.hostLimitCuts === 1 &&
      elapsedMs < EXTENDED_DEADLINE_CUT_MIN_MS,
    cause,
  });
}

/**
 * Rejects a managed stream that a Factory-hosted proxy ended at its duration
 * limit. The cut would recur on every attempt and provider, so it gets one
 * same-provider retry, or none after an extended deadline, and then fails
 * with {@link LLMHostDurationLimitError}.
 * This runs before `assertNonEmptyLLMResponse`, so a cut at the limit uses
 * this budget whether or not it produced output; shorter empty cuts keep the
 * empty-response budget.
 */
export function assertManagedStreamWithinHostLimit(
  completion: ManagedStreamCompletion
): void {
  const hostLimitError = createHostLimitError(completion);
  if (hostLimitError) throw hostLimitError;
}

/**
 * Replay cost cap for a gateway's upstream reset. A retry regenerates, and
 * the customer's gateway bills, the whole response again, so an attempt that
 * has streamed this long is not retried. This is a cost limit chosen by the
 * client, not the gateway's own stream limit, which the client cannot see.
 */
const GATEWAY_RESET_REPLAY_COST_CAP_MS = 10 * 60_000;

/**
 * A host can also end a stream at its duration limit with a transport error,
 * such as a premature close, instead of a clean EOF. Returns the error to
 * throw for a network failure thrown mid-stream: at the limit it uses the
 * same budget as {@link assertManagedStreamWithinHostLimit}; otherwise it is
 * returned unchanged. Idle timeouts keep their own policy. A Responses
 * WebSocket close that names a deadline counts at any duration, because the
 * proxy states the cause. A gateway's upstream reset is not a host limit: it
 * stays retryable until the attempt reaches
 * {@link GATEWAY_RESET_REPLAY_COST_CAP_MS}.
 */
export function classifyStreamErrorAtHostLimit(
  error: unknown,
  completion: ManagedStreamCompletion
): unknown {
  if (error instanceof LLMGatewayStreamResetError) {
    return Date.now() - completion.attemptStartedAt <
      GATEWAY_RESET_REPLAY_COST_CAP_MS
      ? error
      : new LLMGatewayStreamResetError({
          afterLongResponse: true,
          cause: createTruncationCause(completion, error),
        });
  }
  if (
    !isProxyDeadlineClose(error) &&
    (classifyLlmFailureReason(error) !== ChatFailureReason.NetworkError ||
      error instanceof LLMStreamIdleTimeoutError ||
      error instanceof LLMHostDurationLimitError)
  )
    return error;
  return createHostLimitError(completion, error) ?? error;
}

/**
 * Rejects a stream that reached EOF without its protocol's terminal marker:
 * any managed stream, and a custom one whose protocol requires the marker.
 * Hosts can end a still-streaming response cleanly, and the SDKs accept that
 * EOF. The cut is a transient {@link LLMNetworkError} under the usual retry
 * and rotation policy. Empty output is not checked here:
 * `assertNonEmptyLLMResponse` runs first and owns its own retry budget, and
 * `assertManagedStreamWithinHostLimit` runs before both.
 */
export function assertManagedStreamTerminated(
  completion: ManagedStreamCompletion
): void {
  if (!isTruncatedManagedStream(completion)) return;
  throw new LLMNetworkError({ cause: createTruncationCause(completion) });
}
