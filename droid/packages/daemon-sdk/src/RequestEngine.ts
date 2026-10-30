import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';

import {
  DaemonCommandAckResultSchema,
  DaemonSessionNotificationSchema,
  type DaemonSessionNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  FACTORY_PROTOCOL_VERSION,
  LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  type CommandAck,
  type TraceContextMeta,
  JsonRpcBaseRequestSchema,
  type JsonRpcError,
  type JsonRpcMessage,
} from '@factory/droid-sdk-core/protocol/shared';

import {
  type Attributes,
  logInfo,
  logWarn,
  MetaError,
  Metric,
  Metrics,
  OtelTracing,
  SpanName,
  SpanAttribute,
} from './deps';
import {
  ClientDestroyedError,
  ConnectionClosedError,
  DaemonClientError,
  JsonRpcRequestError,
  OperationCanceledError,
  RequestTimeoutError,
} from './errors';

import type { DaemonClientTransport } from './transports/types';
import type { BuildDaemonRequestOptions, PendingRequest } from './types';

export type DaemonClientRequest = z.infer<typeof JsonRpcBaseRequestSchema>;

function normalizeZodIssuePath(path: z.ZodIssue['path']): string | undefined {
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

type AckNotificationWaiter = {
  resultSchema: z.ZodTypeAny;
  mapNotification: (
    notification: DaemonSessionNotificationParams['notification']
  ) => unknown | undefined;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout> | undefined;
};

/** Per-request options. Only `skipBeforeRequest` reaches the pre-send hook. */
interface RequestEngineCallOptions {
  timeoutOverride?: number;
  skipBeforeRequest?: boolean;
  /** Check ownership after pre-send gates, without abandoning a dispatched request. */
  beforeDispatch?: () => boolean;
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
  private readonly transport: DaemonClientTransport;

  private readonly requestTimeout: number;

  private readonly machineTraceAttributes: Attributes;

  private readonly beforeSend:
    | ((
        request: DaemonClientRequest,
        context: BeforeSendContext
      ) => Promise<void> | void)
    | undefined;

  private pendingRequests = new Map<string, PendingRequest>();

  private ackNotificationWaiters = new Map<string, AckNotificationWaiter>();

  private messageInterceptor: ((data: JsonRpcMessage) => void) | null = null;

  private lastPeerProtocolVersion: string | undefined;

  private lastInboundAt: number | undefined;

  private inboundFrameCount = 0;

  private lastRttMs: number | undefined;

  private readonly transportMessageHandler = (data: JsonRpcMessage) => {
    this.handleMessage(data);
  };

  private readonly transportCloseHandler = (code: number, reason: string) => {
    this.rejectAllPending(code, reason);
  };

  constructor(config: RequestEngineConfig) {
    this.transport = config.transport;
    this.requestTimeout = config.requestTimeout;
    this.machineTraceAttributes = config.machineTraceAttributes;
    this.beforeSend = config.beforeSend;

    this.transport.on('message', this.transportMessageHandler);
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

    if (meta?.traceparent) {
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
   * While a request waits for its response, when the connection last showed
   * any sign of life: the later of when the oldest pending request went out
   * and when the last frame came in. Undefined with no request pending. A
   * value far in the past means requests wait and nothing arrives, which is
   * how a half-open socket looks without a heartbeat.
   */
  getSilentSince(): number | undefined {
    let oldestSentAt: number | undefined;
    for (const { sentAt } of this.pendingRequests.values()) {
      if (sentAt === undefined) continue;
      if (oldestSentAt === undefined || sentAt < oldestSentAt) {
        oldestSentAt = sentAt;
      }
    }
    if (oldestSentAt === undefined) return undefined;
    return Math.max(oldestSentAt, this.lastInboundAt ?? 0);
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
    return this.lastPeerProtocolVersion;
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
    options?: RequestEngineCallOptions
  ): Promise<z.infer<T>> {
    const params = request.params as Record<string, unknown> | undefined;
    const sessionId =
      typeof params?.sessionId === 'string' ? params.sessionId : undefined;
    const requestTimeout = options?.timeoutOverride ?? this.requestTimeout;
    const calledAt = Date.now();
    const remainingTimeout = () =>
      options?.timeoutCoversPreSend
        ? requestTimeout - (Date.now() - calledAt)
        : requestTimeout;

    return OtelTracing.trace(
      SpanName.WEB_RPC_REQUEST,
      async (rpcSpan, spanContext) => {
        if (options?.signal?.aborted || options?.beforeDispatch?.() === false) {
          throw new OperationCanceledError(request.method);
        }
        if (this.beforeSend) {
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

        if (!this.transport.isConnected()) {
          throw new DaemonClientError('Daemon transport not connected');
        }

        // Resuming from the gate wait above is a microtask hop of its own, and
        // an abort in that gap has no listener to observe it.
        if (options?.signal?.aborted || options?.beforeDispatch?.() === false) {
          throw new OperationCanceledError(request.method);
        }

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
        const _meta: TraceContextMeta = {};
        OtelTracing.injectContext(_meta, spanContext);
        const tracedRequest = _meta.traceparent
          ? { ...request, _meta }
          : request;

        return new Promise((resolve, reject) => {
          const signal = options?.signal;
          let onAbort: (() => void) | undefined;
          const detachAbort = () => {
            if (onAbort) signal?.removeEventListener('abort', onAbort);
          };

          const timeout = setTimeout(() => {
            rpcSpan.setAttributes({
              [SpanAttribute.FACTORY_RPC_TIMED_OUT]: true,
            });
            this.pendingRequests.delete(id);
            detachAbort();
            reject(new RequestTimeoutError(method, id, requestTimeout));
          }, sendTimeout);

          this.pendingRequests.set(id, {
            method,
            // Dropping the pending entry on settle keeps a response that
            // arrives after cancellation unmatched, so it is discarded
            // instead of resolving an owner that has already moved on.
            resolve: (value: unknown) => {
              detachAbort();
              resolve(value);
            },
            reject: (error: Error) => {
              detachAbort();
              reject(error);
            },
            sessionId,
            timeout,
            schema: responseSchema,
            sentAt: Date.now(),
          });

          if (signal) {
            onAbort = () => {
              const pending = this.pendingRequests.get(id);
              if (!pending) return;
              clearTimeout(pending.timeout);
              this.pendingRequests.delete(id);
              detachAbort();
              reject(new OperationCanceledError(method));
            };
            signal.addEventListener('abort', onAbort, { once: true });
          }

          this.transport.send(tracedRequest);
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
    options?: RequestEngineCallOptions;
  }): Promise<z.infer<T>> {
    const timeoutMs = options?.timeoutOverride ?? this.requestTimeout;
    const waiter = this.createAckNotificationWaiter({
      request,
      resultSchema: responseSchema,
      mapNotification,
      timeoutMs,
    });

    try {
      const result = await this.request(
        request,
        z.union([DaemonCommandAckResultSchema, responseSchema]),
        options
      );

      if (RequestEngine.isCommandAckResult(result)) {
        logInfo('[Daemon] Command acknowledged by daemon', {
          method: request.method,
          requestId: request.id,
        });
        waiter.startTimeout();
        return await waiter.promise;
      }

      waiter.cleanup();
      return result;
    } catch (error) {
      waiter.cleanup();
      throw error;
    }
  }

  /**
   * Reply to a daemon-initiated request (permission / askUser). Fire and
   * forget: nothing is tracked and no response is awaited.
   */
  sendResponse(requestId: string, result: unknown): void {
    const response = {
      type: 'response' as const,
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: requestId,
      result,
    };

    this.transport.send(response);
  }

  /** Fail a daemon-initiated request, fire and forget like {@link sendResponse}. */
  sendErrorResponse(requestId: string, error: JsonRpcError): void {
    this.transport.send({
      type: 'response' as const,
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: requestId,
      error,
    });
  }

  /**
   * Reject all pending work when the connection closes.
   * Without this, in-flight requests (e.g. daemon.authenticate) would
   * hang until their individual timeouts fire.
   */
  private rejectAllPending(code: number, reason: string): void {
    this.failAllPending(new ConnectionClosedError(code, reason));
  }

  destroy(): void {
    this.failAllPending(new ClientDestroyedError());

    this.transport.off('message', this.transportMessageHandler);
    this.transport.off('close', this.transportCloseHandler);
    this.transport.disconnect();
  }

  /** Settle and drop every tracked request and ack waiter. */
  private failAllPending(error: Error): void {
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pendingRequests.clear();

    for (const waiter of this.ackNotificationWaiters.values()) {
      clearTimeout(waiter.timeout);
      waiter.reject(error);
    }
    this.ackNotificationWaiters.clear();
  }

  private static isCommandAckResult(value: unknown): value is CommandAck {
    return (
      typeof value === 'object' &&
      value !== null &&
      (value as Record<string, unknown>).accepted === true
    );
  }

  private createAckNotificationWaiter<T extends z.ZodTypeAny>({
    request,
    resultSchema,
    mapNotification,
    timeoutMs,
  }: {
    request: DaemonClientRequest;
    resultSchema: T;
    mapNotification: (
      notification: DaemonSessionNotificationParams['notification']
    ) => z.infer<T> | undefined;
    timeoutMs: number;
  }): {
    promise: Promise<z.infer<T>>;
    cleanup: () => void;
    startTimeout: () => void;
  } {
    const promise = new Promise<z.infer<T>>((resolve, reject) => {
      this.ackNotificationWaiters.set(request.id, {
        resultSchema,
        mapNotification,
        resolve: (result) => resolve(result as z.infer<T>),
        reject,
        timeout: undefined,
      });
    });

    promise.catch(() => {
      // The request may complete with a legacy full response, in which case this
      // speculative waiter is cleaned up without being awaited.
    });

    return {
      promise,
      cleanup: () => {
        const waiter = this.ackNotificationWaiters.get(request.id);
        if (!waiter) return;
        clearTimeout(waiter.timeout);
        this.ackNotificationWaiters.delete(request.id);
      },
      startTimeout: () => {
        const waiter = this.ackNotificationWaiters.get(request.id);
        if (!waiter) return;
        const timeout = setTimeout(() => {
          this.ackNotificationWaiters.delete(request.id);
          waiter.reject(
            new RequestTimeoutError(request.method, request.id, timeoutMs)
          );
        }, timeoutMs);
        timeout.unref?.();
        waiter.timeout = timeout;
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
    if (!waiter) {
      return;
    }

    const mappedResult = waiter.mapNotification(notification);
    if (mappedResult === undefined) {
      return;
    }

    const validationResult = waiter.resultSchema.safeParse(mappedResult);
    clearTimeout(waiter.timeout);
    this.ackNotificationWaiters.delete(notification.requestId);

    if (!validationResult.success) {
      waiter.reject(
        new MetaError('ACK notification result validation failed', {
          cause: validationResult.error,
        })
      );
      return;
    }

    waiter.resolve(validationResult.data);
  }

  private handleMessage(message: JsonRpcMessage): void {
    const receivedAt = Date.now();
    this.lastInboundAt = receivedAt;
    this.inboundFrameCount += 1;
    // Let consumers intercept for notifications
    if (this.messageInterceptor) {
      this.messageInterceptor(structuredClone(message));
    }

    try {
      this.handleAckCompatibleNotification(message);

      if (
        message.type === 'response' &&
        typeof message.factoryProtocolVersion === 'string'
      ) {
        this.lastPeerProtocolVersion = message.factoryProtocolVersion;
      }

      // Only handle responses for our pending requests
      if (
        message.type === 'response' &&
        message.id &&
        this.pendingRequests.has(message.id)
      ) {
        const pending = this.pendingRequests.get(message.id)!;
        clearTimeout(pending.timeout);
        this.pendingRequests.delete(message.id);
        if (pending.sentAt !== undefined) {
          this.lastRttMs = receivedAt - pending.sentAt;
        }

        if (message.error) {
          pending.reject(
            new JsonRpcRequestError(
              `RPC Error: ${message.error.message}`,
              message.error,
              message.id
            )
          );
          return;
        }

        if (!('result' in message) || message.result === undefined) {
          pending.reject(
            new JsonRpcRequestError(
              'Response missing result field',
              { code: -32600, message: 'Response missing result field' },
              message.id
            )
          );
          return;
        }

        try {
          const validated = pending.schema.parse(message.result);
          pending.resolve(validated);
        } catch (error) {
          const firstIssue =
            error instanceof z.ZodError ? error.issues[0] : undefined;
          const peerProtocolVersion = this.lastPeerProtocolVersion;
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
            count:
              error instanceof z.ZodError ? error.issues.length : undefined,
            currentVersion: FACTORY_PROTOCOL_VERSION,
            errorCode,
            errorType,
            machineType:
              typeof machineType === 'string' ? machineType : undefined,
            method: pending.method,
            reason,
            requestId: message.id,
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
        }
      }
    } catch (error) {
      logWarn('[Daemon] Failed to parse message', { cause: error });
    }
  }
}
