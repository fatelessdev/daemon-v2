import { RelayCloseCode, WebSocketCloseCode } from '@factory/common/shared';
import {
  RelayAuthenticateResponseSchema,
  RelayAuthErrorCode,
  RelayAuthMethod,
  RelayAuthResponseType,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getProcessEnvironment } from '@factory/utils/environment';
import {
  relaySubprotocolOffer,
  resolveWebSocketProxy,
} from '@factory/utils/relay';

import {
  PreOpenConnectionError,
  RelayAdmissionError,
  RelayConnectionClosedError,
} from './errors';

import type { RelayConnectTimings, RelayTransport } from './types';
import type { AuthCredential } from '@factory/common/api/shared';
import type { RelayAuthenticateRequest } from '@factory/common/relay';

/**
 * WebSocket close code Bun reports when the relay does not echo a matching
 * `Sec-WebSocket-Protocol`, i.e. it did not negotiate our subprotocol.
 */
const WS_SUBPROTOCOL_MISMATCH_CODE = 1002;
const WS_CONNECT_TIMEOUT_MS = 10_000;
const LOCAL_CLOSE_REASON = 'closed locally';

enum RelayConnectionPhase {
  Authentication = 'authentication',
  PreOpen = 'pre_open',
}

function createRelayConnectionClosedError(
  message: string,
  close: { code: number; reason: string },
  phase: RelayConnectionPhase
): RelayConnectionClosedError {
  const reasonDetail = close.reason
    ? `reason: ${JSON.stringify(close.reason)}`
    : 'no close reason provided';
  return new RelayConnectionClosedError(
    `${message} (code ${close.code}, ${reasonDetail})`,
    close.code,
    {
      stage: phase,
      ...(close.reason ? { reason: close.reason } : {}),
    }
  );
}

enum RelayProxyState {
  Direct = 'direct',
  Proxy = 'proxy',
}

interface RelayConnectAttempt {
  url: string;
  credential: AuthCredential | undefined;
  connectionEpoch: string | undefined;
  subprotocols: string[] | undefined;
  proxyUrl: string | undefined;
  signal: AbortSignal | undefined;
}

function toRelaySocketError(error: unknown, proxied: boolean): MetaError {
  if (proxied) {
    return new MetaError('Relay proxy connection failed', {
      reason: 'relay_proxy_websocket_error',
    });
  }
  if (error instanceof MetaError) return error;
  return new MetaError(
    error instanceof Error ? error.message : 'WebSocket transport error'
  );
}

/** Resolves standard HTTP proxy variables for Bun WebSockets. */
function resolveRelayProxy(targetUrl: string): string | undefined {
  const proxyUrl = resolveWebSocketProxy(targetUrl, getProcessEnvironment());
  if (!proxyUrl) {
    return undefined;
  }

  const parsedProxy = URL.parse(proxyUrl);
  if (!parsedProxy) {
    throw new MetaError('Invalid relay proxy URL', {
      reason: 'invalid_relay_proxy_url',
    });
  }
  if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
    throw new MetaError('Unsupported relay proxy protocol', {
      reason: 'unsupported_relay_proxy_protocol',
    });
  }

  return proxyUrl;
}

function createProxiedRelayWebSocket(
  url: string,
  subprotocols: string[] | undefined,
  proxyUrl: string
): WebSocket {
  try {
    // @ts-expect-error -- Bun WebSocket accepts { protocols, proxy }; DOM lib type only accepts string | string[]
    return new WebSocket(url, { protocols: subprotocols, proxy: proxyUrl });
  } catch (error) {
    throw toRelaySocketError(error, true);
  }
}

/**
 * RelayTransport implementation backed by the standard WebSocket API
 * (available in Bun and modern Node.js).
 *
 * When a token is provided to {@link connect}, the transport performs
 * relay.authenticate as the first message and waits for a relay.auth_ok
 * response before resolving. This mirrors the daemon's
 * daemon.authenticate pattern at the relay layer.
 */
export class WebSocketRelayTransport implements RelayTransport {
  private ws: WebSocket | null = null;

  /** The active socket once it completed relay authentication. */
  private establishedWs: WebSocket | null = null;

  private messageHandler: ((data: string) => void) | null = null;

  private closeHandler: ((code: number, reason: string) => void) | null = null;

  private errorHandler: ((error: Error) => void) | null = null;

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  async connect(
    url: string,
    credential?: AuthCredential,
    connectionEpoch?: string,
    signal?: AbortSignal
  ): Promise<RelayConnectTimings> {
    const proxyUrl = resolveRelayProxy(url);
    logInfo('[Relay] WebSocket transport proxy resolved', {
      state: proxyUrl ? RelayProxyState.Proxy : RelayProxyState.Direct,
    });

    // Offer the relay subprotocol on the first attempt for liveness probing.
    // Per the WHATWG spec a client that offers a subprotocol the server does
    // not echo fails the connection; Bun surfaces this as close code 1002.
    // Only that signal triggers a no-subprotocol retry, so an unrelated
    // pre-open failure is left to the normal reconnect path.
    try {
      return await this.attemptConnect({
        url,
        credential,
        connectionEpoch,
        subprotocols: relaySubprotocolOffer(),
        proxyUrl,
        signal,
      });
    } catch (error) {
      if (error instanceof PreOpenConnectionError) {
        // The relay deploys before the daemon, so once shipped this only
        // happens during a relay rollback. This is the expected recovery
        // path and the retry usually succeeds, so log at warn rather than
        // capturing an exception to Sentry; a genuine failure of the retry
        // below surfaces through the thrown error to the caller's handler.
        logWarn(
          '[Relay] Relay did not negotiate the factory-relay subprotocol; retrying without it',
          { code: error.code, reason: error.reason }
        );
        return await this.attemptConnect({
          url,
          credential,
          connectionEpoch,
          subprotocols: undefined,
          proxyUrl,
          signal,
        });
      }
      throw error;
    }
  }

  private async attemptConnect({
    url,
    credential,
    connectionEpoch,
    subprotocols,
    proxyUrl,
    signal,
  }: RelayConnectAttempt): Promise<RelayConnectTimings> {
    return new Promise<RelayConnectTimings>((resolve, reject) => {
      if (signal?.aborted) {
        reject(
          new MetaError('Relay connection attempt aborted', {
            stage: RelayConnectionPhase.PreOpen,
          })
        );
        return;
      }

      // Phase timestamps for connect-latency attribution. `attemptStartedAt`
      // anchors socket bring-up; the probe/handshake windows are measured
      // independently because they only run on the authenticated path.
      const attemptStartedAt = Date.now();
      let socketOpenedAt: number | undefined;
      // Retained at 0 for the RelayConnectTimings contract: the old /health
      // auth-requirement probe was removed, so there is no probe phase.
      const probeMs = 0;
      let handshakeStartedAt: number | undefined;

      // Bun supports proxy options, but the DOM WebSocket type does not.
      const ws =
        proxyUrl !== undefined
          ? createProxiedRelayWebSocket(url, subprotocols, proxyUrl)
          : subprotocols !== undefined
            ? new WebSocket(url, subprotocols)
            : new WebSocket(url);

      // Tracks whether we're waiting for relay.auth_ok
      let awaitingRelayAuth = false;
      let settled = false;
      let opened = false;
      // Becomes true only once this socket is the live, fully-established
      // connection. Gates the close-handler notification so a pre-open
      // failure (or a stale close from a superseded attempt) is reported
      // solely through the connect() promise.
      let established = false;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let authTimer: ReturnType<typeof setTimeout> | undefined;
      // Detaches the caller's abort listener once the attempt settles.
      const abortListener = new AbortController();

      const cleanupFailedConnection = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = undefined;
        }
        if (authTimer) {
          clearTimeout(authTimer);
          authTimer = undefined;
        }
        if (this.ws === ws) {
          this.ws = null;
        }
        if (
          ws.readyState !== WebSocket.CLOSED &&
          ws.readyState !== WebSocket.CLOSING
        ) {
          try {
            ws.close();
          } catch (error) {
            logWarn('[Relay] Failed to close rejected relay websocket', {
              cause:
                proxyUrl !== undefined
                  ? toRelaySocketError(error, true)
                  : error,
            });
          }
        }
      };

      const settleReject = (
        error: MetaError,
        close?: { code: number; reason: string }
      ) => {
        if (settled) return;
        settled = true;
        abortListener.abort();
        cleanupFailedConnection();
        if (
          !opened &&
          subprotocols !== undefined &&
          close?.code === WS_SUBPROTOCOL_MISMATCH_CODE
        ) {
          reject(new PreOpenConnectionError(error, close.code, close.reason));
          return;
        }
        reject(error);
      };

      const settleResolve = () => {
        if (settled) return;
        settled = true;
        abortListener.abort();
        established = true;
        this.establishedWs = ws;
        if (authTimer) {
          clearTimeout(authTimer);
          authTimer = undefined;
        }
        resolve({
          socketOpenMs: (socketOpenedAt ?? Date.now()) - attemptStartedAt,
          probeMs,
          handshakeMs:
            handshakeStartedAt !== undefined
              ? Date.now() - handshakeStartedAt
              : 0,
        });
      };

      ws.onopen = () => {
        opened = true;
        socketOpenedAt = Date.now();
        this.ws = ws;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = undefined;
        }

        // No credential -> nothing to authenticate; the socket is ready.
        if (!credential) {
          settleResolve();
          return;
        }

        // Relay authentication is mandatory on every relay (shipped in
        // #11494, which predates the factory-relay subprotocol in #14733), so
        // there is no auth-optional relay to detect -- authenticate
        // immediately and wait for relay.auth_ok. This drops the extra
        // /health probe round trip the old backward-compat shim ran on every
        // connect. A rollback to a pre-auth relay is not a supported target;
        // the relay always deploys ahead of the daemon.
        try {
          awaitingRelayAuth = true;
          authTimer = setTimeout(() => {
            settleReject(new MetaError('Relay authentication timed out'));
          }, 10_000);
          const request = {
            method: RelayAuthMethod.AUTHENTICATE,
            ...credential,
            connectionEpoch,
          } satisfies RelayAuthenticateRequest;
          handshakeStartedAt = Date.now();
          ws.send(JSON.stringify(request));
        } catch (error) {
          const socketError = toRelaySocketError(error, proxyUrl !== undefined);
          logWarn('[Relay] WebSocket transport connection setup failed', {
            cause: socketError,
          });
          settleReject(socketError);
        }
      };

      ws.onerror = (event) => {
        const error =
          proxyUrl !== undefined
            ? toRelaySocketError(event, true)
            : new MetaError('WebSocket transport error', {
                message: 'message' in event ? String(event.message) : 'unknown',
              });
        if (!settled) {
          settleReject(error);
        } else {
          this.errorHandler?.(error);
        }
      };

      ws.onmessage = (event) => {
        if (typeof event.data !== 'string') return;

        if (awaitingRelayAuth) {
          awaitingRelayAuth = false;
          let json: unknown;
          try {
            json = JSON.parse(event.data);
          } catch (err) {
            logWarn('[Relay] Failed to parse relay auth response', {
              cause: err,
            });
            settleReject(new MetaError('relay auth: invalid JSON response'));
            return;
          }
          const result = RelayAuthenticateResponseSchema.safeParse(json);
          if (
            result.success &&
            result.data.type === RelayAuthResponseType.AuthOk
          ) {
            settleResolve();
          } else if (
            result.success &&
            result.data.type === RelayAuthResponseType.AuthError
          ) {
            settleReject(
              new RelayAdmissionError(
                result.data.code,
                result.data.message,
                result.data.retryable,
                result.data.retryAfterMs
              )
            );
          } else {
            settleReject(new MetaError('relay authentication failed'));
          }
          return;
        }

        // A socket detached by close() may still deliver buffered frames.
        if (this.ws !== ws) return;
        this.messageHandler?.(event.data);
      };

      ws.onclose = (event) => {
        // A pre-open retry can leave the prior socket's close firing after
        // the new socket is live; only clear it if it is still the active one.
        const isActiveSocket = this.ws === ws;
        if (isActiveSocket) {
          this.ws = null;
          this.establishedWs = null;
        }
        const close = { code: event.code, reason: event.reason };
        if (awaitingRelayAuth) {
          if (event.code === RelayCloseCode.DuplicateComputerConflict) {
            settleReject(
              new RelayAdmissionError(
                RelayAuthErrorCode.ComputerAlreadyConnected,
                'computer already connected',
                false
              ),
              close
            );
            return;
          }
          settleReject(
            createRelayConnectionClosedError(
              'WebSocket closed during relay authentication',
              close,
              RelayConnectionPhase.Authentication
            ),
            close
          );
        } else {
          settleReject(
            createRelayConnectionClosedError(
              'WebSocket closed before relay connection was established',
              close,
              RelayConnectionPhase.PreOpen
            ),
            close
          );
        }
        // Only notify the close handler for a connection that actually
        // went live. A pre-open close -- including the subprotocol-mismatch
        // fallback and a stale close from a superseded attempt -- is
        // surfaced through the connect() promise, so notifying here would
        // schedule a duplicate reconnect while connect() is still retrying.
        if (established && isActiveSocket) {
          this.closeHandler?.(event.code, event.reason);
        }
      };

      connectTimer = setTimeout(() => {
        settleReject(
          new MetaError('WebSocket connection timed out before opening', {
            stage: RelayConnectionPhase.PreOpen,
          })
        );
      }, WS_CONNECT_TIMEOUT_MS);

      signal?.addEventListener(
        'abort',
        () => {
          settleReject(
            new MetaError('Relay connection attempt aborted', {
              stage: opened
                ? RelayConnectionPhase.Authentication
                : RelayConnectionPhase.PreOpen,
            })
          );
        },
        { once: true, signal: abortListener.signal }
      );
    });
  }

  send(data: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new MetaError('WebSocket is not connected');
    }
    this.ws.send(data);
  }

  close(): void {
    const ws = this.ws;
    if (!ws) return;
    const wasEstablished = this.establishedWs === ws;
    // Detaching first makes the socket's eventual onclose stale. A dead
    // socket (e.g. after a VM pause) may take seconds to finish the close
    // handshake, so the loss is reported now instead of waiting for it.
    this.ws = null;
    this.establishedWs = null;
    ws.close();
    if (wasEstablished) {
      this.closeHandler?.(
        WebSocketCloseCode.NORMAL_CLOSURE,
        LOCAL_CLOSE_REASON
      );
    }
  }

  onMessage(handler: (data: string) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: (code: number, reason: string) => void): void {
    this.closeHandler = handler;
  }

  onError(handler: (error: Error) => void): void {
    this.errorHandler = handler;
  }
}
