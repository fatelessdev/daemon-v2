/**
 * OpenAI Responses WebSocket-mode transport for the Factory LLM proxy
 * (https://developers.openai.com/api/docs/guides/websocket-mode).
 *
 * A session keeps one socket to `/api/llm/o/v1/responses/ws` and runs turns
 * over it. Each turn yields the same `ResponseStreamEvent`s the HTTP SSE
 * transport produces, so chunk processing is transport-agnostic.
 *
 * Turns chain with `previous_response_id` + incremental input whenever the
 * freshly built full input is an append-only extension of the state OpenAI
 * already holds on the connection (previous input + previous response
 * output). Anything else (retry mutations, compaction, edits, provider or
 * model switches, reconnects) falls back to sending the full input, which is
 * exactly what the HTTP transport sends every turn.
 */

import { createHash, randomUUID } from 'node:crypto';

import OpenAI, { APIError, APIUserAbortError } from 'openai';
import WebSocket from 'ws';

import {
  FACTORY_WS_EXTENSION_KEY,
  OPENAI_RESPONSES_WS_PATH,
  OpenAIResponsesWsServerEventSchema,
  ResponsesWsCloseReason,
} from '@factory/common/api/llm-proxy';
import {
  ApiProvider,
  ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';
import { toolCallId } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { findUnresolvedCustomModelCredential } from '@factory/runtime/settings';
import { isTimeoutError, withTimeout } from '@factory/utils/function/timeout';
import {
  PROVIDER_PUBLIC_BASE_URLS,
  shouldFallbackProviderResponsesWebSocketToHttp,
} from '@factory/utils/llm';
import { getOpenAIPlatformHeadersForCustomModel } from '@factory/utils/llm/providers/openai';
import { resolveWebSocketProxy } from '@factory/utils/relay';

import {
  extractUpstreamRequestIdFromError,
  ResponsesWsHttpFallbackError,
  ResponsesWsTransportError,
} from '../errors';
import { RESPONSES_WS_REJECTION_HEADER } from '../errors/constants';
import { mapOpenAIResponsesErrorEventToLLMError } from '../provider/openai/openai-error-mappers';

import type {
  ResponsesWsSessionDeps,
  RunResponsesWsTurnOptions,
} from './types';
import type { OpenAIResponsesWsFactoryExtension } from '@factory/common/api/llm-proxy';
import type { CustomModel } from '@factory/common/settings';

type ResponseStreamEvent = OpenAI.Responses.ResponseStreamEvent;
type ResponseCreateParamsStreaming =
  OpenAI.Responses.ResponseCreateParamsStreaming;

function isResponseStreamEvent(value: unknown): value is ResponseStreamEvent {
  return OpenAIResponsesWsServerEventSchema.safeParse(value).success;
}

/**
 * One deadline per connection attempt, covering credentials, authorization
 * and the upgrade, so an attempt that cannot finish fails and counts.
 */
const CONNECT_TIMEOUT_MS = 15_000;
/**
 * How long a turn waits for a handshake already in progress before it sends
 * over HTTP. The handshake keeps going, so a later turn can still use it.
 */
const TURN_CONNECT_WAIT_MS = 1_500;
/**
 * Close an idle socket shortly after a turn finishes so a dormant session
 * neither holds the Node event loop open nor pins a stale connection-local
 * cache. Reconnecting simply costs one full-input turn.
 */
const IDLE_CLOSE_MS = 180_000;
/**
 * The Vercel edge drops a WebSocket about 305s after the client's last frame,
 * even mid-stream, and neither Bun nor `ws` pings on its own.
 */
const RESPONSES_WS_PING_INTERVAL_MS = 30_000;
/** The proxy relays provider close reasons, so only its own may be logged. */
const LOGGABLE_CLOSE_REASONS: ReadonlySet<string> = new Set(
  Object.values(ResponsesWsCloseReason)
);
/** Consecutive transport failures before the session stops offering itself. */
const MAX_TRANSPORT_FAILURES = 2;
const MESSAGE_TOO_BIG_CLOSE_CODE = 1009;

/** Only the official OpenAI endpoint is known to support this wire contract. */
export function getCustomOpenAIResponsesWsConfig(
  model: CustomModel,
  userAgent: string
):
  | Pick<
      ResponsesWsSessionDeps,
      'apiBaseUrl' | 'directOpenAI' | 'createConnectionHeaders'
    >
  | undefined {
  // Short-lived credentials (helpers, a host-leased credential) stay on HTTP,
  // where each request re-resolves its token.
  if (
    model.provider !== ModelProvider.OPENAI ||
    model.bedrock ||
    model.apiKeyHelper ||
    model.credentialSource ||
    !model.apiKey ||
    !URL.canParse(model.baseUrl ?? '') ||
    // Model init rejects these before any send; a prewarm must not leak the
    // literal reference as a bearer token first.
    findUnresolvedCustomModelCredential(model)
  ) {
    return undefined;
  }
  const officialBaseUrl =
    PROVIDER_PUBLIC_BASE_URLS[ApiProvider.OPENAI][ModelProvider.OPENAI];
  const url = new URL(model.baseUrl ?? '');
  if (
    ![officialBaseUrl, `${officialBaseUrl}/`].includes(url.href) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return undefined;
  }
  const headers = new Headers({ Authorization: `Bearer ${model.apiKey}` });
  for (const [name, value] of Object.entries(model.extraHeaders ?? {})) {
    headers.set(name, value);
  }
  for (const [name, value] of Object.entries(
    getOpenAIPlatformHeadersForCustomModel(model)
  )) {
    headers.set(name, value);
  }
  headers.set('User-Agent', userAgent);
  const connectionHeaders = Object.fromEntries(headers.entries());
  return {
    apiBaseUrl: `${officialBaseUrl}/`,
    directOpenAI: {
      credentialScope: createHash('sha256')
        .update(JSON.stringify([model.id, connectionHeaders]))
        .digest('hex'),
    },
    createConnectionHeaders: async () => ({ ...connectionHeaders }),
  };
}

interface SocketTelemetry {
  connectionId: string;
  openedAt: number;
  turnCount: number;
  proxied: boolean;
  localCloseReason?: string;
}

interface SocketConnection {
  socket: WebSocket;
  modelId: string;
  telemetry: SocketTelemetry;
}

interface ConnectionAttempt {
  modelId: string;
  connectionId: string;
  /** Aborted only by `teardownSocket`, never by a caller that stops waiting. */
  controller: AbortController;
  startedAt: number;
  /** How far the attempt got, for telemetry. */
  phase: 'credentials' | 'authorization' | 'upgrade';
  /** Rejects when `CONNECT_TIMEOUT_MS` passes before the attempt settles. */
  deadline: Promise<never>;
  /**
   * A turn gave up waiting and sent over HTTP. Later turns skip the wait
   * until the attempt settles.
   */
  turnStoppedWaiting: boolean;
}

interface PendingConnection extends ConnectionAttempt {
  promise: Promise<SocketConnection>;
}

function connectPendingError(): ResponsesWsTransportError {
  return new ResponsesWsTransportError({
    transportReason: 'connect_pending',
    internalMessage:
      'The responses WebSocket handshake did not finish within the turn wait limit',
  });
}

/** Not counted: an attempt skips the failure of a controller it aborted. */
function handshakeCancelledError(): ResponsesWsTransportError {
  return new ResponsesWsTransportError({
    transportReason: 'connect_failed',
    internalMessage: 'The responses WebSocket handshake was cancelled',
  });
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return new APIUserAbortError();
}

function sanitizeSocketError(error: unknown, proxied: boolean): unknown {
  if (!proxied) return error;
  return new MetaError('Responses WebSocket proxy connection failed', {
    reason: 'proxy_websocket_error',
  });
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const entry = source[key];
      if (entry === undefined) {
        continue;
      }
      // Empty arrays are presentational: server items carry
      // `annotations: []` / `logprobs: []` that client-side reconstruction
      // omits. Verified against recorded provider traffic.
      if (Array.isArray(entry) && entry.length === 0) {
        continue;
      }
      result[key] = canonicalize(entry);
    }
    return result;
  }
  return value;
}

function getSummaryText(entry: unknown): string {
  return entry !== null &&
    typeof entry === 'object' &&
    'text' in entry &&
    typeof entry.text === 'string'
    ? entry.text
    : '';
}

/**
 * Positional identity of an input item for chain-continuity comparison,
 * tuned against recorded provider traffic:
 * - `id` and `status` are dropped: the server decorates output items with
 *   both, while client-side reconstruction may omit or regenerate them
 *   (synthetic `msg_` ids are minted per conversion).
 * - `encrypted_content` is dropped: OpenAI re-encrypts reasoning content on
 *   every serialization, so the streamed item and the `response.completed`
 *   output copy never byte-match even for identical plaintext.
 * - Reasoning summaries compare by concatenated text: the server segments
 *   them into multiple `summary_text` entries while droid's reconstruction
 *   stores one joined entry.
 * Items at the same position that differ only in these ways are
 * semantically the same item; chaining then reuses the server's
 * (authoritative) copy.
 */
function itemSignature(item: unknown): string {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    return JSON.stringify(canonicalize(item));
  }
  const {
    id: _id,
    status: _status,
    encrypted_content: _encryptedContent,
    ...rest
  } = item as Record<string, unknown>;
  if (rest.type === 'reasoning' && Array.isArray(rest.summary)) {
    const joinedSummaryText = rest.summary.map(getSummaryText).join('');
    rest.summary = joinedSummaryText
      ? [{ type: 'summary_text', text: joinedSummaryText }]
      : [];
  }
  return JSON.stringify(canonicalize(rest));
}

/**
 * When `input` is an append-only extension of `contextItems` (the input plus
 * response output OpenAI already holds for the active chain), returns the new
 * tail to send with `previous_response_id`. Returns null when the histories
 * diverge and the turn must start a fresh chain with full input.
 */
function computeChainableDelta(
  input: readonly unknown[],
  contextItems: readonly unknown[]
): unknown[] | null {
  if (input.length < contextItems.length) {
    return null;
  }
  for (let i = 0; i < contextItems.length; i += 1) {
    if (itemSignature(input[i]) !== itemSignature(contextItems[i])) {
      return null;
    }
  }
  return input.slice(contextItems.length);
}

/**
 * `item` with its `call_id` mapped by `callIds`. Calls carry their own ids
 * (`toolCallId`) in droid's history, while OpenAI holds the ids it sent for
 * the response output it chains from; only this chain needs the latter.
 */
function withCallId(
  item: unknown,
  callIds: ReadonlyMap<string, string>
): unknown {
  if (item === null || typeof item !== 'object' || !('call_id' in item)) {
    return item;
  }
  const callId =
    typeof item.call_id === 'string' ? callIds.get(item.call_id) : undefined;
  return callId === undefined ? item : { ...item, call_id: callId };
}

interface AsyncEventQueue<T> {
  push(value: T): void;
  fail(error: unknown): void;
  next(timeoutMs: number, onTimeout: () => Error): Promise<T>;
}

function createAsyncEventQueue<T>(): AsyncEventQueue<T> {
  const values: T[] = [];
  let failure: { error: unknown } | null = null;
  let waiter: {
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
  } | null = null;

  return {
    push(value: T): void {
      if (failure) return;
      if (waiter) {
        const { resolve } = waiter;
        waiter = null;
        resolve(value);
        return;
      }
      values.push(value);
    },
    fail(error: unknown): void {
      if (failure) return;
      failure = { error };
      if (waiter) {
        const { reject } = waiter;
        waiter = null;
        reject(error);
      }
    },
    async next(timeoutMs: number, onTimeout: () => Error): Promise<T> {
      const buffered = values.shift();
      if (buffered !== undefined) {
        return buffered;
      }
      if (failure) {
        throw failure.error;
      }
      return await new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiter = null;
          reject(onTimeout());
        }, timeoutMs);
        waiter = {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        };
      });
    },
  };
}

interface ChainState {
  previousResponseId: string;
  /** Items as droid sends them: calls under their `toolCallId`. */
  contextItems: unknown[];
  /** OpenAI's `call_id` for each call of the chain's response outputs. */
  providerCallIds: ReadonlyMap<string, string>;
  modelId: string;
}

type SendReason =
  | 'history_continuity'
  | 'connection_initial'
  | 'string_input'
  | 'chain_unavailable'
  | 'model_changed'
  | 'history_diverged';

function getSendReason({
  chained,
  socketTurnCount,
  fullInput,
  chain,
  modelId,
}: {
  chained: boolean;
  socketTurnCount: number;
  fullInput: unknown[] | null;
  chain: ChainState | null;
  modelId: string | undefined;
}): SendReason {
  if (chained) return 'history_continuity';
  if (socketTurnCount === 0) return 'connection_initial';
  if (fullInput === null) return 'string_input';
  if (!chain) return 'chain_unavailable';
  return chain.modelId !== modelId ? 'model_changed' : 'history_diverged';
}

/** State handed from `openTurn` (frame sent, first event in hand) to the streaming phase. */
interface OpenedTurn {
  firstEvent: ResponseStreamEvent;
  queue: AsyncEventQueue<ResponseStreamEvent>;
  detach: () => void;
  idleTimeoutMs: number;
  onIdleTimeout: () => Error;
  fullInput: unknown[] | null;
  sentContext: unknown[];
  providerCallIds: ReadonlyMap<string, string>;
  assistantMessageId: string;
  modelId: string;
  connectionId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getStringField(
  record: Record<string, unknown>,
  key: string
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

interface ParsedErrorEvent {
  status: unknown;
  code: string | undefined;
  errorType: string | undefined;
  param: string | undefined;
  message: string | undefined;
  nestedError: unknown;
}

function parseErrorEvent(event: unknown): ParsedErrorEvent {
  const top = isRecord(event) ? event : undefined;
  const nestedError = top?.error;
  const nested = isRecord(nestedError) ? nestedError : undefined;
  return {
    status: top?.status,
    code:
      (nested ? getStringField(nested, 'code') : undefined) ??
      (top ? getStringField(top, 'code') : undefined),
    errorType: nested ? getStringField(nested, 'type') : undefined,
    param:
      (nested ? getStringField(nested, 'param') : undefined) ??
      (top ? getStringField(top, 'param') : undefined),
    message:
      (nested ? getStringField(nested, 'message') : undefined) ??
      (top ? getStringField(top, 'message') : undefined),
    nestedError,
  };
}

/**
 * Maps an upstream/proxy `error` event to the same error shape the HTTP
 * transport produces for a rejected request. Status-less frames use the
 * existing semantic mapper: the SDK would mistake them for connection failures.
 */
function toTurnRejectionError(
  event: ResponseStreamEvent,
  parsed: ParsedErrorEvent
): Error {
  const requestId =
    extractUpstreamRequestIdFromError(event) ??
    extractUpstreamRequestIdFromError(parsed.nestedError);
  if (typeof parsed.status !== 'number') {
    const error = mapOpenAIResponsesErrorEventToLLMError(event);
    return parsed.message !== undefined
      ? error.withLocalDiagnosticMessage(parsed.message)
      : error;
  }
  const headers = new Headers({ [RESPONSES_WS_REJECTION_HEADER]: '1' });
  if (requestId) headers.set('x-request-id', requestId);
  return APIError.generate(
    parsed.status,
    { error: parsed.nestedError ?? event },
    parsed.message,
    headers
  );
}

/**
 * OpenAI's direct Responses WebSocket pins file-input support on a socket's
 * first `response.create` turn, rejecting later turns carrying `input_file`
 * with this 400 when Turn 1 had none. Matched reactively on any non-initial
 * turn by exact status/code/param/message across all providers this session
 * serves, without inspecting outgoing request bodies.
 */
const PINNED_CONNECTION_FILE_FORMAT_MESSAGE =
  'This file format is not supported for this request.';

interface ResendableRejection {
  reason: string;
  teardownReason?: string;
}

/**
 * Classifies first-event rejections that only invalidate connection-local
 * state, so the turn never started and is safe to resend once with full input
 * (and on a fresh socket when `teardownReason` is set).
 */
function classifyResendableRejection(
  parsed: ParsedErrorEvent,
  turnCount: number
): ResendableRejection | undefined {
  if (parsed.code === 'previous_response_not_found') {
    return { reason: parsed.code };
  }
  if (parsed.code === 'websocket_connection_limit_reached') {
    return {
      reason: parsed.code,
      teardownReason: 'connection limit reached',
    };
  }
  if (
    turnCount > 1 &&
    (parsed.status === 400 || parsed.status === undefined) &&
    parsed.code === 'unsupported_parameter' &&
    parsed.param === 'input' &&
    parsed.message === PINNED_CONNECTION_FILE_FORMAT_MESSAGE
  ) {
    return {
      reason: 'pinned_file_format_rejection',
      teardownReason: 'file format reconnect',
    };
  }
  return undefined;
}

function isProxyAuthorizationRejection(parsed: ParsedErrorEvent): boolean {
  return (
    parsed.status === 401 &&
    isRecord(parsed.nestedError) &&
    parsed.nestedError.code === 'unauthorized'
  );
}

interface BunProxyClientOptions extends WebSocket.ClientOptions {
  /** Bun's `ws` compatibility layer forwards this to its native WebSocket. */
  proxy?: string;
}

export class OpenAIResponsesWsSession {
  private readonly deps: ResponsesWsSessionDeps;

  private connection: SocketConnection | null = null;

  private chain: ChainState | null = null;

  private turnActive = false;

  private transportFailures = 0;

  private disabled = false;

  private idleCloseTimer: NodeJS.Timeout | null = null;

  private connecting: PendingConnection | undefined;

  constructor(deps: ResponsesWsSessionDeps) {
    this.deps = deps;
  }

  /** False once the owner closes the session or transport failures disable it. */
  isUsable(): boolean {
    return !this.disabled;
  }

  isTurnActive(): boolean {
    return this.turnActive;
  }

  close(): void {
    this.disabled = true;
    this.clearIdleCloseTimer();
    this.teardownSocket(1000, 'session closed');
  }

  /**
   * Opens only the transport, without issuing an inference request. Settles
   * with the handshake, which only `close` or a reconnect cancels.
   */
  async prewarm(modelId: string): Promise<void> {
    if (!this.isUsable() || this.turnActive) return;
    this.clearIdleCloseTimer();
    await this.ensureSocket(modelId);
    if (!this.turnActive) this.scheduleIdleClose();
  }

  private wsUrl(): URL {
    const url = this.deps.directOpenAI
      ? new URL('responses', this.deps.apiBaseUrl)
      : this.deps.webSocketUrl
        ? new URL(this.deps.webSocketUrl)
        : new URL(OPENAI_RESPONSES_WS_PATH, this.deps.apiBaseUrl);
    if (url.protocol === 'http:') url.protocol = 'ws:';
    else if (url.protocol === 'https:') url.protocol = 'wss:';
    return url;
  }

  private clearIdleCloseTimer(): void {
    if (this.idleCloseTimer) {
      clearTimeout(this.idleCloseTimer);
      this.idleCloseTimer = null;
    }
  }

  private scheduleIdleClose(): void {
    this.clearIdleCloseTimer();
    if (!this.isUsable()) return;
    const timer = setTimeout(() => {
      this.teardownSocket(1000, 'idle');
    }, IDLE_CLOSE_MS);
    timer.unref?.();
    this.idleCloseTimer = timer;
  }

  private teardownSocket(code: number, reason: string): void {
    this.connecting?.controller.abort();
    this.connecting = undefined;
    const connection = this.connection;
    this.connection = null;
    this.chain = null;
    if (!connection) return;
    const { socket, telemetry } = connection;
    telemetry.localCloseReason = reason;
    try {
      socket.close(code, reason);
    } catch (error) {
      socket.terminate();
      logWarn('[LLM] Responses WebSocket failed to close cleanly', {
        error: sanitizeSocketError(error, telemetry.proxied),
      });
    }
  }

  private noteTransportFailure(error: ResponsesWsTransportError): void {
    this.transportFailures += 1;
    if (
      error.closeCode === MESSAGE_TOO_BIG_CLOSE_CODE ||
      this.transportFailures >= MAX_TRANSPORT_FAILURES
    ) {
      this.disableTransport({
        error,
        code: error.closeCode,
        reason: error.transportReason,
      });
    }
  }

  private disableTransport(fields: {
    reason: string;
    error?: unknown;
    code?: number;
  }): void {
    if (this.disabled) return;
    this.disabled = true;
    logWarn(
      '[LLM] Disabling Responses WebSocket transport for this session after transport failure',
      { ...fields, count: this.transportFailures }
    );
  }

  /**
   * The open socket for `modelId`, or the attempt opening it. Prewarms and
   * turns share one attempt, which records its own outcome, so a failure
   * counts once however many callers waited for it, including none.
   */
  private ensureSocket(modelId: string): Promise<SocketConnection> {
    if (this.disabled) {
      return Promise.reject(
        new ResponsesWsTransportError({
          transportReason: 'protocol',
          internalMessage:
            'The responses WebSocket transport is disabled for this session',
        })
      );
    }
    if (this.connecting?.modelId === modelId) {
      return this.connecting.promise;
    }
    const existing = this.connection;
    if (
      existing &&
      existing.socket.readyState === WebSocket.OPEN &&
      existing.modelId === modelId
    ) {
      return Promise.resolve(existing);
    }
    this.teardownSocket(1000, 'reconnect');

    // A timeout is a failure the attempt counts, so it rejects the attempt
    // instead of aborting its controller, which marks a deliberate teardown.
    let deadlineTimer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      deadlineTimer = setTimeout(() => {
        reject(
          new ResponsesWsTransportError({
            transportReason: 'connect_failed',
            internalMessage:
              'Timed out establishing the responses WebSocket connection',
          })
        );
      }, CONNECT_TIMEOUT_MS);
    });
    // Each step races the deadline; this only keeps an unraced expiry quiet.
    deadline.catch(() => {});
    const attempt: ConnectionAttempt = {
      modelId,
      connectionId: randomUUID(),
      controller: new AbortController(),
      startedAt: Date.now(),
      phase: 'credentials',
      deadline,
      turnStoppedWaiting: false,
    };
    const pending: PendingConnection = Object.assign(attempt, {
      promise: this.connectSocket(attempt),
    });
    this.connecting = pending;
    // Runs before any waiter resumes, so waiters see the outcome recorded.
    const release = () => {
      clearTimeout(deadlineTimer);
      if (this.connecting === pending) this.connecting = undefined;
    };
    void pending.promise.then(release, (error: unknown) => {
      release();
      this.recordAttemptFailure(attempt, error);
    });
    return pending.promise;
  }

  private recordAttemptFailure(
    attempt: ConnectionAttempt,
    error: unknown
  ): void {
    // A torn-down attempt was cancelled on purpose rather than failing.
    if (attempt.controller.signal.aborted) return;
    logWarn('[LLM] Responses WebSocket connection attempt failed', {
      connectionId: attempt.connectionId,
      phase: attempt.phase,
      durationMs: Date.now() - attempt.startedAt,
      state: this.attemptWaitState(attempt),
      cause: error,
    });
    if (error instanceof ResponsesWsTransportError) {
      this.noteTransportFailure(error);
    }
  }

  /** Any turn active during a connection attempt is waiting for it. */
  private attemptWaitState(
    attempt: ConnectionAttempt
  ): 'turn_waiting' | 'turn_stopped_waiting' | 'no_turn' {
    if (this.turnActive) return 'turn_waiting';
    return attempt.turnStoppedWaiting ? 'turn_stopped_waiting' : 'no_turn';
  }

  /**
   * The socket for a turn. The first turn waits at most
   * `TURN_CONNECT_WAIT_MS` for a handshake in progress, then sends over HTTP
   * while the handshake continues; later turns send over HTTP at once until
   * it settles. Giving up is neither a failure nor a cancellation.
   */
  private async awaitSocketForTurn(modelId: string): Promise<SocketConnection> {
    const socket = this.ensureSocket(modelId);
    const attempt = this.connecting;
    if (attempt?.promise !== socket) return await socket;
    if (attempt.turnStoppedWaiting) throw connectPendingError();
    try {
      return await withTimeout(socket, TURN_CONNECT_WAIT_MS);
    } catch (error) {
      if (!isTimeoutError(error)) throw error;
      attempt.turnStoppedWaiting = true;
      throw connectPendingError();
    }
  }

  private async connectSocket(
    attempt: ConnectionAttempt
  ): Promise<SocketConnection> {
    const { modelId, deadline } = attempt;
    const { signal } = attempt.controller;
    // A model or session change can supersede a setup step that is still
    // pending; settling at once clears the deadline and frees a waiting turn.
    const cancelled = new Promise<never>((_resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => reject(handshakeCancelledError()),
        { once: true }
      );
    });
    cancelled.catch(() => {});
    let headers = await Promise.race([
      this.deps.createConnectionHeaders(modelId),
      deadline,
      cancelled,
    ]);
    // A step that had already finished wins the race even when the attempt
    // was torn down before this continuation ran.
    if (signal.aborted) throw handshakeCancelledError();
    const url = this.wsUrl();
    if (this.deps.authorizeConnection) {
      attempt.phase = 'authorization';
      headers = await Promise.race([
        this.deps.authorizeConnection(url, headers),
        deadline,
        cancelled,
      ]);
      if (signal.aborted) throw handshakeCancelledError();
    }
    attempt.phase = 'upgrade';
    const proxy = resolveWebSocketProxy(url, this.deps.getProcessEnvironment());
    const ca = this.deps.getTrustedCertificates?.();
    const socketOptions: BunProxyClientOptions = {
      headers,
      ...(this.deps.authorizeConnection ? { followRedirects: false } : {}),
      ...(proxy ? { proxy } : {}),
      ...(ca ? { ca } : {}),
    };
    let socket: WebSocket;
    try {
      socket = new WebSocket(url, socketOptions);
    } catch (error) {
      throw new ResponsesWsTransportError({
        transportReason: 'connect_failed',
        internalMessage:
          'Failed to construct the responses WebSocket connection',
        cause: sanitizeSocketError(error, proxy !== undefined),
      });
    }
    const telemetry: SocketTelemetry = {
      connectionId: attempt.connectionId,
      openedAt: Date.now(),
      turnCount: 0,
      proxied: proxy !== undefined,
    };
    const connection: SocketConnection = { socket, modelId, telemetry };
    this.connection = connection;
    logInfo('[LLM] Responses WebSocket opening connection', {
      connectionId: telemetry.connectionId,
    });
    // Register the persistent guard before awaiting the handshake. A failed
    // connection can emit more than one error event; without this listener,
    // a follow-up event after the handshake promise rejects crashes Node.
    socket.on('error', (error) => {
      logWarn('[LLM] Responses WebSocket error', {
        connectionId: telemetry.connectionId,
        error: sanitizeSocketError(error, telemetry.proxied),
      });
    });
    await new Promise<void>((resolve, reject) => {
      // Once-listeners plus a settled flag instead of mutual listener
      // removal: after the first outcome the surviving handshake listeners
      // no-op, and they naturally fall away with the socket.
      let settled = false;
      const settle = (outcome: () => void): void => {
        if (settled) return;
        settled = true;
        outcome();
      };
      deadline.catch((error: unknown) => {
        settle(() => {
          socket.terminate();
          reject(error);
        });
      });
      // Rejects as a handshake failure so a waiting turn sends over HTTP
      // at once; the attempt does not count its own cancellation.
      const onAbort = () => {
        settle(() => {
          socket.terminate();
          reject(handshakeCancelledError());
        });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      socket.once('open', () => {
        signal.removeEventListener('abort', onAbort);
        settle(() => {
          logInfo('[LLM] Responses WebSocket connection opened', {
            connectionId: telemetry.connectionId,
            lifetimeMs: Date.now() - telemetry.openedAt,
            durationMs: Date.now() - attempt.startedAt,
            state: this.attemptWaitState(attempt),
          });
          resolve();
        });
      });
      socket.once('error', (error: Error) => {
        signal.removeEventListener('abort', onAbort);
        settle(() => {
          socket.terminate();
          reject(
            new ResponsesWsTransportError({
              transportReason: 'connect_failed',
              internalMessage:
                'Failed to establish the responses WebSocket connection',
              cause: sanitizeSocketError(error, telemetry.proxied),
            })
          );
        });
      });
      socket.once('close', () => {
        signal.removeEventListener('abort', onAbort);
        settle(() =>
          reject(
            new ResponsesWsTransportError({
              transportReason: 'connect_failed',
              internalMessage:
                'The responses WebSocket connection closed during the handshake',
            })
          )
        );
      });
    });

    if (signal.aborted) throw handshakeCancelledError();
    // Bun's `ws` shim delivers each close event twice to listeners added
    // after any earlier close listener was registered, even one since removed
    // with `off`, so the handshake listeners above cannot prevent it.
    let closeHandled = false;
    socket.on('close', (code, reason: Buffer) => {
      if (closeHandled) return;
      closeHandled = true;
      const peerReason = reason.toString('utf8');
      logInfo('[LLM] Responses WebSocket connection closed', {
        connectionId: telemetry.connectionId,
        code,
        closedReason: !peerReason
          ? undefined
          : LOGGABLE_CLOSE_REASONS.has(peerReason)
            ? peerReason
            : 'unrecognized',
        lifetimeMs: Date.now() - telemetry.openedAt,
        count: telemetry.turnCount,
        state: telemetry.localCloseReason ? 'local' : 'remote',
        reason: telemetry.localCloseReason ?? 'peer_closed',
      });
      if (this.connection === connection) {
        this.connection = null;
        this.chain = null;
      }
    });

    return connection;
  }

  /**
   * Runs one `response.create` turn.
   *
   * The returned promise resolves after the turn's first stream event
   * arrives, so turn rejections (proxy validation failures, other upstream
   * `error` events) throw here as `APIError`s - at request time, matching the
   * HTTP transport's behavior. A `previous_response_not_found`,
   * connection-limit, or connection-pinned file-format rejection is resent
   * once with full input instead. The resolved generator yields the stream;
   * terminal events
   * (`response.completed` / `response.incomplete` / `response.failed`) end
   * the iteration, while socket drops, aborts, and idle timeouts throw
   * retryable transport errors.
   *
   * Callers must consume (or close) the returned generator: it owns listener
   * cleanup and the session's single turn slot.
   */
  async runTurn(
    params: ResponseCreateParamsStreaming,
    options: RunResponsesWsTurnOptions
  ): Promise<AsyncGenerator<ResponseStreamEvent, void, undefined>> {
    if (this.disabled) {
      throw new ResponsesWsTransportError({
        transportReason: 'protocol',
        internalMessage:
          'The responses WebSocket transport is disabled for this session',
      });
    }
    if (this.turnActive) {
      throw new ResponsesWsTransportError({
        transportReason: 'protocol',
        internalMessage: 'A responses WebSocket turn is already in flight',
      });
    }
    if (options.signal.aborted) {
      throw abortError(options.signal);
    }

    this.turnActive = true;
    this.clearIdleCloseTimer();
    let opened: OpenedTurn;
    try {
      opened = await this.openTurn(params, options);
    } catch (error) {
      this.releaseTurnSlot();
      // Connection attempts count their own handshake failures, and a turn
      // that stops waiting for a handshake leaves it running.
      if (
        error instanceof ResponsesWsTransportError &&
        error.transportReason !== 'connect_failed' &&
        error.transportReason !== 'connect_pending'
      ) {
        this.noteTransportFailure(error);
      }
      throw error;
    }
    return this.streamOpenedTurn(opened);
  }

  private releaseTurnSlot(): void {
    this.turnActive = false;
    this.scheduleIdleClose();
  }

  /**
   * Connects (if needed), sends the `response.create` frame, and waits for
   * the turn's first event. First-event `error` frames throw as turn
   * rejections; everything else is handed to the streaming phase.
   */
  private async openTurn(
    params: ResponseCreateParamsStreaming,
    options: RunResponsesWsTurnOptions,
    allowResend = true
  ): Promise<OpenedTurn> {
    const { socket, telemetry } = await this.awaitSocketForTurn(
      params.model ?? ''
    );
    if (options.signal.aborted) {
      this.teardownSocket(1000, 'aborted');
      throw abortError(options.signal);
    }

    // Transport-owned fields: `stream` is implicit in WebSocket mode and the
    // chain fields are computed below.
    const {
      stream: _stream,
      input,
      previous_response_id: _previousResponseId,
      ...requestParams
    } = params;

    const fullInput = typeof input === 'string' ? null : (input ?? []);
    const chain =
      this.chain && this.chain.modelId === params.model ? this.chain : null;
    const delta =
      chain && fullInput
        ? computeChainableDelta(fullInput, chain.contextItems)
        : null;
    const chainedTurn =
      chain !== null && delta !== null
        ? { previousResponseId: chain.previousResponseId, delta }
        : null;
    options.onRequestMode?.(
      chainedTurn ? 'ws_chained' : 'ws_full',
      telemetry.connectionId
    );
    const providerCallIds = chainedTurn
      ? (chain?.providerCallIds ?? new Map<string, string>())
      : new Map<string, string>();
    const outboundInput = chainedTurn
      ? chainedTurn.delta.map((item) => withCallId(item, providerCallIds))
      : (fullInput ?? input);
    const sentContext = chainedTurn
      ? [...(chain?.contextItems ?? []), ...chainedTurn.delta]
      : [...(fullInput ?? [])];

    const extension: OpenAIResponsesWsFactoryExtension = {
      assistantMessageId: options.assistantMessageId,
      traceContext: options.traceContext,
      usageAttribution: options.usageAttribution,
    };
    const frame: Record<string, unknown> = {
      type: 'response.create',
      ...requestParams,
      input: outboundInput,
      ...(chainedTurn
        ? { previous_response_id: chainedTurn.previousResponseId }
        : {}),
      [FACTORY_WS_EXTENSION_KEY]: extension,
    };
    if (this.deps.directOpenAI) delete frame[FACTORY_WS_EXTENSION_KEY];

    const queue = createAsyncEventQueue<ResponseStreamEvent>();
    let pingTimer: NodeJS.Timeout | undefined;
    const onMessage = (data: WebSocket.RawData) => {
      let event: ResponseStreamEvent;
      try {
        const parsed: unknown = JSON.parse(String(data));
        if (!isResponseStreamEvent(parsed)) {
          throw new MetaError(
            'Responses WebSocket frame is missing its event type'
          );
        }
        event = parsed;
      } catch (error) {
        logWarn('[LLM] Responses WebSocket received a malformed frame', {
          error,
        });
        queue.fail(
          new ResponsesWsTransportError({
            transportReason: 'protocol',
            internalMessage:
              'Received a malformed frame on the responses WebSocket',
            cause: error,
          })
        );
        this.teardownSocket(1002, 'invalid frame');
        return;
      }
      queue.push(event);
    };
    const onClose = (code: number, reason: Buffer) => {
      clearInterval(pingTimer);
      queue.fail(
        new ResponsesWsTransportError({
          transportReason: 'socket_closed',
          internalMessage: 'The responses WebSocket connection closed mid-turn',
          closeCode: code,
          closeReason: reason.toString('utf8') || undefined,
        })
      );
    };
    const onAbort = () => {
      // WebSocket mode has no turn-cancel event; dropping the connection is
      // the only way to stop generation. The next turn reconnects and starts
      // a fresh chain with full input. The queue fails before teardown so the
      // abort wins over the socket-close failure the teardown triggers.
      queue.fail(abortError(options.signal));
      this.teardownSocket(1000, 'aborted');
    };
    socket.on('message', onMessage);
    socket.on('close', onClose);
    options.signal.addEventListener('abort', onAbort, { once: true });
    const detach = () => {
      clearInterval(pingTimer);
      socket.off('message', onMessage);
      socket.off('close', onClose);
      options.signal.removeEventListener('abort', onAbort);
    };
    logInfo(
      chainedTurn
        ? '[LLM] Responses WebSocket sending chained turn with incremental input'
        : '[LLM] Responses WebSocket sending turn with full input',
      {
        modelId: params.model,
        count: Array.isArray(outboundInput) ? outboundInput.length : 1,
        connectionId: telemetry.connectionId,
        reason: getSendReason({
          chained: chainedTurn !== null,
          socketTurnCount: telemetry.turnCount,
          fullInput,
          chain: this.chain,
          modelId: params.model,
        }),
      }
    );

    const idleTimeoutMs = this.deps.getIdleTimeoutMs();
    const onIdleTimeout = () => {
      this.teardownSocket(1011, 'idle timeout');
      return new ResponsesWsTransportError({
        transportReason: 'idle_timeout',
        internalMessage: 'Timed out waiting for responses WebSocket events',
      });
    };

    let firstEvent: ResponseStreamEvent;
    try {
      try {
        options.onRequestBody?.(frame);
        socket.send(JSON.stringify(frame));
      } catch (error) {
        this.teardownSocket(1011, 'send failed');
        throw new ResponsesWsTransportError({
          transportReason: 'socket_closed',
          internalMessage: 'Failed to send the responses WebSocket turn',
          cause: sanitizeSocketError(error, telemetry.proxied),
        });
      }
      pingTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.ping();
      }, RESPONSES_WS_PING_INTERVAL_MS);
      telemetry.turnCount += 1;
      firstEvent = await queue.next(idleTimeoutMs, onIdleTimeout);
      if (options.signal.aborted) {
        throw abortError(options.signal);
      }
      if (firstEvent.type === 'error') {
        this.chain = null;
        const parsedError = parseErrorEvent(firstEvent);
        if (
          !this.deps.directOpenAI &&
          isProxyAuthorizationRejection(parsedError)
        ) {
          // The proxy revalidates the handshake credential before every
          // frame. A long-lived socket can therefore outlive its JWT even
          // though the stored WorkOS session remains refreshable. Reconnect
          // so createConnectionHeaders resolves a fresh token on retry.
          detach();
          this.teardownSocket(1008, 'authorization rejected');
          throw new ResponsesWsTransportError({
            transportReason: 'authorization_rejected',
            internalMessage:
              'The responses WebSocket connection authorization expired',
          });
        }
        const { code } = parsedError;
        const resendable =
          !this.disabled && allowResend
            ? classifyResendableRejection(parsedError, telemetry.turnCount)
            : undefined;
        if (resendable) {
          logInfo(
            '[LLM] Responses WebSocket resending turn with full input after connection-state rejection',
            {
              modelId: params.model,
              connectionId: telemetry.connectionId,
              code,
              reason: resendable.reason,
            }
          );
          detach();
          if (resendable.teardownReason) {
            this.teardownSocket(1000, resendable.teardownReason);
          }
          return await this.openTurn(params, options, false);
        }
        const rejection = toTurnRejectionError(firstEvent, parsedError);
        if (
          !this.deps.directOpenAI &&
          shouldFallbackProviderResponsesWebSocketToHttp({
            apiProvider: this.deps.apiProvider,
            status: parsedError.status,
            code,
            message: parsedError.message,
          })
        ) {
          throw new ResponsesWsHttpFallbackError(rejection);
        }
        throw rejection;
      }
    } catch (error) {
      detach();
      throw error;
    }

    return {
      firstEvent,
      queue,
      detach,
      idleTimeoutMs,
      onIdleTimeout,
      fullInput,
      sentContext,
      providerCallIds,
      assistantMessageId: options.assistantMessageId,
      modelId: params.model ?? '',
      connectionId: telemetry.connectionId,
    };
  }

  /**
   * The chain a completed response opens. Chunk processing gives the call at
   * output index `n` the id `toolCallId(assistantMessageId, n)`; the chain
   * holds the output under those ids so the next full input matches it, and
   * remembers OpenAI's ids for the results it sends back.
   */
  private chainFrom(
    opened: OpenedTurn,
    response: OpenAI.Responses.Response
  ): ChainState {
    const providerCallIds = new Map(opened.providerCallIds);
    const output = response.output.map((item, outputIndex) => {
      if (!('call_id' in item) || typeof item.call_id !== 'string') return item;
      const callId = toolCallId(opened.assistantMessageId, outputIndex);
      providerCallIds.set(callId, item.call_id);
      return { ...item, call_id: callId };
    });
    return {
      previousResponseId: response.id,
      contextItems: [...opened.sentContext, ...output],
      providerCallIds,
      modelId: opened.modelId,
    };
  }

  private async *streamOpenedTurn(
    opened: OpenedTurn
  ): AsyncGenerator<ResponseStreamEvent, void, undefined> {
    let teardown: [number, string] | null = [1000, 'turn abandoned'];
    try {
      let event: ResponseStreamEvent | null = opened.firstEvent;
      while (true) {
        if (event === null) {
          event = await opened.queue.next(
            opened.idleTimeoutMs,
            opened.onIdleTimeout
          );
        }

        if (event.type === 'error') {
          this.chain = null;
          teardown = [1011, 'mid-stream error'];
          const error = mapOpenAIResponsesErrorEventToLLMError(event);
          const parsedError = parseErrorEvent(event);
          logWarn(
            '[LLM] Responses WebSocket upstream error event interrupted active turn',
            {
              connectionId: opened.connectionId,
              errorName: error.name,
              code: parsedError.code,
              type: parsedError.errorType,
              upstreamRequestId: extractUpstreamRequestIdFromError(error),
            }
          );
          throw error;
        }

        yield event;

        if (
          event.type === 'response.completed' ||
          event.type === 'response.incomplete' ||
          event.type === 'response.failed'
        ) {
          // A failed response cannot be chained from, and string inputs are
          // not representable as context items; both leave the chain unset so
          // the next turn sends full input. Guard the output spread: the turn
          // already yielded its terminal event, so a malformed payload must
          // not fail the turn retroactively.
          this.chain =
            event.type !== 'response.failed' &&
            opened.fullInput !== null &&
            Array.isArray(event.response.output)
              ? this.chainFrom(opened, event.response)
              : null;
          this.transportFailures = 0;
          teardown = null;
          return;
        }
        event = null;
      }
    } catch (error) {
      if (error instanceof ResponsesWsTransportError) {
        this.noteTransportFailure(error);
      }
      throw error;
    } finally {
      opened.detach();
      if (teardown) this.teardownSocket(...teardown);
      this.releaseTurnSlot();
    }
  }
}
