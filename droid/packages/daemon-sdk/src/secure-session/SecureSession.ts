import {
  completeClientHandshake,
  createClientHello,
  destroyClientHandshake,
  EncryptedRecordSchema,
  SecureChannel,
  SecureChannelFailureCode,
  SecureChannelPhase,
  SecureChannelSide,
  SecureChannelOperation,
  SecureChannelHandshakeOutcome,
  SecureChannelTransport,
  ServerHelloSchema,
} from '@factory/crypto/secure-channel';
import {
  emitDroidLog as logWarn,
  recordDroidMetric,
} from '@factory/droid-sdk-core/observability';
import { TransportFrameType } from '@factory/droid-sdk-core/transport-protocol';

import { SecureSessionFailure, SecureSessionStateKind } from './enums';
import { SecureSessionError } from './errors';
import {
  getSecureChannelObservability,
  Metric,
  OtelTracing,
  SpanAttribute,
  SpanName,
} from '../deps';

import type { SecureSessionOptions, SecureSessionPayload } from './types';
import type { ServerHello, SessionKeys } from '@factory/crypto/secure-channel';
import type { DroidLogInput } from '@factory/droid-sdk-core/observability';
import type { TransportFrame } from '@factory/droid-sdk-core/transport-protocol';

type Handshake = Awaited<ReturnType<typeof createClientHello>>;

interface HandshakeLifecycle {
  resolve: () => void;
  reject: (error: SecureSessionError) => void;
  cleanup: () => void;
  clearTimeout: () => void;
}

type SessionState =
  | { kind: SecureSessionStateKind.Idle }
  | { kind: SecureSessionStateKind.Initializing; lifecycle: HandshakeLifecycle }
  | {
      kind:
        | SecureSessionStateKind.AwaitingHello
        | SecureSessionStateKind.Establishing;
      lifecycle: HandshakeLifecycle;
      handshake: Handshake;
    }
  | {
      kind: SecureSessionStateKind.CreatingChannel;
      lifecycle: HandshakeLifecycle;
      keys: SessionKeys;
    }
  | {
      kind: SecureSessionStateKind.Ready;
      channel: SecureChannel;
      cleanup: () => void;
    }
  | { kind: SecureSessionStateKind.Closed; error: SecureSessionError };

const HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * One pinned initiator handshake and its byte record stream. The adapter feeds
 * raw frames and owns the socket, relay/application auth, and close policy.
 * There are no application callbacks or asynchronous record-processing queues.
 */
export class SecureSession {
  private state: SessionState = { kind: SecureSessionStateKind.Idle };

  private readonly options: SecureSessionOptions;

  private receivedRecords = 0;

  private sentRecords = 0;

  constructor(options: SecureSessionOptions) {
    this.options = {
      ...options,
      identity: {
        keyId: options.identity.keyId,
        publicKey: options.identity.publicKey.slice(),
      },
      context: { ...options.context },
    };
  }

  /** Negotiates once; abort settles immediately even while crypto is pending. */
  async negotiate(): Promise<void> {
    return await OtelTracing.trace(
      SpanName.WEB_SECURE_CHANNEL_HANDSHAKE,
      async (span) => {
        try {
          await this.negotiateOnce();
          span.setAttributes({
            [SpanAttribute.FACTORY_SECURE_CHANNEL_OUTCOME]:
              SecureChannelHandshakeOutcome.Success,
          });
        } catch (error) {
          span.setAttributes({
            [SpanAttribute.FACTORY_SECURE_CHANNEL_OUTCOME]:
              SecureChannelHandshakeOutcome.Failure,
            ...(error instanceof SecureSessionError
              ? {
                  [SpanAttribute.FACTORY_SECURE_CHANNEL_FAILURE]: error.failure,
                  [SpanAttribute.FACTORY_SECURE_CHANNEL_FAILURE_CODE]:
                    error.code,
                  [SpanAttribute.FACTORY_SECURE_CHANNEL_OUTCOME]:
                    error.failure === SecureSessionFailure.Cancelled
                      ? SecureChannelHandshakeOutcome.Cancelled
                      : SecureChannelHandshakeOutcome.Failure,
                }
              : {}),
          });
          throw error;
        }
      }
    );
  }

  private negotiateOnce(): Promise<void> {
    if (this.state.kind !== SecureSessionStateKind.Idle) {
      return Promise.reject(
        this.state.kind === SecureSessionStateKind.Closed
          ? this.state.error
          : new SecureSessionError(
              SecureSessionFailure.ProtocolViolation,
              'Secure session negotiation has already started'
            )
      );
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => this.dispose();
      const timeout = setTimeout(() => {
        this.dispose(
          new SecureSessionError(
            SecureSessionFailure.Timeout,
            'Timed out establishing secure channel'
          )
        );
      }, HANDSHAKE_TIMEOUT_MS);
      const lifecycle: HandshakeLifecycle = {
        resolve,
        reject,
        clearTimeout: () => clearTimeout(timeout),
        cleanup: () => {
          clearTimeout(timeout);
          this.options.signal.removeEventListener('abort', onAbort);
        },
      };
      this.state = { kind: SecureSessionStateKind.Initializing, lifecycle };
      this.options.signal.addEventListener('abort', onAbort, { once: true });
      if (this.options.signal.aborted) {
        this.dispose();
        return;
      }
      void this.initialize(lifecycle).then(undefined, (cause: unknown) => {
        if (!this.isCurrent(lifecycle)) return;
        this.dispose(
          cause instanceof SecureSessionError
            ? cause
            : new SecureSessionError(
                SecureSessionFailure.ProtocolViolation,
                'Failed to initialize secure-channel handshake',
                cause,
                SecureChannelFailureCode.InitializationFailed
              )
        );
      });
    });
  }

  /** True until the peer's ServerHello arrives; the peer has not answered yet. */
  isAwaitingServerHello(): boolean {
    return (
      this.state.kind === SecureSessionStateKind.Initializing ||
      this.state.kind === SecureSessionStateKind.AwaitingHello
    );
  }

  /** Consumes negotiation frames or returns the next authenticated byte record. */
  consumeFrame(
    frame: TransportFrame
  ): SecureSessionPayload | SecureSessionError | undefined {
    const state = this.state;
    if (state.kind === SecureSessionStateKind.Closed) return undefined;
    try {
      if (frame.type !== TransportFrameType.Binary) {
        throw new SecureSessionError(
          SecureSessionFailure.ProtocolViolation,
          'Peer attempted plaintext downgrade on a secure channel',
          undefined,
          SecureChannelFailureCode.UnexpectedFrame
        );
      }
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder().decode(frame.data));
      } catch (cause) {
        throw new SecureSessionError(
          SecureSessionFailure.ProtocolViolation,
          'Malformed secure-channel JSON',
          cause,
          SecureChannelFailureCode.MalformedJson
        );
      }
      if (state.kind === SecureSessionStateKind.AwaitingHello) {
        const parsed = ServerHelloSchema.safeParse(json);
        if (!parsed.success) {
          throw new SecureSessionError(
            SecureSessionFailure.ProtocolViolation,
            'Invalid secure-channel hello',
            parsed.error,
            SecureChannelFailureCode.InvalidHandshakeSchema
          );
        }
        const hello = parsed.data;
        this.state = { ...state, kind: SecureSessionStateKind.Establishing };
        void this.establish(state.lifecycle, state.handshake, hello).then(
          undefined,
          (cause: unknown) => {
            if (!this.isCurrent(state.lifecycle)) return;
            this.dispose(
              cause instanceof SecureSessionError
                ? cause
                : new SecureSessionError(
                    SecureSessionFailure.IdentityRejected,
                    'Could not verify the pinned daemon identity',
                    cause
                  )
            );
          }
        );
        return undefined;
      }
      if (state.kind !== SecureSessionStateKind.Ready) {
        // The initiator must finish negotiation before accepting records.
        throw new SecureSessionError(
          SecureSessionFailure.ProtocolViolation,
          'Unexpected frame during secure-channel negotiation',
          undefined,
          SecureChannelFailureCode.UnexpectedHandshakeFrame
        );
      }
      const parsed = EncryptedRecordSchema.safeParse(json);
      if (!parsed.success) {
        throw new SecureSessionError(
          SecureSessionFailure.ProtocolViolation,
          'Invalid secure-channel record',
          parsed.error,
          SecureChannelFailureCode.InvalidRecordSchema
        );
      }
      const payload = state.channel.open(parsed.data);
      this.receivedRecords += 1;
      return payload;
    } catch (cause) {
      const error =
        cause instanceof SecureSessionError
          ? cause
          : new SecureSessionError(
              SecureSessionFailure.ProtocolViolation,
              'Invalid secure-channel frame',
              cause
            );
      const warning = this.terminate(
        error,
        SecureChannelOperation.Receive,
        frame.type === TransportFrameType.Binary
          ? frame.data.byteLength
          : undefined
      );
      if (warning) logWarn(getSecureChannelObservability(), warning);
      return error;
    }
  }

  /** Seals and writes synchronously; a failed write invalidates stream counters. */
  send(payload: Uint8Array, final = false): void {
    if (this.state.kind !== SecureSessionStateKind.Ready) {
      throw this.state.kind === SecureSessionStateKind.Closed
        ? this.state.error
        : new SecureSessionError(
            SecureSessionFailure.ProtocolViolation,
            'Secure channel is not established',
            undefined,
            SecureChannelFailureCode.NotReady
          );
    }
    let bytes: Uint8Array;
    try {
      bytes = new TextEncoder().encode(
        JSON.stringify(this.state.channel.seal(payload, final))
      );
    } catch (cause) {
      const error = new SecureSessionError(
        SecureSessionFailure.ProtocolViolation,
        'Failed to seal secure-channel record',
        cause
      );
      const warning = this.terminate(error, SecureChannelOperation.Send);
      if (warning) logWarn(getSecureChannelObservability(), warning);
      throw error;
    }
    try {
      this.options.sendBinary(bytes);
      this.sentRecords += 1;
    } catch (cause) {
      const error = new SecureSessionError(
        SecureSessionFailure.Transport,
        'Failed to send secure-channel record',
        cause
      );
      const warning = this.terminate(
        error,
        SecureChannelOperation.Send,
        bytes.byteLength
      );
      if (warning) logWarn(getSecureChannelObservability(), warning);
      throw error;
    }
  }

  /** Cancels pending work and erases owned keys. Safe to call repeatedly. */
  dispose(error?: SecureSessionError): void {
    const warning = this.terminate(error, SecureChannelOperation.Close);
    if (warning) logWarn(getSecureChannelObservability(), warning);
  }

  private terminate(
    error: SecureSessionError | undefined,
    operation: SecureChannelOperation,
    size?: number
  ): DroidLogInput | undefined {
    const failure =
      error ??
      new SecureSessionError(
        SecureSessionFailure.Cancelled,
        'Secure session was cancelled'
      );
    const previous = this.state;
    if (previous.kind === SecureSessionStateKind.Closed) return;
    this.state = { kind: SecureSessionStateKind.Closed, error: failure };
    const phase =
      previous.kind === SecureSessionStateKind.Ready
        ? SecureChannelPhase.Record
        : SecureChannelPhase.Handshake;
    let warning: DroidLogInput | undefined;
    if (previous.kind !== SecureSessionStateKind.Idle) {
      if (phase === SecureChannelPhase.Handshake) {
        this.recordHandshakeOutcome(
          failure.failure === SecureSessionFailure.Cancelled
            ? SecureChannelHandshakeOutcome.Cancelled
            : SecureChannelHandshakeOutcome.Failure
        );
      }
      if (failure.failure !== SecureSessionFailure.Cancelled) {
        warning = this.recordFailure(failure, previous.kind, operation, size);
      }
    }
    switch (previous.kind) {
      case SecureSessionStateKind.AwaitingHello:
      case SecureSessionStateKind.Establishing:
        this.destroyHandshake(previous.handshake);
        previous.lifecycle.cleanup();
        previous.lifecycle.reject(failure);
        break;
      case SecureSessionStateKind.CreatingChannel:
        previous.keys.receive.fill(0);
        previous.keys.transmit.fill(0);
        previous.lifecycle.cleanup();
        previous.lifecycle.reject(failure);
        break;
      case SecureSessionStateKind.Initializing:
        previous.lifecycle.cleanup();
        previous.lifecycle.reject(failure);
        break;
      case SecureSessionStateKind.Ready:
        previous.cleanup();
        previous.channel.destroy();
        break;
      case SecureSessionStateKind.Idle:
        break;
      default: {
        const exhaustive: never = previous;
        return exhaustive;
      }
    }
    return warning;
  }

  private isCurrent(lifecycle: HandshakeLifecycle): boolean {
    return 'lifecycle' in this.state && this.state.lifecycle === lifecycle;
  }

  private recordHandshakeOutcome(outcome: SecureChannelHandshakeOutcome): void {
    recordDroidMetric(getSecureChannelObservability(), {
      name: Metric.DAEMON_SECURE_CHANNEL_HANDSHAKE_OUTCOME_COUNT,
      kind: 'counter',
      value: 1,
      unit: '1',
      attributes: {
        outcome,
        source: SecureChannelSide.Client,
        machineConnectionType: this.options.context.transport,
      },
    });
  }

  private recordFailure(
    error: SecureSessionError,
    state: SecureSessionStateKind,
    operation: SecureChannelOperation,
    size?: number
  ): DroidLogInput {
    const { context, connectionId } = this.options;
    const observability = getSecureChannelObservability();
    const labels = {
      failureReason: error.code,
      phase:
        state === SecureSessionStateKind.Ready
          ? SecureChannelPhase.Record
          : SecureChannelPhase.Handshake,
      source: SecureChannelSide.Client,
      machineConnectionType: context.transport,
    };
    recordDroidMetric(observability, {
      name: Metric.DAEMON_SECURE_CHANNEL_FAILURE_COUNT,
      kind: 'counter',
      value: 1,
      unit: '1',
      attributes: labels,
    });
    return {
      level: 'warn',
      name: Metric.DAEMON_SECURE_CHANNEL_FAILURE_COUNT,
      message: '[WebSocketDaemonTransport] Secure frame failed',
      attributes: {
        ...labels,
        reason: error.failure,
        errorName: error.name,
        operation,
        state,
        connectionId,
        ...(context.transport === SecureChannelTransport.Relay
          ? { computerId: context.computerId, clientId: context.clientId }
          : {}),
        processedCount: this.receivedRecords,
        count: this.sentRecords,
        size,
      },
    };
  }

  private destroyHandshake(handshake: Handshake): void {
    destroyClientHandshake(handshake.state);
  }

  private async initialize(lifecycle: HandshakeLifecycle): Promise<void> {
    const handshake = await createClientHello({
      expectedIdentity: this.options.identity,
      context: this.options.context,
    });
    if (!this.isCurrent(lifecycle)) {
      this.destroyHandshake(handshake);
      return;
    }
    this.state = {
      kind: SecureSessionStateKind.AwaitingHello,
      lifecycle,
      handshake,
    };
    try {
      this.options.sendBinary(
        new TextEncoder().encode(JSON.stringify(handshake.hello))
      );
    } catch (cause) {
      throw new SecureSessionError(
        SecureSessionFailure.Transport,
        'Failed to send secure-channel hello',
        cause
      );
    }
  }

  private async establish(
    lifecycle: HandshakeLifecycle,
    handshake: Handshake,
    hello: ServerHello
  ): Promise<void> {
    const keys = await completeClientHandshake({
      state: handshake.state,
      hello,
    });
    if (!this.isCurrent(lifecycle)) {
      keys.receive.fill(0);
      keys.transmit.fill(0);
      return;
    }
    this.state = {
      kind: SecureSessionStateKind.CreatingChannel,
      lifecycle,
      keys,
    };
    let channel: SecureChannel;
    try {
      channel = await SecureChannel.create(keys);
    } catch (cause) {
      keys.receive.fill(0);
      keys.transmit.fill(0);
      throw new SecureSessionError(
        SecureSessionFailure.ProtocolViolation,
        'Failed to initialize secure-channel records',
        cause,
        SecureChannelFailureCode.InitializationFailed
      );
    }
    if (!this.isCurrent(lifecycle)) {
      channel.destroy();
      return;
    }
    this.state = {
      kind: SecureSessionStateKind.Ready,
      channel,
      cleanup: lifecycle.cleanup,
    };
    lifecycle.clearTimeout();
    this.recordHandshakeOutcome(SecureChannelHandshakeOutcome.Success);
    lifecycle.resolve();
  }
}
