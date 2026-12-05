import {
  acceptClientHello,
  bucketSecureChannelSize,
  buildNativeErrorDetails,
  classifySecureChannelNativeError,
  ClientHelloSchema,
  createSecureChannelSizeSampler,
  EncryptedRecordSchema,
  isLocalResourceErrorClass,
  monotonicNowMs,
  SECURE_CHANNEL_VERSION,
  SecureChannel,
  SecureChannelDirection,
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
import { COMPRESSED_PAYLOAD_TAG } from '@factory/droid-sdk-core/protocol/daemon';
import {
  TransportFrameType,
  ChannelFailure,
  encodeDaemonPayload,
} from '@factory/droid-sdk-core/transport-protocol';
import { logWarn, Metric, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';

import { ChannelStateKind, ChannelDiagnosticReason } from './enums';

import type { ServerChannelParams } from './types';
import type {
  SecureChannelCleanupErrorDetails,
  SecureChannelNativeErrorDetails,
  ServerHello,
} from '@factory/crypto/secure-channel';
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
      if (payload[0] === COMPRESSED_PAYLOAD_TAG) {
        return { type: TransportFrameType.Binary, data: payload };
      }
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
        if (cause instanceof SyntaxError) {
          throw new SecureChannelError(
            'Malformed secure-channel JSON',
            SecureChannelFailureCode.MalformedJson,
            { cause }
          );
        }
        const nativeError = buildNativeErrorDetails({
          error: cause,
          recordSizeBytes: frame.data.byteLength,
        });
        const code = isLocalResourceErrorClass(nativeError.errorClass)
          ? SecureChannelFailureCode.LocalResourceFailure
          : SecureChannelFailureCode.MalformedJson;
        throw new SecureChannelError(
          code === SecureChannelFailureCode.LocalResourceFailure
            ? 'Failed to decode secure-channel frame'
            : 'Malformed secure-channel JSON',
          code,
          { cause, nativeError }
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
      const sealed = channel.seal(payload);
      try {
        return {
          type: TransportFrameType.Binary,
          data: Buffer.from(JSON.stringify(sealed), 'utf8'),
        };
      } catch (cause) {
        const nativeError = buildNativeErrorDetails({
          error: cause,
          recordSizeBytes: payload.byteLength,
        });
        const code = isLocalResourceErrorClass(nativeError.errorClass)
          ? SecureChannelFailureCode.LocalResourceFailure
          : SecureChannelFailureCode.InternalFailure;
        throw new SecureChannelError(
          'Failed to encode secure-channel record',
          code,
          { cause, nativeError }
        );
      }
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
  nativeError?: SecureChannelNativeErrorDetails;
  cleanupError?: SecureChannelCleanupErrorDetails;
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
      record: (event) => {
        if (event.kind === 'histogram') {
          Metrics.recordHistogram(event.name, event.value, event.attributes);
        } else {
          Metrics.addToCounter(event.name, event.value, event.attributes);
        }
      },
    },
    logger: {
      log: (event) => logWarn(event.message, event.attributes),
    },
  };

  private handshakeStartedAt: number | undefined;

  private receivedRecords = 0;

  private sentRecords = 0;

  private readonly sizeSampler = createSecureChannelSizeSampler();

  private compressPayloads = false;

  /** Activate only after the plain authenticate response has been sent. */
  enablePayloadCompression(): void {
    this.compressPayloads = true;
  }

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
            this.handshakeStartedAt = monotonicNowMs();
            await this.completeHandshake(frame.data, attempt);
            return undefined;
          }
          if (this.params.requireEncryption) {
            this.handshakeStartedAt = monotonicNowMs();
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
      if (!this.isOpen()) return undefined;
      if (this.state.kind === ChannelStateKind.Sealed) {
        this.receivedRecords += 1;
        this.recordPayloadSizes({
          direction: SecureChannelDirection.Inbound,
          messageBytes: payload.byteLength,
          recordBytes:
            frame.type === TransportFrameType.Binary
              ? frame.data.byteLength
              : Buffer.byteLength(frame.data),
          version: String(SECURE_CHANNEL_VERSION),
        });
      } else if (
        this.state.kind === ChannelStateKind.Plaintext &&
        this.params.context?.transport === SecureChannelTransport.Relay
      ) {
        this.recordPayloadSizes({
          direction: SecureChannelDirection.Inbound,
          messageBytes: payload.byteLength,
          version: 'plaintext',
        });
      }
      return payload;
    } catch (error) {
      if (!this.isOpen()) return undefined;
      if (
        this.handshakeStartedAt === undefined &&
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
          ...(error instanceof SecureChannelError
            ? {
                nativeError: error.nativeError,
                cleanupError: error.cleanupError,
              }
            : {}),
        }
      );
      return undefined;
    }
  }

  /** Sends one payload only after negotiation; never falls back to plaintext. */
  send(payload: Uint8Array, options?: { method?: string }): void {
    if (
      this.state.kind !== ChannelStateKind.Plaintext &&
      this.state.kind !== ChannelStateKind.Sealed
    ) {
      return;
    }
    try {
      const encodedPayload = this.compressPayloads
        ? encodeDaemonPayload(payload)
        : payload;
      const frame = this.state.codec.encode(encodedPayload);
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
      if (this.state.kind === ChannelStateKind.Sealed) {
        this.sentRecords += 1;
        this.recordPayloadSizes({
          direction: SecureChannelDirection.Outbound,
          messageBytes: encodedPayload.byteLength,
          recordBytes:
            frame.type === TransportFrameType.Binary
              ? frame.data.byteLength
              : Buffer.byteLength(frame.data),
          version: String(SECURE_CHANNEL_VERSION),
          method: options?.method,
        });
      } else if (
        this.state.kind === ChannelStateKind.Plaintext &&
        this.params.context?.transport === SecureChannelTransport.Relay
      ) {
        this.recordPayloadSizes({
          direction: SecureChannelDirection.Outbound,
          messageBytes: encodedPayload.byteLength,
          version: 'plaintext',
          method: options?.method,
        });
      }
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
          size: payload.byteLength,
          ...(error instanceof SecureChannelError
            ? {
                nativeError: error.nativeError,
                cleanupError: error.cleanupError,
              }
            : {}),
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
    const handshakePending = this.handshakeStartedAt !== undefined;
    const phase = handshakePending
      ? SecureChannelPhase.Handshake
      : SecureChannelPhase.Record;
    if (handshakePending || previous.kind === ChannelStateKind.Sealed) {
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
          try {
            previous.attempt.cancel?.();
          } catch (cleanupCause) {
            const cleanupError = classifySecureChannelNativeError(cleanupCause);
            this.recordCleanupFailureMetric(cleanupError, phase);
            logWarn('Channel handshake cancel cleanup failed', {
              ...this.buildCleanupFailureAttributes(
                cleanupError,
                previous.kind,
                phase,
                diagnostic?.operation ?? SecureChannelOperation.Close
              ),
            });
          }
          break;
        case ChannelStateKind.Plaintext:
        case ChannelStateKind.Sealed:
          try {
            previous.codec.destroy();
          } catch (cleanupCause) {
            const cleanupError = classifySecureChannelNativeError(cleanupCause);
            if (!diagnostic?.cleanupError) {
              this.recordCleanupFailureMetric(cleanupError, phase);
            }
            logWarn('Channel cleanup failed', {
              ...this.buildCleanupFailureAttributes(
                cleanupError,
                previous.kind,
                phase,
                diagnostic?.operation ?? SecureChannelOperation.Close
              ),
            });
          }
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
    const sizeBucket =
      diagnostic.operation === SecureChannelOperation.Receive
        ? diagnostic.size !== undefined
          ? bucketSecureChannelSize(diagnostic.size)
          : diagnostic.nativeError?.recordSizeBucket
        : (diagnostic.nativeError?.recordSizeBucket ??
          (diagnostic.size !== undefined
            ? bucketSecureChannelSize(diagnostic.size)
            : undefined));
    const labels = {
      failureReason: diagnostic.code,
      phase,
      source: SecureChannelSide.Daemon,
      machineConnectionType:
        this.params.context?.transport ?? SecureChannelTransport.Unknown,
      protocolVersion: String(SECURE_CHANNEL_VERSION),
      ...(diagnostic.nativeError
        ? { errorType: diagnostic.nativeError.errorClass }
        : {}),
      ...(sizeBucket ? { bucket: sizeBucket } : {}),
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
        ...(diagnostic.nativeError
          ? { errorName: diagnostic.nativeError.errorName }
          : {}),
        ...(diagnostic.nativeError?.heapBeforeBytes !== undefined
          ? { originalSize: diagnostic.nativeError.heapBeforeBytes }
          : {}),
        ...(diagnostic.nativeError?.heapAfterBytes !== undefined
          ? { finalSize: diagnostic.nativeError.heapAfterBytes }
          : {}),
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
    if (diagnostic.cleanupError) {
      this.recordCleanupFailureMetric(diagnostic.cleanupError, phase);
      emitDroidLog(this.observability, {
        level: 'warn',
        name: Metric.DAEMON_SECURE_CHANNEL_FAILURE_COUNT,
        message: 'Channel cleanup failed',
        attributes: this.buildCleanupFailureAttributes(
          diagnostic.cleanupError,
          state,
          phase,
          diagnostic.operation
        ),
      });
    }
  }

  private recordCleanupFailureMetric(
    cleanupError: SecureChannelCleanupErrorDetails,
    phase: SecureChannelPhase
  ): void {
    recordDroidMetric(this.observability, {
      name: Metric.DAEMON_SECURE_CHANNEL_FAILURE_COUNT,
      kind: 'counter',
      value: 1,
      unit: '1',
      attributes: {
        failureReason: SecureChannelFailureCode.CleanupFailed,
        errorType: cleanupError.errorClass,
        phase,
        source: SecureChannelSide.Daemon,
        machineConnectionType:
          this.params.context?.transport ?? SecureChannelTransport.Unknown,
        protocolVersion: String(SECURE_CHANNEL_VERSION),
      },
    });
  }

  private buildCleanupFailureAttributes(
    cleanupError: SecureChannelCleanupErrorDetails,
    state: ChannelStateKind,
    phase: SecureChannelPhase,
    operation: SecureChannelOperation
  ): Record<string, unknown> {
    return {
      failureReason: SecureChannelFailureCode.CleanupFailed,
      errorType: cleanupError.errorClass,
      errorName: cleanupError.errorName,
      phase,
      source: SecureChannelSide.Daemon,
      machineConnectionType:
        this.params.context?.transport ?? SecureChannelTransport.Unknown,
      protocolVersion: String(SECURE_CHANNEL_VERSION),
      operation,
      state,
      ...(this.params.context?.transport === SecureChannelTransport.Relay
        ? {
            computerId: this.params.context.computerId,
            clientId: this.params.context.clientId,
          }
        : {}),
    };
  }

  private recordPayloadSizes(params: {
    direction: SecureChannelDirection;
    messageBytes: number;
    recordBytes?: number;
    version: string;
    method?: string;
  }): void {
    const sample = this.sizeSampler.shouldRecord({
      direction: params.direction,
      messageBytes: params.messageBytes,
      recordBytes: params.recordBytes,
    });
    if (!sample) {
      return;
    }
    const baseAttributes = {
      direction: params.direction,
      source: SecureChannelSide.Daemon,
      machineConnectionType:
        this.params.context?.transport ?? SecureChannelTransport.Unknown,
      protocolVersion: params.version,
      kind: sample.kind,
      count: 1,
      ...(params.method ? { method: params.method } : {}),
    };
    recordDroidMetric(this.observability, {
      name: Metric.DAEMON_SECURE_CHANNEL_MESSAGE_SIZE_BYTES,
      kind: 'histogram',
      value: params.messageBytes,
      unit: '1',
      attributes: {
        ...baseAttributes,
        bucket: bucketSecureChannelSize(params.messageBytes),
      },
    });
    if (params.recordBytes !== undefined) {
      recordDroidMetric(this.observability, {
        name: Metric.DAEMON_SECURE_CHANNEL_RECORD_SIZE_BYTES,
        kind: 'histogram',
        value: params.recordBytes,
        unit: '1',
        attributes: {
          ...baseAttributes,
          bucket: bucketSecureChannelSize(params.recordBytes),
        },
      });
    }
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
      this.destroyLateChannel(completed.secureChannel);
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

  private destroyLateChannel(channel: SecureChannel): void {
    try {
      channel.destroy();
    } catch (cleanupCause) {
      const cleanupError = classifySecureChannelNativeError(cleanupCause);
      this.recordCleanupFailureMetric(
        cleanupError,
        SecureChannelPhase.Handshake
      );
      logWarn('Late secure-channel cleanup failed', {
        ...this.buildCleanupFailureAttributes(
          cleanupError,
          this.state.kind,
          SecureChannelPhase.Handshake,
          SecureChannelOperation.Negotiate
        ),
      });
    }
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
            this.destroyLateChannel(completed.secureChannel);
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
    if (this.handshakeStartedAt === undefined) return;
    const durationMs = Math.round(
      Math.max(0, monotonicNowMs() - this.handshakeStartedAt)
    );
    this.handshakeStartedAt = undefined;
    const attributes = {
      outcome,
      source: SecureChannelSide.Daemon,
      machineConnectionType:
        this.params.context?.transport ?? SecureChannelTransport.Unknown,
      protocolVersion: String(SECURE_CHANNEL_VERSION),
    };
    recordDroidMetric(this.observability, {
      name: Metric.DAEMON_SECURE_CHANNEL_HANDSHAKE_OUTCOME_COUNT,
      kind: 'counter',
      value: 1,
      unit: '1',
      attributes,
    });
    recordDroidMetric(this.observability, {
      name: Metric.DAEMON_SECURE_CHANNEL_HANDSHAKE_DURATION_MS,
      kind: 'histogram',
      value: durationMs,
      unit: 'ms',
      attributes,
    });
  }
}
