import { EventEmitter } from 'eventemitter3';
import { WebSocket } from 'isows';
import { v4 as uuidv4 } from 'uuid';

import { ConnectionState } from '@factory/droid-sdk-core/protocol/daemon';
import { WebSocketCloseCode } from '@factory/droid-sdk-core/protocol/shared';
import { TransportFrameType } from '@factory/droid-sdk-core/transport-protocol';

import { logWarn, OtelTracing, toError } from './deps';
import { SpanName, SpanEvent, SpanAttribute } from './enums';
import { WebSocketConnectionError } from './errors';
import { raceWithAbort, toWebSocketFrame } from './utils';

import type { DaemonClientTransportEvents } from './transports/types';
import type { WebSocketConnectionConfig, WebSocketFrame } from './types';
import type { TransportFrame } from '@factory/droid-sdk-core/transport-protocol';

type WebSocketConnectionEvents = DaemonClientTransportEvents<string> & {
  /** Raw frame received from the WebSocket transport. */
  frame: (frame: WebSocketFrame) => void;
};

interface PhysicalConnectionAttempt {
  controller: AbortController;
  connectionId: string;
  detachAbort: () => void;
  established: boolean;
  socket?: WebSocket;
  cleanupSocket?: () => void;
}

/**
 * Reconnecting WebSocket transport that preserves text and binary payloads in
 * a discriminated frame event. Binary bytes are never decoded as text.
 */
export class WebSocketConnection extends EventEmitter<WebSocketConnectionEvents> {
  private readonly maxConnectRetries: number;

  private readonly initialRetryDelayMs: number;

  private readonly maxRetryDelayMs: number;

  private readonly connectionTimeoutMs: number;

  private attempt: PhysicalConnectionAttempt | undefined;

  constructor(config: WebSocketConnectionConfig) {
    super();
    this.maxConnectRetries = config.maxConnectRetries;
    this.initialRetryDelayMs = config.initialRetryDelayMs;
    this.maxRetryDelayMs = config.maxRetryDelayMs;
    this.connectionTimeoutMs = config.connectionTimeoutMs;
  }

  /**
   * Owns one abortable dial/retry lifetime, then the established socket.
   * Pre-open failures are private retries; only an established remote close
   * emits `close`. Exhausting the dial budget rejects this promise instead.
   */
  async connect(url: string, signal?: AbortSignal): Promise<void> {
    if (this.attempt) {
      throw new WebSocketConnectionError(
        'WebSocket is already connected or connecting'
      );
    }
    const attempt: PhysicalConnectionAttempt = {
      controller: new AbortController(),
      connectionId: uuidv4(),
      detachAbort: () => {},
      established: false,
    };
    const onAbort = () => this.endAttempt(attempt, signal?.reason);
    attempt.detachAbort = () => signal?.removeEventListener('abort', onAbort);
    this.attempt = attempt;
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    try {
      for (let retry = 0; ; retry += 1) {
        attempt.controller.signal.throwIfAborted();
        try {
          await this.doConnect(url, attempt);
          attempt.controller.signal.throwIfAborted();
          return;
        } catch (error) {
          // Cancellation owns the reason and never consumes a retry budget.
          attempt.controller.signal.throwIfAborted();
          if (retry >= this.maxConnectRetries) throw error;
          logWarn('[Daemon] WebSocket connection attempt failed', {
            cause: error,
          });
          await this.waitForRetry(
            attempt,
            Math.min(
              this.initialRetryDelayMs * 2 ** retry,
              this.maxRetryDelayMs
            )
          );
        }
      }
    } catch (error) {
      this.endAttempt(attempt, error);
      throw error;
    }
  }

  private async waitForRetry(
    attempt: PhysicalConnectionAttempt,
    delay: number
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await raceWithAbort(
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, delay);
        }),
        attempt.controller.signal
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private isCurrent(
    attempt: PhysicalConnectionAttempt,
    socket: WebSocket
  ): boolean {
    return (
      this.attempt === attempt &&
      attempt.socket === socket &&
      !attempt.controller.signal.aborted
    );
  }

  private async doConnect(
    url: string,
    attempt: PhysicalConnectionAttempt
  ): Promise<void> {
    await OtelTracing.trace(
      SpanName.WEBSOCKET_CONNECT,
      async (span) => {
        attempt.controller.signal.throwIfAborted();
        span.addEvent(SpanEvent.CONNECTING);
        let socket: WebSocket;
        try {
          socket = new WebSocket(url);
        } catch (cause) {
          throw new WebSocketConnectionError('Failed to create WebSocket', {
            originalError: toError(cause),
          });
        }
        attempt.socket = socket;
        socket.binaryType = 'arraybuffer';

        await new Promise<void>((resolve, reject) => {
          let errorOccurred = false;
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const signal = attempt.controller.signal;

          const handlers = {
            cleanup: (): void => {
              clearTimeout(timer);
              signal.removeEventListener('abort', handlers.onAbort);
              socket.removeEventListener('open', handlers.onOpen);
              socket.removeEventListener('error', handlers.onError);
              socket.removeEventListener('close', handlers.onClose);
              if (attempt.cleanupSocket === handlers.cleanup)
                attempt.cleanupSocket = undefined;
            },
            rejectDial: (error: unknown): void => {
              if (settled) return;
              settled = true;
              handlers.cleanup();
              if (attempt.socket === socket) attempt.socket = undefined;
              this.closeSocket(socket);
              reject(error);
            },
            onAbort: (): void => handlers.rejectDial(signal.reason),
            onOpen: (): void => {
              if (settled || !this.isCurrent(attempt, socket)) return;
              settled = true;
              attempt.established = true;
              handlers.cleanup();
              span.addEvent(SpanEvent.CONNECTED);
              this.setupOngoingHandlers(attempt, socket);
              // Resolve before notifying observers: a throwing observer must not
              // strand the physical dial. Cancellation still wins in connect().
              resolve();
              this.emit('open');
            },
            onError: (): void => {
              if (settled || !this.isCurrent(attempt, socket)) return;
              // Native error events have no details; await close or the deadline.
              errorOccurred = true;
              span.addEvent(SpanEvent.ERROR);
            },
            onClose: (event: globalThis.CloseEvent): void => {
              if (settled || !this.isCurrent(attempt, socket)) return;
              const message =
                event.reason ||
                (errorOccurred
                  ? `Failed to connect to ${url}`
                  : 'Connection closed before opening');
              span.addEvent(SpanEvent.CLOSED, {
                [SpanAttribute.WEBSOCKET_CLOSE_CODE]: event.code,
                [SpanAttribute.WEBSOCKET_CLOSE_REASON]: event.reason,
              });
              handlers.rejectDial(
                new WebSocketConnectionError(
                  `${message} (code: ${event.code})`,
                  {
                    closeCode: event.code,
                    closeReason: event.reason,
                  }
                )
              );
            },
          };

          attempt.cleanupSocket = handlers.cleanup;
          signal.addEventListener('abort', handlers.onAbort, { once: true });
          socket.addEventListener('open', handlers.onOpen);
          socket.addEventListener('error', handlers.onError);
          socket.addEventListener('close', handlers.onClose);
          timer = setTimeout(() => {
            if (settled || !this.isCurrent(attempt, socket)) return;
            span.addEvent(SpanEvent.TIMEOUT);
            handlers.rejectDial(
              new WebSocketConnectionError('Connection timeout', {
                timeoutMs: this.connectionTimeoutMs,
                url,
              })
            );
          }, this.connectionTimeoutMs);
          if (signal.aborted) handlers.onAbort();
        });
      },
      {
        attributes: {
          [SpanAttribute.WEBSOCKET_URL]: url,
          [SpanAttribute.WEBSOCKET_CONNECTION_ID]: attempt.connectionId,
        },
      }
    );
  }

  private setupOngoingHandlers(
    attempt: PhysicalConnectionAttempt,
    socket: WebSocket
  ): void {
    const onMessage = (event: MessageEvent) => {
      if (!this.isCurrent(attempt, socket)) return;
      let frame: WebSocketFrame;
      try {
        frame = toWebSocketFrame(event.data);
      } catch (error) {
        logWarn('[Daemon] Unsupported WebSocket frame', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        this.emit('error', toError(error));
        return;
      }
      this.emit('frame', frame);
    };
    const onError = () => {
      if (!this.isCurrent(attempt, socket)) return;
      this.emit(
        'error',
        new WebSocketConnectionError('WebSocket error occurred')
      );
    };
    const onClose = (event: globalThis.CloseEvent) => {
      if (!this.isCurrent(attempt, socket)) return;
      // Relinquish the old attempt before notifying observers, which may dial
      // a replacement synchronously. Queued old callbacks cannot touch it.
      this.endAttempt(
        attempt,
        new WebSocketConnectionError('WebSocket closed', {
          closeCode: event.code,
          closeReason: event.reason,
        })
      );
      this.emit('close', event.code, event.reason);
    };
    attempt.cleanupSocket = () => {
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('error', onError);
      socket.removeEventListener('close', onClose);
    };
    socket.addEventListener('message', onMessage);
    socket.addEventListener('error', onError);
    socket.addEventListener('close', onClose);
  }

  private closeSocket(socket: WebSocket): void {
    try {
      if (socket.readyState === WebSocket.OPEN) {
        socket.close(WebSocketCloseCode.NORMAL_CLOSURE, 'Client disconnect');
      } else if (socket.readyState === WebSocket.CONNECTING) {
        // Node's `ws` emits an error before close when a pending dial is
        // cancelled. Keep that error observed after the attempt's normal
        // listeners have been detached, then remove the guard on close.
        const onError = () => {};
        const onClose = () => {
          socket.removeEventListener('error', onError);
          socket.removeEventListener('close', onClose);
        };
        socket.addEventListener('error', onError);
        socket.addEventListener('close', onClose);
        socket.close();
      }
    } catch (error) {
      // Best-effort close on an already-broken or half-open socket.
      logWarn('[Daemon] WebSocketConnection error closing socket', {
        cause: error,
      });
    }
  }

  private endAttempt(
    attempt: PhysicalConnectionAttempt,
    reason: unknown
  ): void {
    if (this.attempt === attempt) this.attempt = undefined;
    attempt.detachAbort();
    attempt.controller.abort(reason);
    attempt.cleanupSocket?.();
    attempt.cleanupSocket = undefined;
    const socket = attempt.socket;
    attempt.socket = undefined;
    if (socket) this.closeSocket(socket);
  }

  /** Cancels dialing/backoff immediately; intentional closure emits no close event. */
  disconnect(): void {
    if (this.attempt) {
      this.endAttempt(
        this.attempt,
        new WebSocketConnectionError('WebSocket connection was disconnected')
      );
    }
  }

  /**
   * True once the current physical socket has opened and until it closes or is
   * torn down, including while closing on a half-open socket.
   */
  isEstablished(): boolean {
    return this.attempt?.established === true;
  }

  /**
   * Get the current connection ID for tracing
   * Returns null if not connected
   */
  getConnectionId(): string | null {
    return this.attempt?.connectionId ?? null;
  }

  /**
   * Sends `frame` as exactly one WebSocket message of the same frame type, with
   * no framing, encoding, or envelope added. This mirrors the `frame` event: the
   * peer receives a frame with the same `type` and data.
   *
   * - `TransportFrameType.Text`: `data` is sent unchanged as a text frame.
   * - `TransportFrameType.Binary`: only the bytes inside the `data` view
   *   (`byteOffset` to `byteOffset + byteLength`) are sent, never the rest of
   *   its backing buffer. The bytes are copied before sending, so the caller may
   *   reuse or change `data` after this returns. The peer never decodes them as
   *   text.
   *
   * Sends are not queued. A normal return means the socket accepted the message,
   * not that the peer received it.
   *
   * @throws {WebSocketConnectionError} If the socket is not open, including
   *   while connecting, closing, or reconnecting and after `disconnect()`.
   * @throws {WebSocketConnectionError} If the underlying socket's `send` throws.
   *   The original error is kept as `originalError`.
   */
  send(frame: TransportFrame): void {
    const socket = this.attempt?.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new WebSocketConnectionError('WebSocket is not connected');
    }

    try {
      if (frame.type === TransportFrameType.Text) {
        socket.send(frame.data);
      } else {
        const bytes = new Uint8Array(frame.data.byteLength);
        bytes.set(frame.data);
        socket.send(bytes.buffer);
      }
    } catch (error) {
      throw new WebSocketConnectionError('Failed to send WebSocket message', {
        originalError: toError(error),
      });
    }
  }

  /**
   * Check if WebSocket is connected
   */
  isConnected(): boolean {
    return this.attempt?.socket?.readyState === WebSocket.OPEN;
  }

  /**
   * Get current connection state
   */
  getState(): ConnectionState {
    const socket = this.attempt?.socket;
    if (!socket) return ConnectionState.Disconnected;

    switch (socket.readyState) {
      case WebSocket.CONNECTING:
        return ConnectionState.Connecting;
      case WebSocket.OPEN:
        return ConnectionState.Connected;
      case WebSocket.CLOSING:
        return ConnectionState.Closing;
      case WebSocket.CLOSED:
      default:
        return ConnectionState.Disconnected;
    }
  }
}
