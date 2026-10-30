import {
  acceptClientHello,
  ClientHelloSchema,
  EncryptedRecordSchema,
  SecureChannel,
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
  TransportFrameType,
  ChannelFailure,
} from '@factory/droid-sdk-core/transport-protocol';
import { logWarn, Metric, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';

import { ChannelStateKind, ChannelDiagnosticReason } from './enums';

import type { ServerChannelParams } from './types';
import type { ServerHello } from '@factory/crypto/secure-channel';
import type { DroidObservability } from '@factory/droid-sdk-core/observability';
import type {
  ChannelCloseIntent,
  TransportFrame,
} from '@factory/droid-sdk-core/transport-protocol';

const HANDSHAKE_TIMEOUT_MS = 10_000;

/** Both negotiated modes expose only ordered byte payloads to applications. */
interface PayloadCodec {
  decode(frame: TransportFrame): Uint8Array;
  encode(payload: Uint8Array): TransportFrame;
  destroy(): void;
}

function createPlaintextCodec(): PayloadCodec {
  return {
    decode(frame) {
      if (frame.type !== TransportFrameType.Text) {
        throw new MetaError('Peer changed framing mode');
      }
      return Buffer.from(frame.data, 'utf8');
    },
    encode(payload) {
      return {
        type: TransportFrameType.Text,
        data: Buffer.from(payload).toString('utf8'),
      };
    },
    destroy() {
      // Plaintext owns no disposable resources.
    },
  };
}

function createSealedCodec(channel: SecureChannel): PayloadCodec {
  return {
    decode(frame) {
      if (frame.type !== TransportFrameType.Binary) {
        throw new SecureChannelError(
          'Peer changed framing mode',
          SecureChannelFailureCode.UnexpectedFrame
        );
      }
      let json: unknown;
      try {
        json = JSON.parse(Buffer.from(frame.data).toString('utf8'));
      } catch (cause) {
        throw new SecureChannelError(
          'Malformed secure-channel JSON',
          SecureChannelFailureCode.MalformedJson,
          { cause }
        );
      }
      const parsed = EncryptedRecordSchema.safeParse(json);
      if (!parsed.success) {
        throw new SecureChannelError(
          'Invalid secure-channel record',
          SecureChannelFailureCode.InvalidRecordSchema,
          { cause: parsed.error }
        );
      }
      const opened = channel.open(parsed.data);
      // RPC channels do not support graceful stream finalization.
      if (opened.final) {
        throw new SecureChannelError(
          'Secure channel was finalized',
          SecureChannelFailureCode.UnexpectedFinalization
        );
      }
      return opened.message;
    },
    encode(payload) {
      return {
        type: TransportFrameType.Binary,
        data: Buffer.from(JSON.stringify(channel.seal(payload)), 'utf8'),
      };
    },
    destroy() {
      channel.destroy();
    },
  };
}

type HandshakeAttempt = {
  cancel?: () => void;
  timeout?: ReturnType<typeof setTimeout>;
};

type CompletedHandshake = {
  hello: ServerHello;
  secureChannel: SecureChannel;
};

interface ChannelDiagnostic {
  code: SecureChannelFailureCode;
  operation: SecureChannelOperation;
  reason: ChannelDiagnosticReason;
  size?: number;
}

type ChannelState =
  | { kind: ChannelStateKind.AwaitingFirstFrame }
  | { kind: ChannelStateKind.Handshaking; attempt: HandshakeAttempt }
  | { kind: ChannelStateKind.Plaintext; codec: PayloadCodec }
  | { kind: ChannelStateKind.Sealed; codec: PayloadCodec }
  | { kind: ChannelStateKind.Closed };

/**
 * Accepts the same protocol over any ordered frame transport. Routing,
 * application authentication, and wire close codes belong to its adapters.
 */
export class ServerChannel {
  private state: ChannelState = {
    kind: ChannelStateKind.AwaitingFirstFrame,
  };

  private readonly params: ServerChannelParams;

  private readonly observability: DroidObservability = {
    metrics: {
      record: (event) =>
        Metrics.addToCounter(event.name, event.value, event.attributes),
    },
    logger: {
      log: (event) => logWarn(event.message, event.attributes),
    },
  };

  private handshakePending = false;

  private receivedRecords = 0;

  private sentRecords = 0;

  constructor(params: ServerChannelParams) {
    this.params = params;
  }

  isOpen(): boolean {
    return this.state.kind !== ChannelStateKind.Closed;
  }

  /**
   * Decodes established records synchronously, in invocation order, before any
   * await. The result is one payload, or undefined for handshakes/rejected input.
   * Callers must recheck isOpen after awaiting and detach application handlers;
   * neither handler completion nor a new receive queue gates record decoding.
   */
  async receiveFrame(frame: TransportFrame): Promise<Uint8Array | undefined> {
    try {
      switch (this.state.kind) {
        case ChannelStateKind.Closed:
          return undefined;
        case ChannelStateKind.Handshaking:
          throw new SecureChannelError(
            'Secure-channel handshake already in progress',
            SecureChannelFailureCode.UnexpectedHandshakeFrame
          );
        case ChannelStateKind.AwaitingFirstFrame:
          if (frame.type === TransportFrameType.Binary) {
            // Select handshaking synchronously: concurrent frames must fail
            // closed even while acceptClientHello or SecureChannel.create waits.
            const attempt: HandshakeAttempt = {};
            this.state = { kind: ChannelStateKind.Handshaking, attempt };
            this.handshakePending = true;
            await this.completeHandshake(frame.data, attempt);
            return undefined;
          }
          if (this.params.requireEncryption) {
            this.handshakePending = true;
            throw new SecureChannelError(
              'Channel requires encrypted framing',
              SecureChannelFailureCode.UnexpectedFrame
            );
          }
          this.state = {
            kind: ChannelStateKind.Plaintext,
            codec: createPlaintextCodec(),
          };
          break;
        case ChannelStateKind.Plaintext:
        case ChannelStateKind.Sealed:
          break;
        default:
          return assertNever(this.state);
      }

      const payload = this.state.codec.decode(frame);
      if (this.state.kind === ChannelStateKind.Sealed)
        this.receivedRecords += 1;
      return this.isOpen() ? payload : undefined;
    } catch (error) {
      if (!this.isOpen()) return undefined;
      if (
        !this.handshakePending &&
        this.state.kind !== ChannelStateKind.Sealed
      ) {
        logWarn('Channel input rejected', {
          reason: ChannelDiagnosticReason.InvalidFrame,
        });
      }
      this.terminate(
        {
          failure: ChannelFailure.ProtocolViolation,
          reason: 'channel input rejected',
          notifyPeer: true,
        },
        {
          code:
            error instanceof SecureChannelError
              ? error.code
              : SecureChannelFailureCode.InternalFailure,
          operation: SecureChannelOperation.Receive,
          reason:
            error instanceof SecureChannelError &&
            error.code === SecureChannelFailureCode.MalformedJson
              ? ChannelDiagnosticReason.MalformedJson
              : ChannelDiagnosticReason.InvalidFrame,
          size:
            frame.type === TransportFrameType.Binary
              ? frame.data.byteLength
              : Buffer.byteLength(frame.data),
        }
      );
      return undefined;
    }
  }

  /** Sends one payload only after negotiation; never falls back to plaintext. */
  send(payload: Uint8Array): void {
    if (
      this.state.kind !== ChannelStateKind.Plaintext &&
      this.state.kind !== ChannelStateKind.Sealed
    ) {
      return;
    }
    try {
      const frame = this.state.codec.encode(payload);
      try {
        this.params.sendFrame(frame);
      } catch (cause) {
        if (this.state.kind !== ChannelStateKind.Sealed) throw cause;
        throw new SecureChannelError(
          'Secure-channel transport send failed',
          SecureChannelFailureCode.TransportFailed,
          { cause }
        );
      }
      if (this.state.kind === ChannelStateKind.Sealed) this.sentRecords += 1;
    } catch (error) {
      const originalError =
        error instanceof SecureChannelError &&
        error.code === SecureChannelFailureCode.TransportFailed
          ? error.cause
          : error;
      const reason =
        originalError instanceof Error
          ? ChannelDiagnosticReason.SendFailed
          : ChannelDiagnosticReason.UnknownFailure;
      if (this.state.kind !== ChannelStateKind.Sealed) {
        logWarn('Channel output failed', { reason });
      }
      this.terminate(
        {
          failure: ChannelFailure.ProtocolViolation,
          reason: 'channel output failed',
          notifyPeer: true,
        },
        {
          code:
            error instanceof SecureChannelError
              ? error.code
              : SecureChannelFailureCode.InternalFailure,
          operation: SecureChannelOperation.Send,
          reason,
        }
      );
    }
  }

  /**
   * Invalidates before disposing, settles any pending receive, then notifies the
   * owner exactly once. The owner removes registration and notifies application
   * cleanup; it must not dispose crypto or notify cleanup a second time.
   */
  close(intent?: ChannelCloseIntent): void {
    this.terminate(intent);
  }

  private terminate(
    intent?: ChannelCloseIntent,
    diagnostic?: ChannelDiagnostic
  ): void {
    const previous = this.state;
    if (previous.kind === ChannelStateKind.Closed) return;
    this.state = { kind: ChannelStateKind.Closed };
    if (this.handshakePending || previous.kind === ChannelStateKind.Sealed) {
      const phase = this.handshakePending
        ? SecureChannelPhase.Handshake
        : SecureChannelPhase.Record;
      this.recordHandshakeOutcome(
        diagnostic
          ? SecureChannelHandshakeOutcome.Failure
          : SecureChannelHandshakeOutcome.Cancelled
      );
      if (diagnostic) this.reportFailure(diagnostic, previous.kind, phase);
    }
    try {
      switch (previous.kind) {
        case ChannelStateKind.Handshaking:
          if (previous.attempt.timeout !== undefined) {
            clearTimeout(previous.attempt.timeout);
          }
          previous.attempt.cancel?.();
          break;
        case ChannelStateKind.Plaintext:
        case ChannelStateKind.Sealed:
          previous.codec.destroy();
          break;
        case ChannelStateKind.AwaitingFirstFrame:
          break;
        default:
          assertNever(previous);
      }
    } finally {
      this.params.onClose(
        intent ?? {
          reason: 'channel closed',
          notifyPeer: true,
        }
      );
    }
  }

  private reportFailure(
    diagnostic: ChannelDiagnostic,
    state: ChannelStateKind,
    phase: SecureChannelPhase
  ): void {
    let message: string;
    switch (diagnostic.operation) {
      case SecureChannelOperation.Close:
        message = 'Channel transport lost';
        break;
      case SecureChannelOperation.Send:
        message = 'Channel output failed';
        break;
      case SecureChannelOperation.Receive:
      case SecureChannelOperation.Negotiate:
        message = 'Channel input rejected';
        break;
      default:
        return assertNever(diagnostic.operation);
    }
    const labels = {
      failureReason: diagnostic.code,
      phase,
      source: SecureChannelSide.Daemon,
      machineConnectionType:
        this.params.context?.transport ?? SecureChannelTransport.Unknown,
    };
    recordDroidMetric(this.observability, {
      name: Metric.DAEMON_SECURE_CHANNEL_FAILURE_COUNT,
      kind: 'counter',
      value: 1,
      unit: '1',
      attributes: labels,
    });
    emitDroidLog(this.observability, {
      level: 'warn',
      name: Metric.DAEMON_SECURE_CHANNEL_FAILURE_COUNT,
      message,
      attributes: {
        ...labels,
        reason: diagnostic.reason,
        operation: diagnostic.operation,
        state,
        processedCount: this.receivedRecords,
        count: this.sentRecords,
        size: diagnostic.size,
        ...(this.params.context?.transport === SecureChannelTransport.Relay
          ? {
              computerId: this.params.context.computerId,
              clientId: this.params.context.clientId,
            }
          : {}),
      },
    });
  }

  /**
   * Physical loss invalidates secure streams, whose record sequence cannot
   * survive dropped frames. Unnegotiated/legacy RPC clients may be re-announced.
   */
  handleTransportLoss(): void {
    if (
      this.state.kind === ChannelStateKind.Handshaking ||
      this.state.kind === ChannelStateKind.Sealed
    ) {
      this.terminate(
        {
          reason: 'secure client transport lost',
          notifyPeer: false,
        },
        {
          code: SecureChannelFailureCode.TransportFailed,
          operation: SecureChannelOperation.Close,
          reason: ChannelDiagnosticReason.TransportLost,
        }
      );
    }
  }

  private async completeHandshake(
    data: Uint8Array,
    attempt: HandshakeAttempt
  ): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(Buffer.from(data).toString('utf8'));
    } catch (cause) {
      throw new SecureChannelError(
        'Malformed secure-channel JSON',
        SecureChannelFailureCode.MalformedJson,
        { cause }
      );
    }
    const parsed = ClientHelloSchema.safeParse(json);
    if (!parsed.success) {
      throw new SecureChannelError(
        'Invalid secure-channel hello',
        SecureChannelFailureCode.InvalidHandshakeSchema,
        { cause: parsed.error }
      );
    }
    const hello = parsed.data;
    if (!this.params.identity || !this.params.context) {
      throw new SecureChannelError(
        'Secure-channel identity is unavailable',
        SecureChannelFailureCode.InitializationFailed
      );
    }
    const handshake = acceptClientHello({
      hello,
      identity: this.params.identity,
      context: this.params.context,
    })
      .catch((cause: unknown) => {
        throw new SecureChannelError(
          'Secure-channel handshake rejected',
          SecureChannelFailureCode.IdentityRejected,
          { cause }
        );
      })
      .then(async (accepted) => ({
        hello: accepted.hello,
        secureChannel: await SecureChannel.create(accepted.keys),
      }));
    const completed = await this.waitForHandshake(handshake, attempt);
    if (!completed) return;
    if (
      this.state.kind !== ChannelStateKind.Handshaking ||
      this.state.attempt !== attempt
    ) {
      completed.secureChannel.destroy();
      return;
    }
    this.state = {
      kind: ChannelStateKind.Sealed,
      codec: createSealedCodec(completed.secureChannel),
    };
    try {
      this.params.sendFrame({
        type: TransportFrameType.Binary,
        data: Buffer.from(JSON.stringify(completed.hello), 'utf8'),
      });
    } catch (cause) {
      throw new SecureChannelError(
        'Failed to send secure-channel hello',
        SecureChannelFailureCode.TransportFailed,
        { cause }
      );
    }
    this.recordHandshakeOutcome(SecureChannelHandshakeOutcome.Success);
  }

  private waitForHandshake(
    handshake: Promise<CompletedHandshake>,
    attempt: HandshakeAttempt
  ): Promise<CompletedHandshake | undefined> {
    return new Promise((resolve, reject) => {
      let settled = false;
      attempt.cancel = () => {
        if (settled) return;
        settled = true;
        resolve(undefined);
      };
      attempt.timeout = setTimeout(
        () =>
          this.terminate(
            {
              failure: ChannelFailure.ProtocolViolation,
              reason: 'secure-channel handshake timed out',
              notifyPeer: true,
            },
            {
              code: SecureChannelFailureCode.HandshakeTimeout,
              operation: SecureChannelOperation.Negotiate,
              reason: ChannelDiagnosticReason.InvalidFrame,
            }
          ),
        HANDSHAKE_TIMEOUT_MS
      );

      void handshake.then(
        (completed) => {
          if (settled) {
            completed.secureChannel.destroy();
            return;
          }
          settled = true;
          if (attempt.timeout !== undefined) clearTimeout(attempt.timeout);
          attempt.timeout = undefined;
          attempt.cancel = undefined;
          resolve(completed);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          if (attempt.timeout !== undefined) clearTimeout(attempt.timeout);
          attempt.timeout = undefined;
          attempt.cancel = undefined;
          reject(error);
        }
      );
    });
  }

  private recordHandshakeOutcome(outcome: SecureChannelHandshakeOutcome): void {
    if (!this.handshakePending) return;
    this.handshakePending = false;
    recordDroidMetric(this.observability, {
      name: Metric.DAEMON_SECURE_CHANNEL_HANDSHAKE_OUTCOME_COUNT,
      kind: 'counter',
      value: 1,
      unit: '1',
      attributes: {
        outcome,
        source: SecureChannelSide.Daemon,
        machineConnectionType:
          this.params.context?.transport ?? SecureChannelTransport.Unknown,
      },
    });
  }
}
