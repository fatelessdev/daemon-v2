import { v4 as uuidv4 } from 'uuid';

import {
  buildNativeErrorDetails,
  isLocalResourceErrorClass,
  SECURE_CHANNEL_VERSION,
  SecureChannelError,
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
import {
  DaemonAuthenticateRequestSchema,
  DaemonConnectionMethod,
  DEFLATE_RAW_ENCODING,
  RelayAuthenticateResponseSchema,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  RelayCloseCode,
  WebSocketCloseCode,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  TransportFrameType as WebSocketFrameType,
  decodeDaemonPayload,
} from '@factory/droid-sdk-core/transport-protocol';

import {
  COMPUTER_WAKE_RELAY_HOLD_MS,
  RELAY_AUTH_TIMEOUT_MS,
  RELAY_PREDIAL_HOLD_MARGIN_MS,
} from '../constants';
import {
  getSecureChannelObservability,
  OtelTracing,
  logInfo,
  logWarn,
} from '../deps';
import { Metric, SpanAttribute, SpanName } from '../enums';
import {
  RelayAuthRejectedError,
  RelayAuthTimeoutError,
  RelayConnectionError,
  WebSocketConnectionError,
} from '../errors';
import { authenticateRelay } from '../relay-auth';
import {
  SecureChannelRetryOutcome,
  SecureSessionFailure,
} from '../secure-session/enums';
import {
  SecureHandshakeRejectedError,
  SecureSessionError,
} from '../secure-session/errors';
import {
  isInflateLimitError,
  SecureChannelRetryTracker,
} from '../secure-session/failure-policy';
import { SecureSession } from '../secure-session/SecureSession';
import {
  failureReasonFromCloseCode,
  failureReasonFromRelayAuthError,
} from '../session/connection-failure';
import { ConnectionFailureReason } from '../session/enums';
import { raceWithAbort, waitForPeerClose } from '../utils';
import { WebSocketConnection } from '../WebSocketConnection';
import {
  DaemonClientTransportKind,
  RelayTransportSelection,
  WebSocketTransportStateKind,
} from './enums';
import {
  decodeDaemonMessage,
  dispatchOwnedMessage,
  textInboundFrame,
} from './utils';

import type { SecureFailureDecision } from '../secure-session/types';
import type { DaemonAuthenticationCredential } from '../session/types';
import type { WebSocketFrame } from '../types';
import type {
  DaemonClientInboundFrame,
  DaemonClientTransport,
  DaemonClientTransportEvents,
  PlaintextTransportReason,
  WebSocketDaemonTransportConfig,
} from './types';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';
import type { ServerIdentityPin } from '@factory/droid-sdk-core/transport-protocol';

interface ConnectionAttempt {
  id: string;
  controller: AbortController;
  promise: Promise<void>;
  transportSelectionRecorded?: boolean;
  /** Guards against double-reporting terminal blocked retry outcomes for one attempt. */
  retryOutcomeReported?: boolean;
  /** Relay handshake hold requested by a preconnect dial. */
  awaitComputerMs?: number;
  /**
   * Set from preconnect() until connect() adopts the attempt. Until then it
   * emits no events (`opened` records a socket open to announce on adoption)
   * and isConnected() stays false. `dropped` marks one whose end was logged.
   */
  unadopted?: {
    url: string;
    startedAt: number;
    opened: boolean;
    dropped?: boolean;
  };
  /** Ends an adopted attempt the relay has not admitted in time. */
  admissionTimer?: ReturnType<typeof setTimeout>;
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

  private plaintextTransportReason?: PlaintextTransportReason;

  private readonly getCredential: WebSocketDaemonTransportConfig['getCredential'];

  private readonly getAccessToken: () => Promise<string | null>;

  private readonly getActiveOrganizationId: () => Promise<string | null>;

  private readonly sharedSessionId?: string;

  private readonly secureRetryTracker: SecureChannelRetryTracker;

  private offeredCompression = false;

  private deliverMessage(data: string, frame: DaemonClientInboundFrame): void {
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
    dispatchOwnedMessage({ handlers: this.handlers.message, message, frame });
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
    this.plaintextTransportReason = config.plaintextTransportReason;
    this.getCredential = config.getCredential;
    this.getAccessToken =
      config.getAccessToken ?? (() => Promise.resolve(null));
    this.getActiveOrganizationId =
      config.getActiveOrganizationId ?? (() => Promise.resolve(null));
    this.sharedSessionId = config.sharedSessionId;
    this.secureRetryTracker =
      config.secureRetryTracker instanceof SecureChannelRetryTracker
        ? config.secureRetryTracker
        : new SecureChannelRetryTracker();
    this.connection.on('frame', this.handleFrame);
    this.connection.on('open', () => {
      if ('attempt' in this.state && this.state.attempt.unadopted) {
        this.state.attempt.unadopted.opened = true;
        return;
      }
      for (const handler of this.handlers.open) handler();
    });
    this.connection.on('close', (code, reason) => {
      const unadopted = this.isUnadopted();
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
      this.finalizeClose(code, reason, {
        disconnectSocket: false,
        emitClose: !unadopted,
      });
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
      // Dropped at once, so a connect() that follows dials afresh.
      if (this.isUnadopted()) {
        this.noteDroppedPreconnect({ reason: 'socket_error' });
        this.disconnect();
        return;
      }
      for (const handler of this.handlers.error) handler(error);
    });
  }

  connect(url: string): Promise<void> {
    const adopted = this.adoptPreconnect(url);
    if (adopted) return adopted;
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
      id: uuidv4(),
      controller: new AbortController(),
      promise: Promise.resolve().then(() =>
        this.connectWithIdentityRefresh(url, attempt)
      ),
    };
    this.state = { kind: WebSocketTransportStateKind.Connecting, attempt };
    return attempt.promise;
  }

  /**
   * Dials the relay ahead of connect() and asks it to hold the handshake, for
   * up to {@link COMPUTER_WAKE_RELAY_HOLD_MS}, until the computer's daemon
   * connects, so the relay authorizes the client while the computer wakes.
   * Only an idle relay transport preconnects, and not for a shared session,
   * whose member grant may not exist until the wake finishes.
   */
  preconnect(url: string): void {
    if (
      !this.relay ||
      this.sharedSessionId ||
      this.state.kind !== WebSocketTransportStateKind.Disconnected
    ) {
      return;
    }
    const attempt: ConnectionAttempt = {
      id: uuidv4(),
      controller: new AbortController(),
      promise: Promise.resolve().then(() =>
        this.connectWithIdentityRefresh(url, attempt)
      ),
      awaitComputerMs: COMPUTER_WAKE_RELAY_HOLD_MS,
      unadopted: { url, startedAt: Date.now(), opened: false },
    };
    // Nothing awaits the attempt until connect() adopts it; whatever ends it
    // first logs why.
    attempt.promise.catch(() => {});
    this.state = { kind: WebSocketTransportStateKind.Connecting, attempt };
  }

  cancelPreconnect(): void {
    if (this.isUnadopted()) this.disconnect();
  }

  setPlaintextTransportReason(
    reason: PlaintextTransportReason | undefined
  ): void {
    if (this.identity !== undefined) return;
    this.plaintextTransportReason = reason;
  }

  /**
   * Hands a preconnect attempt for `url` to connect(), announcing a socket
   * open it kept back. Drops one for another URL, and one the relay has not
   * admitted with too little of its hold left to beat a fresh dial. An
   * adopted attempt the relay has not admitted gets the rest of its hold, and
   * at least the timeout of a fresh dial, before it fails as a relay timeout.
   */
  private adoptPreconnect(url: string): Promise<void> | undefined {
    if (!('attempt' in this.state)) return undefined;
    const { attempt } = this.state;
    const { unadopted } = attempt;
    if (!unadopted) return undefined;
    if (unadopted.url !== url) {
      this.noteDroppedPreconnect({ reason: 'url_changed' });
      this.disconnect();
      return undefined;
    }
    const now = Date.now();
    if (this.state.kind === WebSocketTransportStateKind.Connecting) {
      const holdEndsAt = unadopted.startedAt + (attempt.awaitComputerMs ?? 0);
      if (holdEndsAt - now < RELAY_PREDIAL_HOLD_MARGIN_MS) {
        this.noteDroppedPreconnect({ reason: 'hold_nearly_over' });
        this.disconnect();
        return undefined;
      }
      const timeoutMs =
        Math.max(
          holdEndsAt + RELAY_PREDIAL_HOLD_MARGIN_MS,
          now + RELAY_AUTH_TIMEOUT_MS
        ) - now;
      attempt.admissionTimer = setTimeout(
        () => this.expireAdmission(attempt, timeoutMs),
        timeoutMs
      );
    }
    attempt.unadopted = undefined;
    logInfo('[Daemon] Relay pre-dial adopted', {
      computerId: this.computerId,
      state: this.state.kind,
      durationMs: now - unadopted.startedAt,
    });
    if (this.state.kind === WebSocketTransportStateKind.Encrypted) {
      this.recordSecureConnected(attempt.id);
    }
    if (unadopted.opened) {
      for (const handler of this.handlers.open) handler();
    }
    return attempt.promise;
  }

  private expireAdmission(attempt: ConnectionAttempt, timeoutMs: number): void {
    if (
      this.state.kind !== WebSocketTransportStateKind.Connecting ||
      this.state.attempt !== attempt
    ) {
      return;
    }
    // Aborts whichever step is running with the reason a fresh dial's relay
    // auth timeout reports.
    this.cancelAttempt(
      new RelayConnectionError(
        ConnectionFailureReason.RelayTimeout,
        new RelayAuthTimeoutError(timeoutMs)
      )
    );
    this.connection.disconnect();
  }

  private isUnadopted(): boolean {
    return (
      'attempt' in this.state && this.state.attempt.unadopted !== undefined
    );
  }

  /**
   * Logs, once, why the current attempt ended before connect() adopted it.
   * Callers end the attempt right after.
   */
  private noteDroppedPreconnect(details: {
    reason: string;
    code?: number;
  }): void {
    if (!('attempt' in this.state)) return;
    const { unadopted } = this.state.attempt;
    if (!unadopted || unadopted.dropped) return;
    unadopted.dropped = true;
    logInfo('[Daemon] Relay pre-dial dropped', {
      computerId: this.computerId,
      ...details,
      durationMs: Date.now() - unadopted.startedAt,
    });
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
      if (attempt.unadopted !== undefined) {
        throw rejected;
      }
      throw this.mapSecureFailure(rejected, attempt);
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
      this.offeredCompression = false;
      await this.connection.connect(url, controller.signal);
      const clientId = this.relay
        ? await this.establishRelaySession(
            controller.signal,
            attempt.awaitComputerMs
          )
        : undefined;
      clearTimeout(attempt.admissionTimer);
      controller.signal.throwIfAborted();
      if (this.identity) {
        if (this.relay && (!this.computerId || !clientId)) {
          this.recordTransportSelection(
            attempt,
            RelayTransportSelection.FailedClosed
          );
          throw new SecureSessionError(
            SecureSessionFailure.ProtocolViolation,
            'Relay authentication omitted a required channel identifier',
            undefined,
            SecureChannelFailureCode.PeerRejected,
            SecureChannelPhase.Handshake
          );
        }
        const identity = this.identity;
        let publicKey: Uint8Array;
        try {
          publicKey = Uint8Array.from(atob(identity.publicKey), (character) =>
            character.charCodeAt(0)
          );
        } catch (cause) {
          this.recordTransportSelection(
            attempt,
            RelayTransportSelection.FailedClosed
          );
          throw new SecureSessionError(
            SecureSessionFailure.IdentityRejected,
            'Invalid pinned daemon public key encoding',
            cause
          );
        }
        this.recordTransportSelection(
          attempt,
          RelayTransportSelection.EncryptedV2
        );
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
          attemptId: attempt.id,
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
        if (attempt.unadopted === undefined) {
          this.recordSecureConnected(attempt.id);
        }
      } else {
        this.recordTransportSelection(
          attempt,
          this.plaintextTransportReason ??
            RelayTransportSelection.PlaintextNoIdentity
        );
        this.state = { kind: WebSocketTransportStateKind.Plaintext, attempt };
      }
    } catch (caught) {
      const error = await this.withPeerClose(attempt, caught);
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
        attempt.unadopted === undefined &&
        error instanceof SecureSessionError &&
        error.failure !== SecureSessionFailure.Cancelled
      ) {
        throw this.mapSecureFailure(error, attempt);
      }
      throw error;
    }
  }

  /**
   * A relay that refuses the route (ComputerOffline, for one) acks relay auth
   * and then closes. The close frame takes the socket out of OPEN before the
   * close event carrying the code is dispatched, so the secure hello can fail
   * to send first. Tearing the socket down then would swallow that event (an
   * intentional close emits none), so the peer's close gets a bounded wait;
   * the close handler ends the attempt with the close as its abort reason.
   */
  private async withPeerClose(
    attempt: ConnectionAttempt,
    error: unknown
  ): Promise<unknown> {
    const { signal } = attempt.controller;
    if (
      !(error instanceof SecureSessionError) ||
      error.failure !== SecureSessionFailure.Transport ||
      !(error.cause instanceof WebSocketConnectionError) ||
      error.cause.closeCode !== undefined
    ) {
      return error;
    }
    // The close may also have ended the attempt before this failure surfaced.
    if (
      !signal.aborted &&
      !this.connection.isConnected() &&
      'attempt' in this.state &&
      this.state.attempt === attempt
    ) {
      await waitForPeerClose((settle) => {
        signal.addEventListener('abort', settle);
        return () => signal.removeEventListener('abort', settle);
      });
    }
    if (!signal.aborted) return error;
    const reason: unknown = signal.reason;
    if (reason instanceof SecureSessionError) return reason;
    if (
      reason instanceof WebSocketConnectionError &&
      reason.closeCode !== undefined
    ) {
      return new SecureSessionError(
        SecureSessionFailure.Transport,
        error.message,
        reason
      );
    }
    return error;
  }

  private failAttempt(attempt: ConnectionAttempt, error: unknown): void {
    if (!('attempt' in this.state) || this.state.attempt !== attempt) return;
    this.noteDroppedPreconnect(WebSocketDaemonTransport.describeFailure(error));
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
    this.noteDroppedPreconnect({ reason: 'cancelled' });
    this.cancelAttempt();
    this.connection.disconnect();
  }

  private finalizeClose(
    code: number,
    reason: string,
    {
      disconnectSocket,
      emitClose,
    }: { disconnectSocket: boolean; emitClose: boolean }
  ): void {
    this.noteDroppedPreconnect({ reason: 'closed', code });
    if (
      this.identity &&
      !this.isUnadopted() &&
      code === RelayCloseCode.TamperDetected &&
      'session' in this.state &&
      !this.state.attempt.retryOutcomeReported
    ) {
      this.state.attempt.retryOutcomeReported = true;
      this.secureRetryTracker.recordPeerRejected();
      this.reportSecureRetryOutcome(SecureChannelRetryOutcome.Blocked, {
        failureReason: SecureChannelFailureCode.PeerRejected,
        phase:
          this.state.kind === WebSocketTransportStateKind.Encrypted
            ? SecureChannelPhase.Record
            : SecureChannelPhase.Handshake,
        attemptId: this.state.attempt.id,
      });
    }
    this.cancelAttempt(
      new WebSocketConnectionError('Connection closed', {
        closeCode: code,
        closeReason: reason,
      })
    );
    if (disconnectSocket) {
      this.connection.disconnect();
    }
    if (!emitClose) return;
    for (const handler of [...this.handlers.close]) {
      if (this.handlers.close.has(handler)) handler(code, reason);
    }
  }

  /**
   * Tears down the active socket locally and emits `close` synchronously once
   * for an adopted established socket. Detaches the physical socket and its
   * callbacks before notifying listeners so a half-open socket settles without
   * waiting on a polite close handshake.
   */
  abort(code: number = WebSocketCloseCode.ABNORMAL_CLOSURE, reason = ''): void {
    if (this.state.kind === WebSocketTransportStateKind.Disconnected) return;
    const shouldEmitClose =
      !this.isUnadopted() && this.connection.isEstablished();
    this.finalizeClose(code, reason, {
      disconnectSocket: true,
      emitClose: shouldEmitClose,
    });
  }

  isConnected(): boolean {
    return (
      this.connection.isConnected() &&
      !this.isUnadopted() &&
      ((!this.relay && !this.identity) ||
        this.state.kind === WebSocketTransportStateKind.Plaintext ||
        this.state.kind === WebSocketTransportStateKind.Encrypted)
    );
  }

  getConnectionId(): string | null {
    return this.connection.getConnectionId();
  }

  send(data: JsonRpcMessage): void {
    if (this.isUnadopted()) {
      throw new WebSocketConnectionError(
        'WebSocket transport is not connected'
      );
    }
    if (
      data.type === 'request' &&
      data.method === DaemonConnectionMethod.AUTHENTICATE
    ) {
      const offer = DaemonAuthenticateRequestSchema.safeParse(data);
      if (
        offer.success &&
        offer.data.params.acceptEncodings?.includes(DEFLATE_RAW_ENCODING)
      ) {
        this.offeredCompression = true;
      }
    }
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
    const { attempt } = this.state;
    try {
      const method =
        data.type === 'request' || data.type === 'notification'
          ? data.method
          : undefined;
      this.state.session.send(
        new TextEncoder().encode(JSON.stringify(data)),
        false,
        method
      );
    } catch (error) {
      if (!(error instanceof SecureSessionError)) throw error;
      this.failSecureSession(error);
      throw this.mapSecureFailure(error, attempt);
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
    signal: AbortSignal,
    awaitComputerMs: number | undefined
  ): Promise<string | undefined> {
    // Marks a dial the relay may hold while the computer wakes, whose spans
    // include that hold.
    const spanOptions = awaitComputerMs
      ? {
          attributes: {
            [SpanAttribute.FACTORY_RELAY_AUTH_AWAIT_COMPUTER_MS]:
              awaitComputerMs,
          },
        }
      : undefined;
    return await OtelTracing.trace(
      SpanName.WEB_RELAY_AUTH,
      async () => {
        try {
          signal.throwIfAborted();
          let credential: DaemonAuthenticationCredential | null =
            await raceWithAbort(
              OtelTracing.trace(
                SpanName.WEB_RELAY_AUTH_TOKEN_FETCH,
                async () => {
                  if (this.getCredential) return await this.getCredential();
                  const token = await this.getAccessToken();
                  return token ? { token } : null;
                }
              ),
              signal
            );
          if (!credential || !(credential.apiKey ?? credential.token))
            throw new RelayConnectionError(
              ConnectionFailureReason.RelayCredentialUnavailable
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
                    this.connection.send({
                      type: WebSocketFrameType.Text,
                      data,
                    }),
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
                awaitComputerMs,
                signal,
              }),
            spanOptions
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
      },
      spanOptions
    );
  }

  private cancelAttempt(cause?: Error): void {
    this.offeredCompression = false;
    const previous = this.state;
    this.state = { kind: WebSocketTransportStateKind.Disconnected };
    if (previous.kind === WebSocketTransportStateKind.Disconnected) return;
    if (
      previous.kind === WebSocketTransportStateKind.Encrypted &&
      previous.attempt.unadopted === undefined
    ) {
      this.secureRetryTracker.recordDisconnected();
    }
    clearTimeout(previous.attempt.admissionTimer);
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
        this.deliverMessage(frame.data, textInboundFrame(frame.data));
      } else {
        this.deliverPayload(frame.data);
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
          SecureChannelFailureCode.UnexpectedFinalization,
          SecureChannelPhase.Record
        )
      );
      return;
    }
    // Application exceptions are not cryptographic failures. Deliver outside the
    // protocol catch, synchronously, without waiting for application handlers.
    if (payload) {
      this.deliverPayload(payload.message, this.state.attempt.id);
    }
  };

  private deliverPayload(payload: Uint8Array, attemptId?: string): void {
    let decoded: Uint8Array | undefined;
    let text: string;
    try {
      decoded = decodeDaemonPayload(payload, this.offeredCompression);
      text = new TextDecoder().decode(decoded);
    } catch (cause) {
      logWarn('[Daemon] Invalid daemon payload encoding', { cause });
      if (this.identity) {
        const nativeError = buildNativeErrorDetails({
          error: cause,
          recordSizeBytes: decoded?.byteLength ?? payload.byteLength,
        });
        const code =
          isLocalResourceErrorClass(nativeError.errorClass) ||
          isInflateLimitError(cause)
            ? SecureChannelFailureCode.LocalResourceFailure
            : SecureChannelFailureCode.InvalidRecordEncoding;
        this.failSecureSession(
          new SecureSessionError(
            SecureSessionFailure.ProtocolViolation,
            'Invalid daemon payload encoding',
            new SecureChannelError('Invalid daemon payload encoding', code, {
              cause,
              nativeError,
            }),
            code,
            SecureChannelPhase.Record
          )
        );
      } else {
        const error = new WebSocketConnectionError(
          cause instanceof Error
            ? cause.message
            : 'Invalid daemon payload encoding'
        );
        const unadopted = this.isUnadopted();
        this.noteDroppedPreconnect({ reason: 'invalid_payload' });
        this.disconnect();
        if (unadopted) return;
        try {
          for (const handler of this.handlers.error) handler(error);
        } finally {
          for (const handler of this.handlers.close)
            handler(WebSocketCloseCode.PROTOCOL_ERROR, error.message);
        }
      }
      return;
    }
    if (this.identity && !this.isUnadopted()) {
      const recovery = this.secureRetryTracker.recordRecordOpened();
      if (recovery.retryOutcome) {
        this.reportSecureRetryOutcome(recovery.retryOutcome, {
          phase: SecureChannelPhase.Record,
          attemptId,
        });
      }
    }
    const { byteLength } = decoded;
    this.deliverMessage(text, {
      utf8ByteLength: () => byteLength,
    });
  }

  private recordSecureConnected(attemptId: string): void {
    const recovery = this.secureRetryTracker.recordConnected();
    if (recovery.retryOutcome) {
      this.reportSecureRetryOutcome(recovery.retryOutcome, {
        phase: SecureChannelPhase.Handshake,
        attemptId,
      });
    }
  }

  private resolveSecureFailurePhase(
    error: SecureSessionError
  ): SecureChannelPhase {
    return (
      error.phase ??
      (this.state.kind === WebSocketTransportStateKind.Encrypted
        ? SecureChannelPhase.Record
        : SecureChannelPhase.Handshake)
    );
  }

  private failSecureSession(error: SecureSessionError): void {
    if (this.state.kind === WebSocketTransportStateKind.Disconnected) return;
    const phase = this.resolveSecureFailurePhase(error);
    const { attempt } = this.state;
    const attemptId = attempt.id;
    if (!('session' in this.state)) {
      this.reportSecureSetupFailure(error, attemptId);
    }
    const unadopted = this.isUnadopted();
    if (unadopted) {
      // Speculative unadopted preconnects must never consume the machine's
      // secure retry or violation budget before a caller adopts the dial.
      this.noteDroppedPreconnect(
        WebSocketDaemonTransport.describeFailure(error)
      );
      this.cancelAttempt(error);
      this.connection.disconnect();
      return;
    }
    const decision = this.secureRetryTracker.recordFailure(error, { phase });
    if (decision.retryOutcome && !attempt.retryOutcomeReported) {
      attempt.retryOutcomeReported = true;
      this.reportSecureRetryOutcome(decision.retryOutcome, {
        failureReason: error.code,
        phase,
        attemptId,
      });
    }
    const mapped = this.buildMappedSecureFailure(error, decision, attemptId);
    this.noteDroppedPreconnect({ reason: mapped.reason });
    this.cancelAttempt(error);
    this.connection.disconnect();
    try {
      for (const handler of this.handlers.error) handler(mapped);
    } finally {
      // WebSocketConnection deliberately suppresses intentional socket closes.
      // Notify logical clients once so pending RPCs and app auth are invalidated.
      // Emit TamperDetected (4017) only on a blocking verification/identity
      // failure; retryable local/handshake failures and the first record
      // violation close with 1006 so they can reconnect with a fresh handshake.
      for (const handler of this.handlers.close)
        handler(decision.closeCode, mapped.message);
    }
  }

  private mapSecureFailure(
    error: SecureSessionError,
    attempt: ConnectionAttempt
  ): RelayConnectionError {
    const phase = this.resolveSecureFailurePhase(error);
    const decision = this.secureRetryTracker.recordFailure(error, { phase });
    if (decision.retryOutcome && !attempt.retryOutcomeReported) {
      attempt.retryOutcomeReported = true;
      this.reportSecureRetryOutcome(decision.retryOutcome, {
        failureReason: error.code,
        phase,
        attemptId: attempt.id,
      });
    }
    return this.buildMappedSecureFailure(error, decision, attempt.id);
  }

  private buildMappedSecureFailure(
    error: SecureSessionError,
    decision: SecureFailureDecision,
    attemptId: string
  ): RelayConnectionError {
    return new RelayConnectionError(decision.reason, error, {
      retryDelayMs: decision.retryDelayMs,
      attemptId,
    });
  }

  private reportSecureRetryOutcome(
    retryOutcome: SecureChannelRetryOutcome,
    details?: {
      failureReason?: SecureChannelFailureCode;
      phase?: SecureChannelPhase;
      attemptId?: string;
    }
  ): void {
    const observability = getSecureChannelObservability();
    const labels = {
      source: SecureChannelSide.Client,
      machineConnectionType: this.relay
        ? SecureChannelTransport.Relay
        : SecureChannelTransport.Direct,
      outcome: retryOutcome,
      ...(details?.attemptId ? { attemptId: details.attemptId } : {}),
      ...(details?.failureReason
        ? { failureReason: details.failureReason }
        : {}),
      ...(details?.phase ? { phase: details.phase } : {}),
    };
    recordDroidMetric(observability, {
      name: Metric.DAEMON_SECURE_CHANNEL_RETRY_OUTCOME_COUNT,
      kind: 'counter',
      value: 1,
      unit: '1',
      attributes: labels,
    });
    emitDroidLog(observability, {
      level:
        retryOutcome === SecureChannelRetryOutcome.Blocked ? 'warn' : 'info',
      name: Metric.DAEMON_SECURE_CHANNEL_RETRY_OUTCOME_COUNT,
      message: '[WebSocketDaemonTransport] Secure channel retry outcome',
      attributes: {
        ...labels,
        ...(this.computerId ? { computerId: this.computerId } : {}),
      },
    });
  }

  private recordTransportSelection(
    attempt: ConnectionAttempt,
    transport: RelayTransportSelection
  ): void {
    if (!this.relay && !this.identity) return;
    if (attempt.transportSelectionRecorded) return;
    attempt.transportSelectionRecorded = true;
    recordDroidMetric(getSecureChannelObservability(), {
      name: Metric.RELAY_TRANSPORT_SELECTED,
      kind: 'counter',
      value: 1,
      unit: '1',
      attributes: {
        transport,
        machineConnectionType: this.relay
          ? SecureChannelTransport.Relay
          : SecureChannelTransport.Direct,
        attemptId: attempt.id,
      },
    });
  }

  /** Only setup failures before creating a session belong to the transport. */
  private reportSecureSetupFailure(
    error: SecureSessionError,
    attemptId?: string
  ): void {
    const observability = getSecureChannelObservability();
    const labels = {
      source: SecureChannelSide.Client,
      machineConnectionType: this.relay
        ? SecureChannelTransport.Relay
        : SecureChannelTransport.Direct,
      protocolVersion: String(SECURE_CHANNEL_VERSION),
      ...(attemptId ? { attemptId } : {}),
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
        errorName: error.nativeError?.errorName ?? error.name,
        operation: SecureChannelOperation.Negotiate,
        state: this.state.kind,
        connectionId: this.connection.getConnectionId() ?? undefined,
      },
    });
  }

  /** A bounded reason a connection attempt failed, for logs. */
  private static describeFailure(error: unknown): {
    reason: string;
    code?: number;
  } {
    if (error instanceof RelayConnectionError) return { reason: error.reason };
    if (error instanceof SecureSessionError) return { reason: error.failure };
    if (error instanceof WebSocketConnectionError) {
      return {
        reason: 'connection_failed',
        ...(error.closeCode === undefined ? {} : { code: error.closeCode }),
      };
    }
    return { reason: 'failed' };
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
