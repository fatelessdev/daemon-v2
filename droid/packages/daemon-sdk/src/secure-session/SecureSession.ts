import {
  bucketSecureChannelSize,
  buildNativeErrorDetails,
  classifySecureChannelNativeError,
  completeClientHandshake,
  createClientHello,
  createSecureChannelSizeSampler,
  destroyClientHandshake,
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
  ServerHelloSchema,
} from '@factory/crypto/secure-channel';
import {
  emitDroidLog as logWarn,
  recordDroidMetric,
} from '@factory/droid-sdk-core/observability';
import { TransportFrameType } from '@factory/droid-sdk-core/transport-protocol';

import { getSecureChannelObservability, OtelTracing } from '../deps';
import { Metric, SpanAttribute, SpanName } from '../enums';
import { SecureSessionFailure, SecureSessionStateKind } from './enums';
import { SecureSessionError } from './errors';

import type { SecureSessionOptions, SecureSessionPayload } from './types';
import type {
  SecureChannelCleanupErrorDetails,
  ServerHello,
  SessionKeys,
} from '@factory/crypto/secure-channel';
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

  private readonly sizeSampler = createSecureChannelSizeSampler();

  private handshakeStartedAt: number | undefined;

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
      this.handshakeStartedAt = monotonicNowMs();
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
    const phase =
      state.kind === SecureSessionStateKind.Ready
        ? SecureChannelPhase.Record
        : SecureChannelPhase.Handshake;
    try {
      if (frame.type !== TransportFrameType.Binary) {
        throw new SecureSessionError(
          SecureSessionFailure.ProtocolViolation,
          'Peer attempted plaintext downgrade on a secure channel',
          undefined,
          SecureChannelFailureCode.UnexpectedFrame,
          phase
        );
      }
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder().decode(frame.data));
      } catch (cause) {
        if (cause instanceof SyntaxError) {
          throw new SecureSessionError(
            SecureSessionFailure.ProtocolViolation,
            'Malformed secure-channel JSON',
            cause,
            SecureChannelFailureCode.MalformedJson,
            phase
          );
        }
        const nativeError = buildNativeErrorDetails({
          error: cause,
          recordSizeBytes: frame.data.byteLength,
        });
        const code = isLocalResourceErrorClass(nativeError.errorClass)
          ? SecureChannelFailureCode.LocalResourceFailure
          : SecureChannelFailureCode.MalformedJson;
        throw new SecureSessionError(
          SecureSessionFailure.ProtocolViolation,
          code === SecureChannelFailureCode.LocalResourceFailure
            ? 'Failed to decode secure-channel frame'
            : 'Malformed secure-channel JSON',
          new SecureChannelError('Secure-channel frame decode failed', code, {
            cause,
            nativeError,
          }),
          code,
          phase
        );
      }
      if (state.kind === SecureSessionStateKind.AwaitingHello) {
        const parsed = ServerHelloSchema.safeParse(json);
        if (!parsed.success) {
          throw new SecureSessionError(
            SecureSessionFailure.ProtocolViolation,
            'Invalid secure-channel hello',
            parsed.error,
            SecureChannelFailureCode.InvalidHandshakeSchema,
            SecureChannelPhase.Handshake
          );
        }
        const hello = parsed.data;
        this.state = { ...state, kind: SecureSessionStateKind.Establishing };
        void this.establish(state.lifecycle, state.handshake, hello).then(
          undefined,
          (cause: unknown) => {
            if (!this.isCurrent(state.lifecycle)) return;
            if (cause instanceof SecureSessionError) {
              this.dispose(cause);
              return;
            }
            const nativeError =
              cause instanceof SecureChannelError && cause.nativeError
                ? cause.nativeError
                : buildNativeErrorDetails({ error: cause });
            if (isLocalResourceErrorClass(nativeError.errorClass)) {
              this.dispose(
                new SecureSessionError(
                  SecureSessionFailure.ProtocolViolation,
                  'Local resource failure during secure-channel handshake',
                  cause instanceof SecureChannelError
                    ? cause
                    : new SecureChannelError(
                        'Local resource failure during secure-channel handshake',
                        SecureChannelFailureCode.LocalResourceFailure,
                        { cause, nativeError }
                      ),
                  SecureChannelFailureCode.LocalResourceFailure,
                  SecureChannelPhase.Handshake
                )
              );
              return;
            }
            this.dispose(
              new SecureSessionError(
                SecureSessionFailure.IdentityRejected,
                'Could not verify the pinned daemon identity',
                cause,
                SecureChannelFailureCode.IdentityRejected,
                SecureChannelPhase.Handshake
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
          SecureChannelFailureCode.UnexpectedHandshakeFrame,
          SecureChannelPhase.Handshake
        );
      }
      const parsed = EncryptedRecordSchema.safeParse(json);
      if (!parsed.success) {
        throw new SecureSessionError(
          SecureSessionFailure.ProtocolViolation,
          'Invalid secure-channel record',
          parsed.error,
          SecureChannelFailureCode.InvalidRecordSchema,
          SecureChannelPhase.Record
        );
      }
      const payload = state.channel.open(parsed.data);
      this.receivedRecords += 1;
      this.recordPayloadSizes({
        direction: SecureChannelDirection.Inbound,
        messageBytes: payload.message.byteLength,
        recordBytes: frame.data.byteLength,
      });
      return payload;
    } catch (cause) {
      const error =
        cause instanceof SecureSessionError
          ? cause
          : new SecureSessionError(
              SecureSessionFailure.ProtocolViolation,
              'Invalid secure-channel frame',
              cause,
              cause instanceof SecureChannelError ? cause.code : undefined,
              phase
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
  send(payload: Uint8Array, final?: boolean, method?: string): void {
    const isFinal = final ?? false;
    if (this.state.kind !== SecureSessionStateKind.Ready) {
      throw this.state.kind === SecureSessionStateKind.Closed
        ? this.state.error
        : new SecureSessionError(
            SecureSessionFailure.ProtocolViolation,
            'Secure channel is not established',
            undefined,
            SecureChannelFailureCode.NotReady,
            SecureChannelPhase.Handshake
          );
    }
    let bytes: Uint8Array;
    try {
      bytes = new TextEncoder().encode(
        JSON.stringify(this.state.channel.seal(payload, isFinal))
      );
    } catch (cause) {
      const wrappedCause =
        cause instanceof SecureChannelError
          ? cause
          : (() => {
              const nativeError = buildNativeErrorDetails({
                error: cause,
                recordSizeBytes: payload.byteLength,
              });
              const code = isLocalResourceErrorClass(nativeError.errorClass)
                ? SecureChannelFailureCode.LocalResourceFailure
                : SecureChannelFailureCode.InternalFailure;
              return new SecureChannelError(
                'Failed to encode secure-channel record',
                code,
                { cause, nativeError }
              );
            })();
      const error = new SecureSessionError(
        SecureSessionFailure.ProtocolViolation,
        'Failed to seal secure-channel record',
        wrappedCause,
        wrappedCause.code,
        SecureChannelPhase.Record
      );
      const warning = this.terminate(
        error,
        SecureChannelOperation.Send,
        payload.byteLength
      );
      if (warning) logWarn(getSecureChannelObservability(), warning);
      throw error;
    }
    try {
      this.options.sendBinary(bytes);
      this.sentRecords += 1;
      this.recordPayloadSizes({
        direction: SecureChannelDirection.Outbound,
        messageBytes: payload.byteLength,
        recordBytes: bytes.byteLength,
        method,
      });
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
        try {
          this.destroyHandshake(previous.handshake);
        } catch (cleanupCause) {
          const cleanupError = classifySecureChannelNativeError(cleanupCause);
          logWarn(
            getSecureChannelObservability(),
            this.recordCleanupFailure({
              cleanupError,
              state: previous.kind,
              phase,
              operation,
            })
          );
        }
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
        try {
          previous.channel.destroy();
        } catch (cleanupCause) {
          const cleanupError = classifySecureChannelNativeError(cleanupCause);
          logWarn(
            getSecureChannelObservability(),
            this.recordCleanupFailure({
              cleanupError,
              state: previous.kind,
              phase,
              operation,
              skipCounter: failure.cleanupError !== undefined,
            })
          );
        }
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
    const observability = getSecureChannelObservability();
    const attributes = {
      outcome,
      source: SecureChannelSide.Client,
      machineConnectionType: this.options.context.transport,
      protocolVersion: String(SECURE_CHANNEL_VERSION),
      ...(this.options.attemptId ? { attemptId: this.options.attemptId } : {}),
    };
    recordDroidMetric(observability, {
      name: Metric.DAEMON_SECURE_CHANNEL_HANDSHAKE_OUTCOME_COUNT,
      kind: 'counter',
      value: 1,
      unit: '1',
      attributes,
    });
    if (this.handshakeStartedAt !== undefined) {
      const durationMs = Math.round(
        Math.max(0, monotonicNowMs() - this.handshakeStartedAt)
      );
      this.handshakeStartedAt = undefined;
      recordDroidMetric(observability, {
        name: Metric.DAEMON_SECURE_CHANNEL_HANDSHAKE_DURATION_MS,
        kind: 'histogram',
        value: durationMs,
        unit: 'ms',
        attributes,
      });
    }
  }

  private recordPayloadSizes(params: {
    direction: SecureChannelDirection;
    messageBytes: number;
    recordBytes: number;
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
    const observability = getSecureChannelObservability();
    const baseAttributes = {
      direction: params.direction,
      source: SecureChannelSide.Client,
      machineConnectionType: this.options.context.transport,
      protocolVersion: String(SECURE_CHANNEL_VERSION),
      kind: sample.kind,
      count: 1,
      ...(this.options.attemptId ? { attemptId: this.options.attemptId } : {}),
      ...(params.method ? { method: params.method } : {}),
    };
    recordDroidMetric(observability, {
      name: Metric.DAEMON_SECURE_CHANNEL_MESSAGE_SIZE_BYTES,
      kind: 'histogram',
      value: params.messageBytes,
      unit: '1',
      attributes: {
        ...baseAttributes,
        bucket: bucketSecureChannelSize(params.messageBytes),
      },
    });
    recordDroidMetric(observability, {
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

  private recordFailure(
    error: SecureSessionError,
    state: SecureSessionStateKind,
    operation: SecureChannelOperation,
    size?: number
  ): DroidLogInput {
    const { context, connectionId, attemptId } = this.options;
    const observability = getSecureChannelObservability();
    const phase =
      state === SecureSessionStateKind.Ready
        ? SecureChannelPhase.Record
        : SecureChannelPhase.Handshake;
    // Prefer the full inbound wire-frame byte length when available so receive
    // failures bucket identically to successful record histograms; retain
    // outbound crypto size semantics on send.
    const sizeBucket =
      operation === SecureChannelOperation.Receive
        ? size !== undefined
          ? bucketSecureChannelSize(size)
          : error.nativeError?.recordSizeBucket
        : (error.nativeError?.recordSizeBucket ??
          (size !== undefined ? bucketSecureChannelSize(size) : undefined));
    const labels = {
      failureReason: error.code,
      phase,
      source: SecureChannelSide.Client,
      machineConnectionType: context.transport,
      protocolVersion: String(SECURE_CHANNEL_VERSION),
      ...(attemptId ? { attemptId } : {}),
      ...(error.nativeError ? { errorType: error.nativeError.errorClass } : {}),
      ...(sizeBucket ? { bucket: sizeBucket } : {}),
    };
    recordDroidMetric(observability, {
      name: Metric.DAEMON_SECURE_CHANNEL_FAILURE_COUNT,
      kind: 'counter',
      value: 1,
      unit: '1',
      attributes: labels,
    });
    if (error.cleanupError) {
      logWarn(
        observability,
        this.recordCleanupFailure({
          cleanupError: error.cleanupError,
          state,
          phase,
          operation,
        })
      );
    }
    return {
      level: 'warn',
      name: Metric.DAEMON_SECURE_CHANNEL_FAILURE_COUNT,
      message: '[WebSocketDaemonTransport] Secure frame failed',
      attributes: {
        ...labels,
        reason: error.failure,
        errorName: error.nativeError?.errorName ?? error.name,
        operation,
        state,
        connectionId,
        ...(context.transport === SecureChannelTransport.Relay
          ? { computerId: context.computerId, clientId: context.clientId }
          : {}),
        processedCount: this.receivedRecords,
        count: this.sentRecords,
        size,
        ...(error.nativeError?.heapBeforeBytes !== undefined
          ? { originalSize: error.nativeError.heapBeforeBytes }
          : {}),
        ...(error.nativeError?.heapAfterBytes !== undefined
          ? { finalSize: error.nativeError.heapAfterBytes }
          : {}),
      },
    };
  }

  private recordCleanupFailure(params: {
    cleanupError: SecureChannelCleanupErrorDetails;
    state: SecureSessionStateKind;
    phase: SecureChannelPhase;
    operation: SecureChannelOperation;
    skipCounter?: boolean;
  }): DroidLogInput {
    const { context, connectionId, attemptId } = this.options;
    const labels = {
      failureReason: SecureChannelFailureCode.CleanupFailed,
      errorType: params.cleanupError.errorClass,
      phase: params.phase,
      source: SecureChannelSide.Client,
      machineConnectionType: context.transport,
      protocolVersion: String(SECURE_CHANNEL_VERSION),
      ...(attemptId ? { attemptId } : {}),
    };
    if (!params.skipCounter) {
      recordDroidMetric(getSecureChannelObservability(), {
        name: Metric.DAEMON_SECURE_CHANNEL_FAILURE_COUNT,
        kind: 'counter',
        value: 1,
        unit: '1',
        attributes: labels,
      });
    }
    return {
      level: 'warn',
      name: Metric.DAEMON_SECURE_CHANNEL_FAILURE_COUNT,
      message: '[WebSocketDaemonTransport] Secure channel cleanup failed',
      attributes: {
        ...labels,
        errorName: params.cleanupError.errorName,
        operation: params.operation,
        state: params.state,
        connectionId,
        ...(context.transport === SecureChannelTransport.Relay
          ? { computerId: context.computerId, clientId: context.clientId }
          : {}),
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
    let keys: SessionKeys;
    try {
      keys = await completeClientHandshake({
        state: handshake.state,
        hello,
      });
    } catch (cause) {
      if (cause instanceof SecureSessionError) {
        throw cause;
      }
      const nativeError =
        cause instanceof SecureChannelError && cause.nativeError
          ? cause.nativeError
          : buildNativeErrorDetails({ error: cause });
      if (
        isLocalResourceErrorClass(nativeError.errorClass) ||
        (cause instanceof SecureChannelError &&
          (cause.code === SecureChannelFailureCode.LocalResourceFailure ||
            cause.code === SecureChannelFailureCode.InitializationFailed ||
            (cause.code === SecureChannelFailureCode.InternalFailure &&
              cause.nativeError !== undefined)))
      ) {
        const failureCode =
          cause instanceof SecureChannelError &&
          cause.code !== SecureChannelFailureCode.InternalFailure
            ? cause.code
            : isLocalResourceErrorClass(nativeError.errorClass)
              ? SecureChannelFailureCode.LocalResourceFailure
              : SecureChannelFailureCode.InternalFailure;
        throw new SecureSessionError(
          SecureSessionFailure.ProtocolViolation,
          'Local resource failure during secure-channel handshake',
          cause instanceof SecureChannelError
            ? cause
            : new SecureChannelError(
                'Local resource failure during secure-channel handshake',
                failureCode,
                { cause, nativeError }
              ),
          failureCode,
          SecureChannelPhase.Handshake
        );
      }
      throw new SecureSessionError(
        SecureSessionFailure.IdentityRejected,
        'Could not verify the pinned daemon identity',
        cause,
        SecureChannelFailureCode.IdentityRejected,
        SecureChannelPhase.Handshake
      );
    }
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
      const nativeError =
        cause instanceof SecureChannelError && cause.nativeError
          ? cause.nativeError
          : buildNativeErrorDetails({ error: cause });
      const failureCode = isLocalResourceErrorClass(nativeError.errorClass)
        ? SecureChannelFailureCode.LocalResourceFailure
        : SecureChannelFailureCode.InitializationFailed;
      throw new SecureSessionError(
        SecureSessionFailure.ProtocolViolation,
        'Failed to initialize secure-channel records',
        cause instanceof SecureChannelError
          ? cause
          : new SecureChannelError(
              'Failed to initialize secure-channel records',
              failureCode,
              { cause, nativeError }
            ),
        failureCode,
        SecureChannelPhase.Handshake
      );
    }
    if (!this.isCurrent(lifecycle)) {
      try {
        channel.destroy();
      } catch (cleanupCause) {
        logWarn(
          getSecureChannelObservability(),
          this.recordCleanupFailure({
            cleanupError: classifySecureChannelNativeError(cleanupCause),
            state: SecureSessionStateKind.CreatingChannel,
            phase: SecureChannelPhase.Handshake,
            operation: SecureChannelOperation.Negotiate,
          })
        );
      }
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
