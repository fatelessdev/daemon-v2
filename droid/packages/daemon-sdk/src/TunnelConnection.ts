import { EventEmitter } from 'eventemitter3';
import { WebSocket } from 'isows';

import { relayComputerTunnelUrl } from '@factory/droid-sdk-core/computers';
import {
  TunnelStreamCloseCode,
  WebSocketCloseCode,
} from '@factory/droid-sdk-core/protocol/shared';

import { OtelTracing, retry } from './deps';
import { SpanAttribute, SpanName } from './enums';
import { MetaError, TunnelClosedError } from './errors';
import { authenticateRelay } from './relay-auth';
import { FactoryDaemonTransport } from './telemetry-values';

import type { TunnelConnectionEvents, TunnelConnectionOptions } from './types';

const CONNECT_TIMEOUT_MS = 30_000;
const MAX_CONNECT_RETRIES = 10;
const CONNECT_RETRY_POLL_INTERVAL_MS = 2_000;

/**
 * A raw binary WebSocket tunnel to a daemon's localhost port via the relay.
 *
 * Connects to the relay's `/v0/computer/:id/tunnel?port=X` route, performs
 * relay auth, then provides a bidirectional binary stream.
 */
export class TunnelConnection extends EventEmitter<TunnelConnectionEvents> {
  private ws: WebSocket | null = null;

  /**
   * Set by `close()`, and never cleared: a closed tunnel does not reconnect.
   *
   * `close()` has to work while the tunnel is dialing, because a caller can
   * detect its reason to stop before the socket exists (the local socket closed
   * mid-connect, the viewer window was destroyed). There is nothing to close at
   * that moment, so the intent is recorded here and `doConnect` refuses to
   * adopt the socket it opens. Without it, `connect()` hands back a live tunnel
   * nobody holds: the socket and its TCP connection to the target stay up until
   * the far end drops them.
   */
  private closed = false;

  /**
   * Aborted by `close()`, so work already in flight gives up instead of
   * finishing for a caller that is gone: the relay handshake otherwise waits
   * out its own timeout after the reader has stopped caring.
   */
  private readonly closedSignal = new AbortController();

  private readonly options: TunnelConnectionOptions;

  constructor(options: TunnelConnectionOptions) {
    super();
    this.options = options;
  }

  /* eslint-disable no-use-before-define -- mutual recursion between handlers */
  private doConnect(url: string): Promise<void> {
    // A tunnel that is already closed has nothing to dial for: refuse before
    // opening a socket rather than after, so a caller that gave up costs no
    // handshake and never sees a dial error in place of the close it asked for.
    if (this.closed) return Promise.reject(new TunnelClosedError());
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';

      const timeout = setTimeout(() => {
        ws.close();
        reject(new MetaError('Tunnel connection timeout', { url }));
      }, CONNECT_TIMEOUT_MS);

      const cleanup = () => {
        clearTimeout(timeout);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
      };

      const onOpen = () => {
        cleanup();
        // A close that arrived mid-dial owns this socket: give it the close it
        // asked for and let `connect()` fail, so no caller is handed a tunnel
        // it already abandoned.
        if (this.closed) {
          ws.close(WebSocketCloseCode.NORMAL_CLOSURE, 'tunnel closed');
          reject(new TunnelClosedError());
          return;
        }
        this.ws = ws;
        this.setupConnectHandlers();
        resolve();
      };

      const onError = () => {
        // Wait for close event
      };

      const onClose: NonNullable<WebSocket['onclose']> = (event) => {
        cleanup();
        reject(
          new MetaError('Tunnel connection failed', {
            reason: event.reason,
            code: event.code,
          })
        );
      };

      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    });
  }

  // Callers must ensure the sandbox is awake before calling connect().
  // connectWithRetry handles this via its ensureRunning param.
  async connect(): Promise<void> {
    const url = relayComputerTunnelUrl({
      relayUrl: this.options.relayUrl,
      computerId: this.options.computerId,
      port: this.options.port,
    });

    const maxAttempts =
      this.options.maxConnectAttempts ?? MAX_CONNECT_RETRIES + 1;

    await OtelTracing.trace(
      SpanName.WEBSOCKET_CONNECT,
      async () => {
        const attempt = retry(
          async () => {
            try {
              await this.doConnect(url);
              await this.establishRelaySession();
              this.setupDataHandlers();
            } catch (error) {
              this.releaseSocket();
              // One translation for every await in the attempt: a close that
              // landed during the dial, the token fetch, or the handshake
              // surfaces as the close it was, so the retry loop stops here
              // instead of sleeping out a delay the caller will never use.
              throw this.closed ? new TunnelClosedError() : error;
            }
          },
          {
            retries: maxAttempts,
            delay: CONNECT_RETRY_POLL_INTERVAL_MS,
            // Redialing cannot satisfy a caller that closed mid-dial, and the
            // next attempt would refuse the same way.
            isRetryableError: (error) => !(error instanceof TunnelClosedError),
          }
        );

        await attempt();
      },
      {
        attributes: {
          [SpanAttribute.WEBSOCKET_URL]: url,
          [SpanAttribute.FACTORY_DAEMON_TRANSPORT]:
            FactoryDaemonTransport.WsRelay,
          'factory.relay.target_port': this.options.port,
          'factory.relay.computer_id': this.options.computerId,
        },
      }
    );
  }

  send(data: ArrayBuffer | Uint8Array<ArrayBuffer>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new MetaError('Tunnel is not connected');
    }
    this.ws.send(data);
  }

  /**
   * @param closeCode the one close code that describes what this client knows
   * about the stream it was forwarding. `TunnelStreamEnded` means every byte it
   * meant to send was handed over, so the daemon may finish the target's stream;
   * `TunnelStreamAborted` means the forward failed with the stream unfinished,
   * so the daemon must cut it; omitting it means the client cannot tell, so the
   * socket closes with the ordinary code and no stream verdict is sent.
   */
  close(closeCode?: TunnelStreamCloseCode): void {
    if (this.closed) return;
    this.closed = true;
    this.releaseSocket(closeCode);
    this.closedSignal.abort(new TunnelClosedError());
  }

  /** Detaches the socket, if one is attached, without marking the tunnel closed. */
  private releaseSocket(closeCode?: TunnelStreamCloseCode): void {
    if (!this.ws) return;
    if (this.ws.readyState === WebSocket.OPEN) {
      // A caller that cannot tell sends the ordinary close, which is what every
      // client that predates this signal sends too.
      this.ws.close(
        closeCode ?? WebSocketCloseCode.NORMAL_CLOSURE,
        'tunnel closed'
      );
    }
    this.ws = null;
  }

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  /**
   * Bytes queued on the tunnel WebSocket that have not been sent yet, or 0 when
   * no socket is attached: before `connect()` and after `close()` or a remote
   * close detaches it.
   */
  get bufferedAmount(): number {
    return this.ws?.bufferedAmount ?? 0;
  }

  /* eslint-enable no-use-before-define */

  private setupConnectHandlers(): void {
    if (!this.ws) return;

    this.ws.addEventListener('close', (event) => {
      this.emit('close', event.code, event.reason);
      this.ws = null;
    });

    this.ws.addEventListener('error', () => {
      this.emit('error', new Error('Tunnel WebSocket error'));
    });
  }

  private setupDataHandlers(): void {
    if (!this.ws) return;

    this.ws.addEventListener('message', (event) => {
      const { data } = event;
      if (data instanceof ArrayBuffer) {
        this.emit('data', data);
      } else if (ArrayBuffer.isView(data)) {
        const copy = new Uint8Array(data.byteLength);
        copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        this.emit('data', copy.buffer);
      } else if (typeof data !== 'string') {
        this.emit('data', new Uint8Array(data).buffer);
      }
    });
  }

  private async establishRelaySession(): Promise<void> {
    const token = await this.options.getAccessToken();
    if (!token) {
      this.releaseSocket();
      throw new MetaError('No access token for relay authentication');
    }

    const activeOrganizationId =
      (await this.options.getActiveOrganizationId?.()) ?? null;

    if (!this.ws) {
      throw new MetaError('Not connected');
    }

    const ws = this.ws;
    const wrappedHandlers = new Map<
      (data: string) => void,
      (e: MessageEvent) => void
    >();

    await authenticateRelay({
      // A close during the handshake settles it immediately, as the close that
      // landed during the dial does, instead of holding for the auth timeout.
      signal: this.closedSignal.signal,
      transport: {
        send: (data) => ws.send(data),
        addMessageListener: (listener) => {
          const handler = (event: MessageEvent) => {
            if (typeof event.data === 'string') listener(event.data);
          };
          wrappedHandlers.set(listener, handler);
          ws.addEventListener('message', handler);
        },
        removeMessageListener: (listener) => {
          const handler = wrappedHandlers.get(listener);
          if (handler) {
            ws.removeEventListener('message', handler);
            wrappedHandlers.delete(listener);
          }
        },
      },
      credential: {
        token,
        ...(activeOrganizationId ? { activeOrganizationId } : {}),
      },
      // TunnelConnection.establishRelaySession runs inside the outer
      // WEBSOCKET_CONNECT trace; no inner handshake span to capture a
      // bulletproof spanContext from. In Node, AsyncHooks preserve the
      // active context across awaits; in the browser (web desktop viewer)
      // the context may already be gone, which only drops the trace link.
      traceContext: OtelTracing.getCurrentContext(),
    });
  }
}
