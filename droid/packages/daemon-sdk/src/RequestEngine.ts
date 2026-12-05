import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';

import {
  DaemonClientNotificationMethod,
  DaemonCommandAckResultSchema,
  DaemonSessionNotificationSchema,
  type DaemonReportSessionPresenceNotificationParams,
  type DaemonSessionNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  FACTORY_PROTOCOL_VERSION,
  LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  type CommandAck,
  type ClientRequestAttribution,
  type TraceContextMeta,
  type JsonRpcError,
  type JsonRpcMessage,
  WebSocketCloseCode,
} from '@factory/droid-sdk-core/protocol/shared';

import { logInfo, logWarn, OtelTracing } from './deps';
import {
  Metric,
  SpanName,
  SpanAttribute,
  DaemonClientErrorCode,
} from './enums';
import {
  MetaError,
  ClientDestroyedError,
  ConnectionClosedError,
  DaemonClientError,
  JsonRpcRequestError,
  OperationCanceledError,
  RequestTimeoutError,
} from './errors';
import { Metrics } from './metrics';
import { isRecord } from './utils';

import type {
  DaemonClientInboundFrame,
  DaemonClientTransport,
} from './transports/types';
import type {
  AnswerAttribution,
  Attributes,
  BuildDaemonRequestOptions,
  DaemonClientRequest,
  DaemonSpan,
  DispatchAdmission,
  PendingRequest,
  WatchedPendingRequestSnapshot,
} from './types';

export function normalizeZodIssuePath(
  path: z.ZodIssue['path']
): string | undefined {
  if (path.length === 0) {
    return undefined;
  }

  return path.reduce<string>(
    (normalized, segment) =>
      typeof segment === 'number'
        ? `${normalized}[]`
        : normalized
          ? `${normalized}.${segment}`
          : segment,
    ''
  );
}

type PendingEntry = PendingRequest & {
  connectionId?: string | null;
  /** The request's span, which records what its response carried. */
  span: DaemonSpan;
  /** True for liveness probes so a probe never arms or extends the stall watch. */
  excludeFromStallWatch?: boolean;
};

type WatchedPendingEntry = {
  method: string;
  connectionId?: string | null;
  sentAt?: number;
};

type AckNotificationWaiter = {
  method: string;
  connectionId?: string | null;
  /** Epoch ms when the initial command request was dispatched. */
  sentAt?: number;
  /** Settles the request from its completion notification; any other is ignored. */
  settle: (
    notification: DaemonSessionNotificationParams['notification']
  ) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout> | undefined;
};

/** Per-request options. Only `skipBeforeRequest` reaches the pre-send hook. */
interface RequestEngineCallOptions<Result> extends DispatchAdmission {
  /**
   * Register before connection setup; true means the owner sent it in an auth
   * pipeline. `live` reports whether the request is still pending and owned.
   */
  dispatch?: (
    request: DaemonClientRequest,
    live: () => boolean,
    markDispatched: () => void
  ) => Promise<boolean>;
  /** Invoked immediately before transport delivery, including folded requests. */
  onDispatch?: () => void;
  timeoutOverride?: number;
  skipBeforeRequest?: boolean;
  /** Exclude this request from stall-watch pending accounting (used for liveness probes). */
  excludeFromStallWatch?: boolean;
  /**
   * Caller lifetime for this request. Checked before the pre-send hook and
   * again after it (the hook can defer for an arbitrary time), so an expired
   * caller never puts a frame on the wire; once sent, an abort drops the
   * pending request so a late response is discarded rather than applied.
   */
  signal?: AbortSignal;
  /**
   * Start the request timeout when the call is made instead of when the frame
   * is sent, so time spent waiting on the pre-send hook counts against it.
   * For callers whose timeout is a whole-call budget they promised someone
   * else. The shared hook keeps running for other requests when this one
   * gives up on it.
   */
  timeoutCoversPreSend?: boolean;
  /**
   * Runs in the transport pass that matches a successful reply to this
   * request, before the awaiting continuation. A notification sharing the
   * reply's transport batch is applied after this has run, so a caller that
   * must know the daemon has answered by then observes it here.
   */
  onResponse?: (result: Result) => void;
  /** Release optimistic state before another frame can observe the refusal. */
  onError?: () => void;
}

/**
 * Context handed to {@link RequestEngineConfig.beforeSend}. `sessionId` is
 * lifted off `params` by the engine because the span needs it anyway;
 * `skipBeforeRequest` is passed through untouched, so the hook — not the
 * engine — decides what skipping means.
 */
interface BeforeSendContext {
  sessionId: string | undefined;
  skipBeforeRequest: boolean | undefined;
  /**
   * The request's own timeout. Unless the caller set `timeoutCoversPreSend`,
   * its timer starts only after the hook settles, so a hook that can wait on
   * something unbounded uses this to bound it and rejects with
   * {@link RequestTimeoutError} when it runs out.
   */
  timeoutMs: number;
}

interface RequestEngineConfig {
  transport: DaemonClientTransport;
  requestTimeout: number;
  /** factory.* attributes describing the daemon this engine talks to. */
  machineTraceAttributes: Attributes;
  /** Supplies the caller of each request this engine sends; undefined is unknown. */
  getRequestAttribution?: () => ClientRequestAttribution | undefined;
  /** The client's admission for a request about to be dispatched. */
  admitRequest?: (method: string) => boolean;
  /** The client's own error for an error response; see `BaseDaemonClientConfig`. */
  mapResponseError?: (error: JsonRpcError) => Error | undefined;
  /**
   * Returns a promise only when it actually needs to defer delivery.
   * Returning `void` keeps the send in the caller's microtask, which several
   * callers depend on.
   */
  beforeSend?: (
    request: DaemonClientRequest,
    context: BeforeSendContext
  ) => Promise<void> | void;
}

/**
 * Transport-agnostic JSON-RPC request machinery: frame construction, the
 * pending-request map, timeouts, response matching and validation, the
 * two-phase ack flow, and teardown.
 *
 * Owns no authentication policy: gating that must run before delivery is
 * supplied by the owner as `beforeSend`. Still Factory-specific in two
 * places, the frame envelope and the daemon ack/notification flow.
 */
export class RequestEngine {
  private readonly getRequestAttribution:
    | RequestEngineConfig['getRequestAttribution']
    | undefined;

  private readonly admitRequest: RequestEngineConfig['admitRequest'];

  private readonly mapResponseError: RequestEngineConfig['mapResponseError'];

  private readonly transport: DaemonClientTransport;

  private readonly requestTimeout: number;

  private readonly machineTraceAttributes: Attributes;

  private readonly beforeSend:
    | ((
        request: DaemonClientRequest,
        context: BeforeSendContext
      ) => Promise<void> | void)
    | undefined;

  private pendingRequests = new Map<string, PendingEntry>();

  private ackNotificationWaiters = new Map<string, AckNotificationWaiter>();

  private messageInterceptor: ((data: JsonRpcMessage) => void) | null = null;

  private lastPeerProtocolVersion:
    | { connectionId: string | null; version: string }
    | undefined;

  private readonly transportOpenHandler = () => {
    this.failAllPending(
      new ConnectionClosedError(1000, 'Connection reopened'),
      this.transport.getConnectionId()
    );
  };

  private lastInboundAt: number | undefined;

  private inboundFrameCount = 0;

  private lastRttMs: number | undefined;

  private readonly watchedRequestListeners = new Set<() => void>();

  /** Dispatched non-probe requests and active post-ACK waiters tracked for stall watch. */
  private readonly watchedPending = new Set<WatchedPendingEntry>();

  private readonly transportMessageHandler = (
    data: JsonRpcMessage,
    frame?: DaemonClientInboundFrame
  ) => {
    this.handleMessage(data, frame);
  };

  private readonly transportCloseHandler = (code: number, reason: string) => {
    this.lastPeerProtocolVersion = undefined;
    this.rejectAllPending(code, reason);
  };

  constructor(config: RequestEngineConfig) {
    this.transport = config.transport;
    this.requestTimeout = config.requestTimeout;
    this.machineTraceAttributes = config.machineTraceAttributes;
    this.beforeSend = config.beforeSend;
    this.getRequestAttribution = config.getRequestAttribution;
    this.admitRequest = config.admitRequest;
    this.mapResponseError = config.mapResponseError;

    this.transport.on('message', this.transportMessageHandler);
    this.transport.on('open', this.transportOpenHandler);
    this.transport.on('close', this.transportCloseHandler);
  }

  static generateRequestId(): string {
    return uuidv4();
  }

  static buildRequest(options: BuildDaemonRequestOptions): DaemonClientRequest {
    const { method, id, params, meta, includeProtocolVersion = true } = options;

    const request: DaemonClientRequest = {
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      id,
      method,
    };

    if (includeProtocolVersion) {
      request.factoryProtocolVersion = FACTORY_PROTOCOL_VERSION;
    }

    // Omit the params key entirely when none supplied, so param-less frames
    // stay param-less on the wire.
    if (params !== undefined) {
      request.params = params;
    }

    if (meta?.traceparent || meta?.tracestate || meta?.requestAttribution) {
      request._meta = meta;
    }

    return request;
  }

  /** Replaces any previously registered interceptor. */
  setMessageInterceptor(handler: (data: JsonRpcMessage) => void): void {
    this.messageInterceptor = handler;
  }

  getPendingCount(): number {
    return this.pendingRequests.size;
  }

  /**
   * While a watched request (or active post-ACK waiter) waits on the current
   * connection, when the link last showed any sign of life: the later of when
   * the oldest watched request went out and when the last frame came in.
   * Undefined with no watched request pending. A value far in the past means
   * requests wait and nothing arrives, which is how a half-open socket looks
   * without a heartbeat.
   */
  getSilentSince(): number | undefined {
    return this.getStallWatchSnapshot()?.silentSince;
  }

  /**
   * True when at least one dispatched non-probe request or active post-ACK
   * waiter is pending on the current connection. O(1) on normal bursts.
   */
  hasWatchedPendingRequests(): boolean {
    const currentConnectionId = this.transport.getConnectionId();
    for (const entry of this.watchedPending) {
      if (
        entry.sentAt !== undefined &&
        entry.connectionId === currentConnectionId
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Oldest dispatched non-probe request waiting on the current connection
   * together with when the link last showed any sign of life. Undefined when
   * no watched application request is in flight.
   */
  getStallWatchSnapshot(): WatchedPendingRequestSnapshot | undefined {
    let pendingCount = 0;
    let oldest: { method: string; sentAt: number } | undefined;
    const currentConnectionId = this.transport.getConnectionId();
    for (const entry of this.watchedPending) {
      if (
        entry.sentAt === undefined ||
        entry.connectionId !== currentConnectionId
      ) {
        continue;
      }
      pendingCount += 1;
      if (!oldest || entry.sentAt < oldest.sentAt) {
        oldest = { method: entry.method, sentAt: entry.sentAt };
      }
    }
    if (!oldest) return undefined;
    return {
      pendingCount,
      method: oldest.method,
      sentAt: oldest.sentAt,
      silentSince: Math.max(oldest.sentAt, this.lastInboundAt ?? 0),
    };
  }

  /**
   * Notifies when a watched (non-probe) application request is dispatched or
   * settles. Does not fire on streaming notifications.
   */
  onWatchedRequestChange(listener: () => void): () => void {
    this.watchedRequestListeners.add(listener);
    return () => {
      this.watchedRequestListeners.delete(listener);
    };
  }

  private notifyWatchedRequestChange(): void {
    for (const listener of [...this.watchedRequestListeners]) {
      listener();
    }
  }

  /** When the latest frame arrived, or undefined before any did. */
  getLastInboundAt(): number | undefined {
    return this.lastInboundAt;
  }

  /**
   * Frames received on this connection so far. Unlike {@link getLastInboundAt},
   * two frames in the same millisecond still read as two distinct arrivals.
   */
  getInboundFrameCount(): number {
    return this.inboundFrameCount;
  }

  /** Round trip of the latest answered request, daemon work included. */
  getLastRttMs(): number | undefined {
    return this.lastRttMs;
  }

  /**
   * `factoryProtocolVersion` stamped on the most recent response from the
   * peer, or undefined before any response arrived. Lets a caller refuse a
   * request the peer is too old to understand instead of sending it.
   */
  get peerProtocolVersion(): string | undefined {
    return this.lastPeerProtocolVersion?.connectionId ===
      this.transport.getConnectionId()
      ? this.lastPeerProtocolVersion?.version
      : undefined;
  }

  /**
   * Waits on the shared pre-send gate but lets this caller bail out on abort
   * or on its own deadline without canceling the gate for the other requests
   * waiting on it.
   */
  private async awaitPreSendGate(
    gate: Promise<void>,
    request: DaemonClientRequest,
    bounds: {
      signal: AbortSignal | undefined;
      deadline: { remainingMs: number; timeoutMs: number } | undefined;
    }
  ): Promise<void> {
    const { signal, deadline } = bounds;
    if (!signal && !deadline) {
      await gate;
      return;
    }
    const cleanups: (() => void)[] = [];
    const bail = new Promise<never>((_, reject) => {
      if (signal) {
        const onAbort = () =>
          reject(new OperationCanceledError(request.method));
        signal.addEventListener('abort', onAbort, { once: true });
        cleanups.push(() => signal.removeEventListener('abort', onAbort));
      }
      if (deadline) {
        const timer = setTimeout(
          () =>
            reject(
              new RequestTimeoutError(
                request.method,
                request.id,
                deadline.timeoutMs
              )
            ),
          deadline.remainingMs
        );
        cleanups.push(() => clearTimeout(timer));
      }
    });
    // Once the caller bails, a later gate rejection has no listener left.
    gate.catch(() => {});
    try {
      await Promise.race([gate, bail]);
    } finally {
      for (const cleanup of cleanups) cleanup();
    }
    if (signal?.aborted) {
      throw new OperationCanceledError(request.method);
    }
  }

  async request<T extends z.ZodTypeAny>(
    request: DaemonClientRequest,
    responseSchema: T,
    options?: RequestEngineCallOptions<NoInfer<z.output<T>>>
  ): Promise<z.infer<T>> {
    const sessionId =
      isRecord(request.params) && typeof request.params.sessionId === 'string'
        ? request.params.sessionId
        : undefined;
    const requestTimeout = options?.timeoutOverride ?? this.requestTimeout;
    const calledAt = Date.now();
    // Captured before the asynchronous gates below: the caller is whoever
    // issued the request, not whoever the supplier describes once it sends.
    const requestAttribution =
      request._meta?.requestAttribution ?? this.getRequestAttribution?.();
    const remainingTimeout = () =>
      options?.timeoutCoversPreSend
        ? requestTimeout - (Date.now() - calledAt)
        : requestTimeout;
    // The client's admission is asked first: a request's own admission may
    // act when it admits, which a request the client refuses must not cause.
    const admitted = (reject?: (error: unknown) => void): boolean => {
      try {
        if (
          options?.signal?.aborted ||
          this.admitRequest?.(request.method) === false ||
          options?.beforeDispatch?.() === false
        ) {
          throw new OperationCanceledError(request.method);
        }
        return true;
      } catch (error) {
        // A folded request has its own rejection destination. Its refusal
        // must not abort authenticate or the other requests in the batch.
        if (reject) {
          reject(error);
          return false;
        }
        throw error;
      }
    };

    return OtelTracing.trace(
      SpanName.WEB_RPC_REQUEST,
      async (rpcSpan, spanContext) => {
        admitted();
        if (this.beforeSend && !options?.dispatch) {
          // Only await when the hook actually defers. Awaiting a plain `void`
          // would insert a microtask and delay every send by a tick, which
          // callers that observe the frame synchronously would notice.
          const pending = this.beforeSend(request, {
            sessionId,
            skipBeforeRequest: options?.skipBeforeRequest,
            timeoutMs: requestTimeout,
          });
          if (pending) {
            try {
              await this.awaitPreSendGate(pending, request, {
                signal: options?.signal,
                deadline: options?.timeoutCoversPreSend
                  ? {
                      remainingMs: remainingTimeout(),
                      timeoutMs: requestTimeout,
                    }
                  : undefined,
              });
            } catch (error) {
              if (error instanceof RequestTimeoutError) {
                rpcSpan.setAttributes({
                  [SpanAttribute.FACTORY_RPC_TIMED_OUT]: true,
                });
              }
              throw error;
            }
          }
        }

        if (!options?.dispatch && !this.transport.isConnected()) {
          throw new DaemonClientError(
            'Daemon transport not connected',
            DaemonClientErrorCode.TransportNotConnected
          );
        }

        // Resuming from the gate wait above is a microtask hop of its own, and
        // an abort in that gap has no listener to observe it.
        admitted();

        const { id, method } = request;

        const sendTimeout = remainingTimeout();
        if (options?.timeoutCoversPreSend && sendTimeout <= 0) {
          rpcSpan.setAttributes({
            [SpanAttribute.FACTORY_RPC_TIMED_OUT]: true,
          });
          throw new RequestTimeoutError(method, id, requestTimeout);
        }

        // Inject from the explicit spanContext rather than otelContext.active().
        // Browser (and some runtimes without AsyncHooks) lose the active context
        // across the awaits above, which would drop the traceparent header and
        // cause the daemon to start a fresh trace. Threading spanContext
        // through guarantees the JSON-RPC _meta carries this span's traceparent.
        const _meta: TraceContextMeta = { ...request._meta };
        delete _meta.requestAttribution;
        if (requestAttribution) _meta.requestAttribution = requestAttribution;
        OtelTracing.injectContext(_meta, spanContext);
        const { _meta: _originalMeta, ...requestWithoutMeta } = request;
        const tracedRequest =
          Object.keys(_meta).length > 0
            ? { ...request, _meta }
            : requestWithoutMeta;

        return new Promise((resolve, reject) => {
          const signal = options?.signal;
          let onAbort: (() => void) | undefined;
          // A request is failed twice when its send closes the connection
          // and then throws, and after its answer when its send rejects late.
          let settled = false;
          const settlesFirst = () => {
            if (settled) return false;
            settled = true;
            if (onAbort) signal?.removeEventListener('abort', onAbort);
            return true;
          };

          const entry: PendingEntry = {
            method,
            // Dropping the pending entry on settle keeps a response that
            // arrives after cancellation unmatched, so it is discarded
            // instead of resolving an owner that has already moved on.
            resolve: (value: z.output<T>) => {
              if (!settlesFirst()) return;
              try {
                options?.onResponse?.(value);
                resolve(value);
              } catch (error) {
                reject(error);
                logWarn('[Daemon] Could not commit response', {
                  method,
                  cause: error,
                });
              }
            },
            reject: (error: Error) => {
              if (!settlesFirst()) return;
              try {
                options?.onError?.();
                reject(error);
              } catch (cause) {
                reject(error);
                logWarn('[Daemon] Could not commit request failure', {
                  method,
                  cause,
                });
              }
            },
            sessionId,
            span: rpcSpan,
            excludeFromStallWatch: options?.excludeFromStallWatch === true,
            timeout: setTimeout(() => {
              rpcSpan.setAttributes({
                [SpanAttribute.FACTORY_RPC_TIMED_OUT]: true,
              });
              this.failRequest(
                id,
                entry,
                new RequestTimeoutError(method, id, requestTimeout)
              );
            }, sendTimeout),
            schema: responseSchema,
          };
          this.pendingRequests.set(id, entry);
          const fail = (error: unknown) => this.failRequest(id, entry, error);

          if (signal) {
            onAbort = () => fail(new OperationCanceledError(method));
            signal.addEventListener('abort', onAbort, { once: true });
          }

          const markDispatched = () => {
            const pending = this.pendingRequests.get(id);
            if (pending !== entry) return;
            const connectionId = this.transport.getConnectionId();
            pending.connectionId = connectionId;
            pending.sentAt = Date.now();
            if (!pending.excludeFromStallWatch) {
              this.watchedPending.add(pending);
              this.notifyWatchedRequestChange();
            }
            options?.onDispatch?.();
          };
          const send = () => {
            if (!this.pendingRequests.has(id)) return;
            try {
              // A synchronous ACK/open must see this work as dispatched.
              markDispatched();
              void Promise.resolve(this.transport.send(tracedRequest)).catch(
                fail
              );
            } catch (error) {
              // Fail first, so a warning sink that throws cannot leave the
              // request pending.
              fail(error);
              logWarn('[Daemon] Request send failed', { method, cause: error });
            }
          };
          if (options?.dispatch) {
            const live = () =>
              this.pendingRequests.get(id) === entry && admitted(fail);
            void options
              .dispatch(tracedRequest, live, markDispatched)
              .then((sent) => {
                if (sent) return;
                if (live()) send();
                else fail(new OperationCanceledError(method));
              }, fail)
              // Anything the continuation throws (a `beforeDispatch` guard,
              // a warning sink) fails the request instead of going unhandled.
              .catch(fail);
          } else send();
        });
      },
      {
        attributes: {
          [SpanAttribute.RPC_METHOD]: request.method,
          [SpanAttribute.RPC_REQUEST_ID]: request.id,
          ...this.machineTraceAttributes,
          ...(sessionId && { [SpanAttribute.SESSION_ID]: sessionId }),
        },
      }
    );
  }

  /**
   * Send a request whose daemon may answer twice: an immediate
   * `{ accepted: true }` ack, then a completion notification correlated by
   * request id. Falls back to a single full response for daemons that
   * predate acks.
   */
  async ackRequest<T extends z.ZodTypeAny>({
    request,
    responseSchema,
    mapNotification,
    options,
  }: {
    request: DaemonClientRequest;
    responseSchema: T;
    mapNotification: (
      notification: DaemonSessionNotificationParams['notification']
    ) => z.infer<T> | undefined;
    options?: Omit<
      RequestEngineCallOptions<z.output<T> | CommandAck>,
      'excludeFromStallWatch'
    >;
  }): Promise<z.infer<T>> {
    const timeoutMs = options?.timeoutOverride ?? this.requestTimeout;
    // Inferred through T's constraint, the waiter's result would be `any`.
    const waiter = this.createAckNotificationWaiter<z.infer<T>>({
      request,
      resultSchema: responseSchema,
      mapNotification,
      timeoutMs,
    });

    try {
      const result = await this.request(
        request,
        z.union([DaemonCommandAckResultSchema, responseSchema]),
        {
          ...options,
          onDispatch: () => {
            waiter.markDispatched();
            options?.onDispatch?.();
          },
        }
      );

      if (RequestEngine.isCommandAckResult(result)) {
        logInfo('[Daemon] Command acknowledged by daemon', {
          method: request.method,
          requestId: request.id,
        });
        waiter.startTimeout();
        return await waiter.promise;
      }

      return result;
    } finally {
      waiter.cleanup();
    }
  }

  /**
   * `_meta` for an answer to a daemon-initiated request: the current trace
   * context and the answering caller. A given `answer` was captured when the
   * answer was buffered and is never relabeled by the live supplier.
   */
  private responseMetadata(answer?: AnswerAttribution): TraceContextMeta {
    const meta: TraceContextMeta = {};
    const requestAttribution = answer
      ? answer.requestAttribution
      : this.getRequestAttribution?.();
    if (requestAttribution) meta.requestAttribution = requestAttribution;
    OtelTracing.injectContext(meta, OtelTracing.getCurrentContext());
    return meta;
  }

  /**
   * Reply to a daemon-initiated request (permission / askUser). Fire and
   * forget: nothing is tracked and no response is awaited.
   */
  sendResponse(
    requestId: string,
    result: unknown,
    answer?: AnswerAttribution
  ): void {
    const _meta = this.responseMetadata(answer);
    this.sendUntracked({
      type: 'response' as const,
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: requestId,
      result,
      ...(Object.keys(_meta).length > 0 && { _meta }),
    });
  }

  /**
   * Send a session presence report as a JSON-RPC notification: no id, no
   * response, nothing tracked. A transport that is down drops it, since a
   * notification's sender cannot tell whether the daemon got it anyway.
   */
  sendSessionPresenceReport(
    params: DaemonReportSessionPresenceNotificationParams
  ): void {
    const method = DaemonClientNotificationMethod.REPORT_SESSION_PRESENCE;
    if (!this.transport.isConnected()) return;
    try {
      this.sendUntracked({
        type: 'notification' as const,
        jsonrpc: JSONRPC_VERSION,
        factoryApiVersion: LEGACY_FACTORY_API_VERSION,
        factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
        method,
        params,
      });
    } catch (error) {
      logWarn('[Daemon] Notification send failed', { method, cause: error });
    }
  }

  /** Fail a daemon-initiated request, fire and forget like {@link sendResponse}. */
  sendErrorResponse(
    requestId: string,
    error: JsonRpcError,
    answer?: AnswerAttribution
  ): void {
    const _meta = this.responseMetadata(answer);
    this.sendUntracked({
      type: 'response' as const,
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: requestId,
      error,
      ...(Object.keys(_meta).length > 0 && { _meta }),
    });
  }

  /**
   * Sends a frame nothing waits on. A send that rejects is only marked as
   * observed; a send that throws is left to the caller.
   */
  private sendUntracked(frame: JsonRpcMessage): void {
    void Promise.resolve(this.transport.send(frame)).catch(() => {});
  }

  /**
   * The caller picks the id and may register it again while this request is
   * pending or after it settled, so the map's entry is dropped only while it
   * is still this request's.
   */
  private failRequest(id: string, entry: PendingEntry, error: unknown): void {
    clearTimeout(entry.timeout);
    if (this.pendingRequests.get(id) === entry) {
      this.pendingRequests.delete(id);
    }
    if (this.watchedPending.delete(entry)) {
      this.notifyWatchedRequestChange();
    }
    entry.reject(
      error instanceof Error
        ? error
        : new MetaError('Request dispatch failed', { cause: error })
    );
  }

  /**
   * Reject all pending work when the connection closes.
   * Without this, in-flight requests (e.g. daemon.authenticate) would
   * hang until their individual timeouts fire.
   */
  private rejectAllPending(code: number, reason: string): void {
    this.failAllPending(new ConnectionClosedError(code, reason));
  }

  /**
   * Ends the connection and fails the requests sent on it. A transport need
   * not emit `close` for a disconnect its own side asked for, and those
   * requests can no longer be answered. Unsent work, and work already sent
   * on a connection opened since, is left alone: a `close` listener may
   * reconnect and send before the transport's `disconnect()` returns.
   */
  disconnect(): void {
    this.transport.disconnect();
    this.failAllPending(
      new ConnectionClosedError(
        WebSocketCloseCode.NORMAL_CLOSURE,
        'Client disconnect'
      ),
      this.transport.getConnectionId()
    );
  }

  /**
   * Aborts the active transport locally so a half-open socket runs the normal
   * `close` path synchronously, then fails any remaining pending work bound to
   * the aborted connection.
   */
  abort(code: number = WebSocketCloseCode.ABNORMAL_CLOSURE, reason = ''): void {
    if (this.transport.abort) {
      this.transport.abort(code, reason);
    } else {
      this.transport.disconnect();
    }
    this.failAllPending(
      new ConnectionClosedError(code, reason),
      this.transport.getConnectionId()
    );
  }

  destroy(): void {
    try {
      this.failAllPending(new ClientDestroyedError());
    } finally {
      this.watchedPending.clear();
      this.watchedRequestListeners.clear();
      this.transport.off('message', this.transportMessageHandler);
      this.transport.off('close', this.transportCloseHandler);
      this.transport.off('open', this.transportOpenHandler);
      this.transport.disconnect();
    }
  }

  private failAllPending(
    error: Error,
    currentConnectionId?: string | null
  ): void {
    let finished = false;
    try {
      this.failPendingPass(error, currentConnectionId);
      finished = true;
    } finally {
      // An entry leaves its map before its reject runs, so the pass a
      // throwing reject cut short can run again and fails only the rest.
      if (!finished) this.failAllPending(error, currentConnectionId);
    }
  }

  /** Given a connection id, spares unsent work and work dispatched on that lifetime. */
  private failPendingPass(
    error: Error,
    currentConnectionId?: string | null
  ): void {
    for (const [id, pending] of this.pendingRequests) {
      if (
        currentConnectionId !== undefined &&
        (pending.connectionId === undefined ||
          pending.connectionId === currentConnectionId)
      )
        continue;
      this.failRequest(id, pending, error);
    }

    for (const [id, waiter] of this.ackNotificationWaiters) {
      if (
        currentConnectionId !== undefined &&
        (waiter.connectionId === undefined ||
          waiter.connectionId === currentConnectionId)
      )
        continue;
      clearTimeout(waiter.timeout);
      waiter.timeout = undefined;
      this.ackNotificationWaiters.delete(id);
      if (this.watchedPending.delete(waiter)) {
        this.notifyWatchedRequestChange();
      }
      waiter.reject(error);
    }
  }

  static isCommandAckResult(value: unknown): value is CommandAck {
    return isRecord(value) && value.accepted === true;
  }

  private createAckNotificationWaiter<Result>({
    request,
    resultSchema,
    mapNotification,
    timeoutMs,
  }: {
    request: DaemonClientRequest;
    resultSchema: z.ZodType<Result, z.ZodTypeDef, unknown>;
    mapNotification: (
      notification: DaemonSessionNotificationParams['notification']
    ) => Result | undefined;
    timeoutMs: number;
  }): {
    promise: Promise<Result>;
    cleanup: () => void;
    startTimeout: () => void;
    markDispatched: () => void;
  } {
    // A later request may take over the id, so only this request's own
    // waiter is ever cleared or dropped from the map.
    let waiter!: AckNotificationWaiter;
    const cleanup = () => {
      clearTimeout(waiter.timeout);
      waiter.timeout = undefined;
      if (this.ackNotificationWaiters.get(request.id) === waiter) {
        this.ackNotificationWaiters.delete(request.id);
      }
      if (this.watchedPending.delete(waiter)) {
        this.notifyWatchedRequestChange();
      }
    };

    const promise = new Promise<Result>((resolve, reject) => {
      waiter = {
        method: request.method,
        settle: (notification) => {
          const mappedResult = mapNotification(notification);
          if (mappedResult === undefined) {
            return;
          }

          const validationResult = resultSchema.safeParse(mappedResult);
          cleanup();

          if (!validationResult.success) {
            reject(
              new MetaError('ACK notification result validation failed', {
                cause: validationResult.error,
              })
            );
            return;
          }

          resolve(validationResult.data);
        },
        reject,
        timeout: undefined,
      };
      this.ackNotificationWaiters.set(request.id, waiter);
    });

    promise.catch(() => {
      // The request may complete with a legacy full response, in which case this
      // speculative waiter is cleaned up without being awaited.
    });

    return {
      promise,
      cleanup,
      markDispatched: () => {
        waiter.connectionId = this.transport.getConnectionId();
        waiter.sentAt = Date.now();
      },
      startTimeout: () => {
        if (this.ackNotificationWaiters.get(request.id) !== waiter) {
          waiter.reject(new OperationCanceledError(request.method));
          return;
        }
        waiter.sentAt ??= Date.now();
        const timeout = setTimeout(() => {
          cleanup();
          waiter.reject(
            new RequestTimeoutError(request.method, request.id, timeoutMs)
          );
        }, timeoutMs);
        timeout.unref?.();
        waiter.timeout = timeout;
        this.watchedPending.add(waiter);
        this.notifyWatchedRequestChange();
      },
    };
  }

  private handleAckCompatibleNotification(
    message: Record<string, unknown>
  ): void {
    if (
      this.ackNotificationWaiters.size === 0 ||
      message.type !== 'notification' ||
      message.method !== 'daemon.session_notification'
    ) {
      return;
    }

    const parseResult = DaemonSessionNotificationSchema.safeParse(message);
    if (!parseResult.success) {
      return;
    }

    const { notification } = parseResult.data.params;
    if (
      !('requestId' in notification) ||
      typeof notification.requestId !== 'string'
    ) {
      return;
    }

    const waiter = this.ackNotificationWaiters.get(notification.requestId);
    if (
      !waiter ||
      waiter.connectionId === undefined ||
      waiter.connectionId !== this.transport.getConnectionId()
    ) {
      return;
    }

    waiter.settle(notification);
  }

  private handleMessage(
    message: JsonRpcMessage,
    frame?: DaemonClientInboundFrame
  ): void {
    const receivedAt = Date.now();
    this.lastInboundAt = receivedAt;
    this.inboundFrameCount += 1;
    // Let consumers intercept for notifications
    if (this.messageInterceptor) {
      this.messageInterceptor(structuredClone(message));
    }

    try {
      this.handleAckCompatibleNotification(message);

      // Only handle responses for our pending requests
      if (message.type === 'response' && message.id) {
        const pending = this.pendingRequests.get(message.id);
        const connectionId = this.transport.getConnectionId();
        if (
          pending?.sentAt === undefined ||
          pending.connectionId !== connectionId
        )
          return;
        clearTimeout(pending.timeout);
        this.pendingRequests.delete(message.id);
        this.lastRttMs = receivedAt - pending.sentAt;
        if (this.watchedPending.delete(pending)) {
          this.notifyWatchedRequestChange();
        }
        // Settled before the span is touched: the span ends a microtask
        // later, so a span that throws strands no request.
        const attributes = this.settleResponse(
          pending,
          message,
          message.id,
          connectionId
        );
        pending.span.setAttributes(
          frame
            ? {
                ...attributes,
                [SpanAttribute.FACTORY_RPC_RESPONSE_BYTES]:
                  frame.utf8ByteLength(),
              }
            : attributes
        );
      }
    } catch (error) {
      logWarn('[Daemon] Failed to parse message', { cause: error });
    }
  }

  /**
   * Settles a response's pending request and returns the attributes its span
   * records for the outcome.
   */
  private settleResponse(
    pending: PendingEntry,
    message: Extract<JsonRpcMessage, { type: 'response' }>,
    requestId: string,
    connectionId: string | null
  ): Attributes {
    if (message.error) {
      const unmapped = new JsonRpcRequestError(
        `RPC Error: ${message.error.message}`,
        message.error,
        requestId,
        typeof message.factoryProtocolVersion === 'string'
          ? message.factoryProtocolVersion
          : undefined
      );
      // The entry is no longer pending, so a mapper that throws must not
      // leave the caller with neither answer.
      let mapped: Error | undefined;
      try {
        mapped = this.mapResponseError?.(message.error);
      } catch (cause) {
        logWarn('[Daemon] Failed to map an error response', {
          requestId,
          cause,
        });
      }
      pending.reject(mapped ?? unmapped);
      const code = String(message.error.code);
      return {
        [SpanAttribute.ERROR_TYPE]: code,
        [SpanAttribute.RPC_RESPONSE_STATUS_CODE]: code,
      };
    }

    if (!('result' in message) || message.result === undefined) {
      const error = {
        code: -32600,
        message: 'Response missing result field',
      };
      pending.reject(new JsonRpcRequestError(error.message, error, requestId));
      // The client wrote this error, so the span claims no response code.
      return { [SpanAttribute.ERROR_TYPE]: String(error.code) };
    }

    let validated: unknown;
    try {
      validated = pending.schema.parse(message.result);
    } catch (error) {
      const firstIssue =
        error instanceof z.ZodError ? error.issues[0] : undefined;
      const peerProtocolVersion = message.factoryProtocolVersion;
      const protocolVersionsDiffer =
        peerProtocolVersion !== undefined &&
        peerProtocolVersion !== FACTORY_PROTOCOL_VERSION;
      const errorType = protocolVersionsDiffer
        ? 'protocol_version_mismatch'
        : 'schema_validation';
      const errorCode = firstIssue?.code;
      const reason = firstIssue
        ? normalizeZodIssuePath(firstIssue.path)
        : undefined;
      const machineType =
        this.machineTraceAttributes[SpanAttribute.FACTORY_MACHINE_TYPE];
      const computerId =
        this.machineTraceAttributes[SpanAttribute.FACTORY_COMPUTER_ID];

      logWarn('[Daemon] Response validation failed', {
        cause: error,
        computerId: typeof computerId === 'string' ? computerId : undefined,
        count: error instanceof z.ZodError ? error.issues.length : undefined,
        currentVersion: FACTORY_PROTOCOL_VERSION,
        errorCode,
        errorType,
        machineType: typeof machineType === 'string' ? machineType : undefined,
        method: pending.method,
        reason,
        requestId,
        sessionId: pending.sessionId,
        version: peerProtocolVersion,
      });
      Metrics.addToCounter(
        Metric.FACTORY_APP_JSONRPC_RESPONSE_VALIDATION_FAILURE_COUNT,
        1,
        {
          currentVersion: FACTORY_PROTOCOL_VERSION,
          errorCode,
          errorType,
          machineType:
            typeof machineType === 'string' ? machineType : undefined,
          method: pending.method,
          version: peerProtocolVersion,
        }
      );
      pending.reject(
        new MetaError('Response validation failed', { cause: error })
      );
      return {};
    }
    // Only a validated response correlated to this connection's pending
    // request says what the peer speaks; anything else clears it.
    const version = message.factoryProtocolVersion;
    this.lastPeerProtocolVersion =
      typeof version === 'string' ? { connectionId, version } : undefined;
    pending.resolve(validated);
    return {};
  }
}
