import {
  SecureChannelFailureCode,
  SecureChannelPhase,
  SecureChannelSide,
  SecureChannelOperation,
  SecureChannelHandshakeOutcome,
  SecureChannelTransport,
} from '@factory/crypto/secure-channel';
import {
  emitDroidLog,
  recordDroidMetric,
} from '@factory/droid-sdk-core/observability';
import { RelayAuthenticateResponseSchema } from '@factory/droid-sdk-core/protocol/daemon';
import {
  RelayCloseCode,
  WebSocketCloseCode,
} from '@factory/droid-sdk-core/protocol/shared';
import { TransportFrameType as WebSocketFrameType } from '@factory/droid-sdk-core/transport-protocol';

import {
  Metric,
  getSecureChannelObservability,
  OtelTracing,
  SpanName,
  logInfo,
  logWarn,
} from '../deps';
import {
  RelayAuthRejectedError,
  RelayAuthTimeoutError,
  RelayConnectionError,
  WebSocketConnectionError,
} from '../errors';
import { authenticateRelay } from '../relay-auth';
import {
  DaemonClientTransportKind,
  WebSocketTransportStateKind,
} from './enums';
import { decodeDaemonMessage } from './utils';
import { SecureSessionFailure } from '../secure-session/enums';
import {
  SecureHandshakeRejectedError,
  SecureSessionError,
} from '../secure-session/errors';
import { SecureSession } from '../secure-session/SecureSession';
import {
  failureReasonFromCloseCode,
  failureReasonFromRelayAuthError,
} from '../session/connection-failure';
import { ConnectionFailureReason } from '../session/enums';
import { raceWithAbort } from '../utils';
import { WebSocketConnection } from '../WebSocketConnection';

import type {
  DaemonClientTransport,
  DaemonClientTransportEvents,
  WebSocketDaemonTransportConfig,
} from './types';
import type { DaemonAuthenticationCredential } from '../session/types';
import type { WebSocketFrame } from '../types';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';
import type { ServerIdentityPin } from '@factory/droid-sdk-core/transport-protocol';

interface ConnectionAttempt {
  controller: AbortController;
  promise: Promise<void>;
}

type TransportState =
  | { kind: WebSocketTransportStateKind.Disconnected }
  | {
      kind:
        | WebSocketTransportStateKind.Connecting
        | WebSocketTransportStateKind.Plaintext;
      attempt: ConnectionAttempt;
    }
  | {
      kind:
        | WebSocketTransportStateKind.Negotiating
        | WebSocketTransportStateKind.Encrypted;
      attempt: ConnectionAttempt;
      session: SecureSession;
    };

export class WebSocketDaemonTransport implements DaemonClientTransport {
  private readonly connection: WebSocketConnection;

  private readonly relay: boolean;

  private readonly computerId: string | undefined;

  /** Replaced only by a refreshed pin; never cleared once set. */
  private identity?: ServerIdentityPin;

  private readonly refreshIdentity?: () => Promise<ServerIdentityPin | null>;

  private readonly onIdentityAdopted?: (pin: ServerIdentityPin) => void;

  private readonly getCredential: WebSocketDaemonTransportConfig['getCredential'];

  private readonly getAccessToken: () => Promise<string | null>;

  private readonly getActiveOrganizationId: () => Promise<string | null>;

  private readonly sharedSessionId?: string;

  private deliverMessage(data: string): void {
    let message: JsonRpcMessage;
    try {
      const value: unknown = JSON.parse(data);
      if (
        this.isRelayConnection() &&
        RelayAuthenticateResponseSchema.safeParse(value).success
      ) {
        return;
      }
      message = decodeDaemonMessage(value);
    } catch (error) {
      logWarn('[Daemon] Invalid WebSocket message frame', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return;
    }
    for (const handler of this.handlers.message)
      handler(structuredClone(message));
  }

  private state: TransportState = {
    kind: WebSocketTransportStateKind.Disconnected,
  };

  private readonly rawTextHandlers = new Set<(data: string) => void>();

  private readonly handlers: {
    [K in keyof DaemonClientTransportEvents]: Set<
      DaemonClientTransportEvents[K]
    >;
  } = {
    open: new Set(),
    close: new Set(),
    error: new Set(),
    message: new Set(),
  };

  constructor(config: WebSocketDaemonTransportConfig) {
    this.connection = new WebSocketConnection(config);
    this.relay = config.isRelayConnection ?? false;
    this.computerId = config.computerId;
    const identity = config.trustedIdentity?.pin;
    this.identity = identity ? { ...identity } : undefined;
    this.refreshIdentity = config.trustedIdentity?.refresh;
    this.onIdentityAdopted = config.trustedIdentity?.onAdopted;
    this.getCredential = config.getCredential;
    this.getAccessToken =
      config.getAccessToken ?? (() => Promise.resolve(null));
    this.getActiveOrganizationId =
      config.getActiveOrganizationId ?? (() => Promise.resolve(null));
    this.sharedSessionId = config.sharedSessionId;
    this.connection.on('frame', this.handleFrame);
    this.connection.on('open', () => {
      for (const handler of this.handlers.open) handler();
    });
    this.connection.on('close', (code, reason) => {
      if (
        this.state.kind === WebSocketTransportStateKind.Negotiating &&
        this.state.session.isAwaitingServerHello() &&
        code ===
          (this.relay
            ? RelayCloseCode.Unauthorized
            : WebSocketCloseCode.PROTOCOL_ERROR)
      ) {
        // The daemon refused the pinned ClientHello. Leave the attempt current
        // so connectAttempt can refresh the pin before notifying listeners.
        this.state.session.dispose(
          new SecureHandshakeRejectedError(
            new WebSocketConnectionError('Connection closed', {
              closeCode: code,
              closeReason: reason,
            })
          )
        );
        return;
      }
      if (
        this.identity &&
        code === WebSocketCloseCode.PROTOCOL_ERROR &&
        'session' in this.state
      ) {
        this.failSecureSession(
          new SecureSessionError(
            SecureSessionFailure.ProtocolViolation,
            'Peer rejected the secure-channel protocol',
            undefined,
            SecureChannelFailureCode.PeerRejected
          )
        );
        return;
      }
      if (
        this.identity &&
        this.state.kind === WebSocketTransportStateKind.Disconnected
      )
        return;
      this.cancelAttempt(
        new WebSocketConnectionError('Connection closed', {
          closeCode: code,
          closeReason: reason,
        })
      );
      for (const handler of this.handlers.close) handler(code, reason);
    });
    this.connection.on('error', (error) => {
      if ('session' in this.state) {
        this.failSecureSession(
          new SecureSessionError(
            SecureSessionFailure.Transport,
            'Secure-channel socket failed',
            error
          )
        );
        return;
      }
      for (const handler of this.handlers.error) handler(error);
    });
  }

  connect(url: string): Promise<void> {
    if (
      this.state.kind === WebSocketTransportStateKind.Connecting ||
      this.state.kind === WebSocketTransportStateKind.Negotiating
    ) {
      return this.state.attempt.promise;
    }
    if (this.state.kind !== WebSocketTransportStateKind.Disconnected) {
      return Promise.reject(
        new WebSocketConnectionError('WebSocket transport is already connected')
      );
    }
    const attempt: ConnectionAttempt = {
      controller: new AbortController(),
      promise: Promise.resolve().then(() =>
        this.connectWithIdentityRefresh(url, attempt)
      ),
    };
    this.state = { kind: WebSocketTransportStateKind.Connecting, attempt };
    return attempt.promise;
  }

  /**
   * A rejected pinned handshake may mean the daemon rotated its key. Re-read
   * the trusted pin once; only a changed key ID earns one fresh handshake.
   * Every other outcome is terminal, and a pinned transport never downgrades.
   */
  private async connectWithIdentityRefresh(
    url: string,
    attempt: ConnectionAttempt
  ): Promise<void> {
    if (!(await this.isHandshakeRejected(url, attempt))) return;
    const rotated = await this.refreshRejectedIdentity(attempt);
    if (!rotated) {
      const rejected = new SecureSessionError(
        SecureSessionFailure.IdentityRejected,
        'Daemon rejected the pinned secure-channel identity'
      );
      this.failAttempt(attempt, rejected);
      throw this.mapSecureFailure(rejected);
    }
    await this.connectAttempt(url, attempt, {
      handshakeRejectionIsFinal: true,
    });
  }

  private async isHandshakeRejected(
    url: string,
    attempt: ConnectionAttempt
  ): Promise<boolean> {
    try {
      await this.connectAttempt(url, attempt, {
        handshakeRejectionIsFinal: false,
      });
      return false;
    } catch (error) {
      if (error instanceof SecureHandshakeRejectedError) return true;
      throw error;
    }
  }

  private async refreshRejectedIdentity(
    attempt: ConnectionAttempt
  ): Promise<boolean> {
    const pinned = this.identity;
    if (!this.refreshIdentity || !pinned) return false;
    let refreshed: ServerIdentityPin | null;
    try {
      refreshed = await raceWithAbort(
        this.refreshIdentity(),
        attempt.controller.signal
      );
    } catch (error) {
      attempt.controller.signal.throwIfAborted();
      logWarn('[Daemon] Computer identity refresh failed', {
        cause: error,
      });
      return false;
    }
    attempt.controller.signal.throwIfAborted();
    if (!refreshed || refreshed.keyId === pinned.keyId) return false;
    logInfo('[Daemon] Computer identity changed', {
      computerId: this.computerId,
      previousKeyId: pinned.keyId,
      keyId: refreshed.keyId,
    });
    this.identity = { publicKey: refreshed.publicKey, keyId: refreshed.keyId };
    this.state = { kind: WebSocketTransportStateKind.Connecting, attempt };
    this.onIdentityAdopted?.({ ...this.identity });
    return true;
  }

  private async connectAttempt(
    url: string,
    attempt: ConnectionAttempt,
    { handshakeRejectionIsFinal }: { handshakeRejectionIsFinal: boolean }
  ): Promise<void> {
    const { controller } = attempt;
    try {
      controller.signal.throwIfAborted();
      await this.connection.connect(url, controller.signal);
      const clientId = this.relay
        ? await this.establishRelaySession(controller.signal)
        : undefined;
      controller.signal.throwIfAborted();
      if (this.identity) {
        if (this.relay && (!this.computerId || !clientId)) {
          throw new SecureSessionError(
            SecureSessionFailure.ProtocolViolation,
            'Relay authentication omitted a required channel identifier'
          );
        }
        const identity = this.identity;
        let publicKey: Uint8Array;
        try {
          publicKey = Uint8Array.from(atob(identity.publicKey), (character) =>
            character.charCodeAt(0)
          );
        } catch (cause) {
          throw new SecureSessionError(
            SecureSessionFailure.IdentityRejected,
            'Invalid pinned daemon public key encoding',
            cause
          );
        }
        const session = new SecureSession({
          identity: {
            keyId: identity.keyId,
            publicKey,
          },
          context:
            this.relay && this.computerId && clientId
              ? {
                  transport: 'relay',
                  purpose: 'rpc',
                  computerId: this.computerId,
                  clientId,
                }
              : { transport: 'direct', purpose: 'rpc' },
          sendBinary: (bytes) =>
            this.connection.send({
              type: WebSocketFrameType.Binary,
              data: bytes,
            }),
          signal: controller.signal,
          connectionId: this.connection.getConnectionId() ?? undefined,
        });
        this.state = {
          kind: WebSocketTransportStateKind.Negotiating,
          attempt,
          session,
        };
        await session.negotiate();
        controller.signal.throwIfAborted();
        this.state = {
          kind: WebSocketTransportStateKind.Encrypted,
          attempt,
          session,
        };
      } else {
        this.state = { kind: WebSocketTransportStateKind.Plaintext, attempt };
      }
    } catch (error) {
      if (
        error instanceof SecureHandshakeRejectedError &&
        !handshakeRejectionIsFinal &&
        'attempt' in this.state &&
        this.state.attempt === attempt
      ) {
        // The peer already closed; keep the attempt so the refresh owns it.
        this.connection.disconnect();
        throw error;
      }
      this.failAttempt(attempt, error);
      if (
        error instanceof SecureSessionError &&
        error.failure !== SecureSessionFailure.Cancelled
      ) {
        throw this.mapSecureFailure(error);
      }
      throw error;
    }
  }

  private failAttempt(attempt: ConnectionAttempt, error: unknown): void {
    if (!('attempt' in this.state) || this.state.attempt !== attempt) return;
    if (
      error instanceof SecureSessionError &&
      error.failure !== SecureSessionFailure.Cancelled
    ) {
      this.failSecureSession(error);
    } else {
      this.disconnect();
    }
  }

  disconnect(): void {
    this.cancelAttempt();
    this.connection.disconnect();
  }

  isConnected(): boolean {
    return (
      this.connection.isConnected() &&
      ((!this.relay && !this.identity) ||
        this.state.kind === WebSocketTransportStateKind.Plaintext ||
        this.state.kind === WebSocketTransportStateKind.Encrypted)
    );
  }

  getConnectionId(): string | null {
    return this.connection.getConnectionId();
  }

  send(data: JsonRpcMessage): void {
    if (!this.identity) {
      this.connection.send({
        type: WebSocketFrameType.Text,
        data: JSON.stringify(data),
      });
      return;
    }
    if (this.state.kind !== WebSocketTransportStateKind.Encrypted) {
      throw new WebSocketConnectionError('Secure channel is not established');
    }
    try {
      this.state.session.send(new TextEncoder().encode(JSON.stringify(data)));
    } catch (error) {
      if (!(error instanceof SecureSessionError)) throw error;
      this.failSecureSession(error);
      throw this.mapSecureFailure(error);
    }
  }

  /**
   * Sends opaque WebSocket bytes without negotiating encryption or relay auth.
   * Throws synchronously if disconnected or if the socket send fails.
   */
  sendBinary(data: Uint8Array): void {
    this.connection.send({ type: WebSocketFrameType.Binary, data });
  }

  onFrame(handler: (frame: WebSocketFrame) => void): void {
    this.connection.on('frame', handler);
  }

  offFrame(handler: (frame: WebSocketFrame) => void): void {
    this.connection.off('frame', handler);
  }

  isRelayConnection(): boolean {
    return this.relay;
  }

  isSecureChannel(): boolean {
    return this.identity !== undefined;
  }

  getTransportKind(): DaemonClientTransportKind.WebSocket {
    return DaemonClientTransportKind.WebSocket;
  }

  on<T extends keyof DaemonClientTransportEvents>(
    event: T,
    handler: DaemonClientTransportEvents[T]
  ): void {
    this.handlers[event].add(handler);
  }

  off<T extends keyof DaemonClientTransportEvents>(
    event: T,
    handler: DaemonClientTransportEvents[T]
  ): void {
    this.handlers[event].delete(handler);
  }

  private async establishRelaySession(
    signal: AbortSignal
  ): Promise<string | undefined> {
    return await OtelTracing.trace(SpanName.WEB_RELAY_AUTH, async () => {
      try {
        signal.throwIfAborted();
        let credential: DaemonAuthenticationCredential | null =
          await raceWithAbort(
            OtelTracing.trace(SpanName.WEB_RELAY_AUTH_TOKEN_FETCH, async () => {
              if (this.getCredential) return await this.getCredential();
              const token = await this.getAccessToken();
              return token ? { token } : null;
            }),
            signal
          );
        if (!credential || !(credential.apiKey ?? credential.token))
          throw new RelayConnectionError(
            ConnectionFailureReason.RelayUnreachable
          );
        signal.throwIfAborted();
        if (!this.getCredential && credential.apiKey === undefined) {
          const activeOrganizationId = await raceWithAbort(
            this.getActiveOrganizationId(),
            signal
          );
          if (activeOrganizationId) {
            credential = { ...credential, activeOrganizationId };
          }
        }
        signal.throwIfAborted();
        const { clientId } = await OtelTracing.trace(
          SpanName.WEB_RELAY_AUTH_HANDSHAKE,
          async (_span, spanContext) =>
            authenticateRelay({
              transport: {
                send: (data) =>
                  this.connection.send({ type: WebSocketFrameType.Text, data }),
                addMessageListener: (listener) =>
                  this.rawTextHandlers.add(listener),
                removeMessageListener: (listener) =>
                  this.rawTextHandlers.delete(listener),
                addCloseListener: (listener) =>
                  this.connection.on('close', listener),
                removeCloseListener: (listener) =>
                  this.connection.off('close', listener),
                addErrorListener: (listener) =>
                  this.connection.on('error', listener),
                removeErrorListener: (listener) =>
                  this.connection.off('error', listener),
              },
              credential,
              traceContext: spanContext,
              sharedSessionId: this.sharedSessionId,
              signal,
            })
        );
        return clientId;
      } catch (error) {
        if (
          error instanceof RelayConnectionError ||
          (error instanceof SecureSessionError &&
            error.failure === SecureSessionFailure.Cancelled)
        )
          throw error;
        throw new RelayConnectionError(
          WebSocketDaemonTransport.classifyRelayError(error),
          error instanceof Error ? error : undefined
        );
      }
    });
  }

  private cancelAttempt(cause?: Error): void {
    const previous = this.state;
    this.state = { kind: WebSocketTransportStateKind.Disconnected };
    if (previous.kind === WebSocketTransportStateKind.Disconnected) return;
    if ('session' in previous)
      previous.session.dispose(
        cause instanceof SecureSessionError
          ? cause
          : cause
            ? new SecureSessionError(
                SecureSessionFailure.Transport,
                'Secure-channel connection closed',
                cause,
                cause instanceof WebSocketConnectionError &&
                  cause.closeCode === RelayCloseCode.TamperDetected
                  ? SecureChannelFailureCode.PeerRejected
                  : undefined
              )
            : undefined
      );
    previous.attempt.controller.abort(
      cause ??
        new SecureSessionError(
          SecureSessionFailure.Cancelled,
          'Connection attempt was cancelled'
        )
    );
  }

  private readonly handleFrame = (frame: WebSocketFrame): void => {
    if (frame.type === WebSocketFrameType.Text) {
      for (const handler of this.rawTextHandlers) handler(frame.data);
    }
    if (!this.identity) {
      if (frame.type === WebSocketFrameType.Text) {
        this.deliverMessage(frame.data);
      }
      return;
    }
    if (!('session' in this.state)) return;
    const payload = this.state.session.consumeFrame(frame);
    if (payload instanceof SecureSessionError) {
      this.failSecureSession(payload);
      return;
    }
    if (payload?.final) {
      this.failSecureSession(
        new SecureSessionError(
          SecureSessionFailure.ProtocolViolation,
          'Secure channel was unexpectedly finalized',
          undefined,
          SecureChannelFailureCode.UnexpectedFinalization
        )
      );
      return;
    }
    // Application exceptions are not cryptographic failures. Deliver outside the
    // protocol catch, synchronously, without waiting for application handlers.
    if (payload) {
      const message = new TextDecoder().decode(payload.message);
      this.deliverMessage(message);
    }
  };

  private failSecureSession(error: SecureSessionError): void {
    if (this.state.kind === WebSocketTransportStateKind.Disconnected) return;
    if (!('session' in this.state)) this.reportSecureSetupFailure(error);
    const mapped = this.mapSecureFailure(error);
    this.cancelAttempt(error);
    this.connection.disconnect();
    try {
      for (const handler of this.handlers.error) handler(mapped);
    } finally {
      // WebSocketConnection deliberately suppresses intentional socket closes.
      // Notify logical clients once so pending RPCs and app auth are invalidated.
      // Keep the existing logical tamper code on both routes; it is not a wire close.
      const code =
        error.failure === SecureSessionFailure.Transport ||
        error.failure === SecureSessionFailure.Timeout
          ? 1006
          : RelayCloseCode.TamperDetected;
      for (const handler of this.handlers.close) handler(code, mapped.message);
    }
  }

  private mapSecureFailure(error: SecureSessionError): RelayConnectionError {
    let reason: ConnectionFailureReason;
    switch (error.failure) {
      case SecureSessionFailure.IdentityRejected:
        reason = ConnectionFailureReason.SecureIdentityRejected;
        break;
      case SecureSessionFailure.ProtocolViolation:
        reason = ConnectionFailureReason.SecureProtocolViolation;
        break;
      case SecureSessionFailure.Timeout:
        reason = this.relay
          ? ConnectionFailureReason.RelayTimeout
          : ConnectionFailureReason.DaemonTimeout;
        break;
      case SecureSessionFailure.Transport:
      case SecureSessionFailure.Cancelled:
        reason =
          failureReasonFromCloseCode(
            error.cause instanceof WebSocketConnectionError
              ? error.cause.closeCode
              : undefined
          ) ?? ConnectionFailureReason.ConnectionLost;
        break;
      default: {
        const exhaustive: never = error.failure;
        return exhaustive;
      }
    }
    return new RelayConnectionError(reason, error);
  }

  /** Only setup failures before creating a session belong to the transport. */
  private reportSecureSetupFailure(error: SecureSessionError): void {
    const observability = getSecureChannelObservability();
    const labels = {
      source: SecureChannelSide.Client,
      machineConnectionType: this.relay
        ? SecureChannelTransport.Relay
        : SecureChannelTransport.Direct,
    };
    recordDroidMetric(observability, {
      name: Metric.DAEMON_SECURE_CHANNEL_HANDSHAKE_OUTCOME_COUNT,
      kind: 'counter',
      value: 1,
      unit: '1',
      attributes: { ...labels, outcome: SecureChannelHandshakeOutcome.Failure },
    });
    const failure = {
      ...labels,
      failureReason: error.code,
      phase: SecureChannelPhase.Handshake,
    };
    recordDroidMetric(observability, {
      name: Metric.DAEMON_SECURE_CHANNEL_FAILURE_COUNT,
      kind: 'counter',
      value: 1,
      unit: '1',
      attributes: failure,
    });
    emitDroidLog(observability, {
      level: 'warn',
      name: Metric.DAEMON_SECURE_CHANNEL_FAILURE_COUNT,
      message: '[WebSocketDaemonTransport] Secure frame failed',
      attributes: {
        ...failure,
        reason: error.failure,
        errorName: error.name,
        operation: SecureChannelOperation.Negotiate,
        state: this.state.kind,
        connectionId: this.connection.getConnectionId() ?? undefined,
      },
    });
  }

  private static classifyRelayError(error: unknown): ConnectionFailureReason {
    if (error instanceof RelayAuthRejectedError) {
      return failureReasonFromRelayAuthError(
        error.authErrorCode,
        error.retryable
      );
    }
    if (error instanceof RelayAuthTimeoutError)
      return ConnectionFailureReason.RelayTimeout;
    const wsError =
      error instanceof WebSocketConnectionError
        ? error
        : error instanceof Error &&
            error.cause instanceof WebSocketConnectionError
          ? error.cause
          : undefined;
    return (
      failureReasonFromCloseCode(wsError?.closeCode) ??
      ConnectionFailureReason.RelayAuthRejected
    );
  }
}
