import {
  RelayAuthMethod,
  RelayAuthResponseType,
  RelayAuthenticateResponseSchema,
} from '@factory/droid-sdk-core/protocol/daemon';

import { RELAY_AUTH_TIMEOUT_MS } from './constants';
import { logWarn, OtelTracing } from './deps';
import {
  MetaError,
  RelayAuthRejectedError,
  RelayAuthTimeoutError,
  WebSocketConnectionError,
} from './errors';

import type { DaemonAuthenticationCredential } from './session/types';
import type { RelayAuthTransport } from './types';
import type { Context } from '@opentelemetry/api';

/**
 * Authenticates an open transport with the relay.
 *
 * Resolves after `relay.auth_ok` with an optional relay-assigned client ID.
 * Rejects when the relay declines
 * authentication, the transport closes or errors, or the handshake times out.
 * A synchronous transport send failure is also surfaced as a rejection.
 *
 * @throws {RelayAuthRejectedError} If the relay rejects authentication.
 * @throws {RelayAuthTimeoutError} If the relay does not respond in time.
 * @throws {WebSocketConnectionError} If the transport closes during auth.
 * @throws {MetaError} If the transport reports an error during auth.
 */
export function authenticateRelay({
  transport,
  credential,
  traceContext,
  sharedSessionId,
  awaitComputerMs,
  signal,
}: {
  transport: RelayAuthTransport;
  credential: DaemonAuthenticationCredential;
  traceContext: Context;
  /** Shared session a member connection drives; see the transport config. */
  sharedSessionId?: string;
  /**
   * How long the relay may hold the handshake until the computer's daemon
   * connects, for a dial made while the computer wakes. Extends the timeout
   * by the same amount. Relays that predate it answer at once.
   */
  awaitComputerMs?: number;
  signal?: AbortSignal;
}): Promise<{ clientId?: string }> {
  const timeoutMs = RELAY_AUTH_TIMEOUT_MS + (awaitComputerMs ?? 0);
  return new Promise<{ clientId?: string }>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const handlers = {
      settle: (fn: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', handlers.onAbort);
        transport.removeMessageListener(handlers.onMessage);
        if (transport.removeCloseListener)
          transport.removeCloseListener(handlers.onClose);
        if (transport.removeErrorListener)
          transport.removeErrorListener(handlers.onError);
        fn();
      },
      onAbort: (): void => handlers.settle(() => reject(signal?.reason)),
      onMessage: (data: string): void => {
        let json: unknown;
        try {
          json = JSON.parse(data);
        } catch (err) {
          logWarn('[Daemon] Failed to parse relay auth message', {
            cause: err,
          });
          return;
        }
        const result = RelayAuthenticateResponseSchema.safeParse(json);
        if (!result.success) return;

        const response = result.data;
        if (response.type === RelayAuthResponseType.AuthOk) {
          handlers.settle(() =>
            resolve(
              response.clientId === undefined
                ? {}
                : { clientId: response.clientId }
            )
          );
          return;
        }
        handlers.settle(() =>
          reject(
            new RelayAuthRejectedError(
              response.message,
              response.code,
              response.retryable
            )
          )
        );
      },
      // Carry the close code so the transport can classify the failure via
      // `failureReasonFromCloseCode`. The relay signals a backend brownout by
      // closing with `ServiceUnavailable` (4009) and no `auth_error` frame, so
      // this close listener (not `onMessage`) is what settles that path and
      // must surface the code for it to map to a retryable gateway error.
      onClose: (code?: number, reason?: string): void => {
        handlers.settle(() =>
          reject(
            new WebSocketConnectionError(
              reason || 'Connection closed during relay authentication',
              { closeCode: code }
            )
          )
        );
      },
      onError: (err: Error): void => {
        handlers.settle(() =>
          reject(new MetaError(err.message, { cause: err }))
        );
      },
    };

    signal?.addEventListener('abort', handlers.onAbort, { once: true });
    if (signal?.aborted) {
      handlers.onAbort();
      return;
    }
    transport.addMessageListener(handlers.onMessage);
    if (transport.addCloseListener)
      transport.addCloseListener(handlers.onClose);
    if (transport.addErrorListener)
      transport.addErrorListener(handlers.onError);

    timer = setTimeout(() => {
      handlers.settle(() => reject(new RelayAuthTimeoutError(timeoutMs)));
    }, timeoutMs);

    const _meta: { traceparent?: string; tracestate?: string } =
      OtelTracing.injectContext({}, traceContext);
    try {
      transport.send(
        JSON.stringify({
          method: RelayAuthMethod.AUTHENTICATE,
          ...(credential.apiKey !== undefined
            ? { apiKey: credential.apiKey }
            : {
                token: credential.token,
                // API keys are already scoped; only JWTs select an organization.
                ...(credential.activeOrganizationId
                  ? { activeOrganizationId: credential.activeOrganizationId }
                  : {}),
              }),
          ...(sharedSessionId ? { sharedSessionId } : {}),
          ...(awaitComputerMs ? { awaitComputerMs } : {}),
          ...(_meta.traceparent ? { _meta } : {}),
        })
      );
    } catch (error) {
      logWarn('[Daemon] Failed to send relay authentication request', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      handlers.settle(() => reject(error));
    }
  });
}
