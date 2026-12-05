import {
  SecureChannelFailureCode,
  SecureChannelPhase,
} from '@factory/crypto/secure-channel';
import {
  RelayCloseCode,
  WebSocketCloseCode,
} from '@factory/droid-sdk-core/protocol/shared';

import { WebSocketConnectionError } from '../errors';
import { nextRetryDelay } from '../retry';
import { failureReasonFromCloseCode } from '../session/connection-failure';
import { ConnectionFailureReason } from '../session/enums';
import {
  SECURE_LOCAL_BACKOFF_FACTOR,
  SECURE_LOCAL_BACKOFF_INITIAL_MS,
  SECURE_LOCAL_BACKOFF_MAX_MS,
  SECURE_LOCAL_HEALTHY_RESET_MS,
  SECURE_LOCAL_MAX_AUTO_RETRIES,
  SECURE_VIOLATION_MAX_AUTO_RETRIES,
  SECURE_VIOLATION_WINDOW_MS,
} from './constants';
import {
  SecureChannelFailureClass,
  SecureChannelRetryOutcome,
  SecureSessionFailure,
} from './enums';

import type { SecureChannelRetryTrackerHandle } from '../transports/types';
import type { RetrySchedule } from '../types';
import type { SecureSessionError } from './errors';
import type { SecureFailureDecision } from './types';

const SECURE_RETRY_SCHEDULE: RetrySchedule = {
  retries: SECURE_LOCAL_MAX_AUTO_RETRIES,
  delay: SECURE_LOCAL_BACKOFF_INITIAL_MS,
  exponentialBackoff: true,
  backoffFactor: SECURE_LOCAL_BACKOFF_FACTOR,
  jitter: false,
  maxDelay: SECURE_LOCAL_BACKOFF_MAX_MS,
};

/**
 * Exhaustive classification table from {@link SecureChannelFailureCode} to its
 * policy class. `MalformedJson` is phase-dependent (handshake vs record) and
 * handled explicitly in {@link classifySecureChannelFailure}.
 */
const FAILURE_CODE_CLASS: Record<
  Exclude<SecureChannelFailureCode, SecureChannelFailureCode.MalformedJson>,
  SecureChannelFailureClass
> = {
  // Local failures: retryable with backoff, never blocked, never close 4017.
  [SecureChannelFailureCode.LocalResourceFailure]:
    SecureChannelFailureClass.LocalFailure,
  [SecureChannelFailureCode.CleanupFailed]:
    SecureChannelFailureClass.LocalFailure,
  [SecureChannelFailureCode.InternalFailure]:
    SecureChannelFailureClass.LocalFailure,
  [SecureChannelFailureCode.InitializationFailed]:
    SecureChannelFailureClass.LocalFailure,
  [SecureChannelFailureCode.NotReady]: SecureChannelFailureClass.LocalFailure,
  [SecureChannelFailureCode.AlreadyFinalized]:
    SecureChannelFailureClass.LocalFailure,
  [SecureChannelFailureCode.Destroyed]: SecureChannelFailureClass.LocalFailure,

  // Peer or record violations: one fresh-handshake retry, then block (4017).
  [SecureChannelFailureCode.AuthenticationFailed]:
    SecureChannelFailureClass.PeerOrRecordViolation,
  [SecureChannelFailureCode.InvalidRecordSchema]:
    SecureChannelFailureClass.PeerOrRecordViolation,
  [SecureChannelFailureCode.InvalidRecordEncoding]:
    SecureChannelFailureClass.PeerOrRecordViolation,
  [SecureChannelFailureCode.InvalidRecordSize]:
    SecureChannelFailureClass.PeerOrRecordViolation,
  [SecureChannelFailureCode.MissingHeader]:
    SecureChannelFailureClass.PeerOrRecordViolation,
  [SecureChannelFailureCode.DuplicateHeader]:
    SecureChannelFailureClass.PeerOrRecordViolation,
  [SecureChannelFailureCode.ChunkSequenceInvalid]:
    SecureChannelFailureClass.PeerOrRecordViolation,
  [SecureChannelFailureCode.MessageTooLarge]:
    SecureChannelFailureClass.PeerOrRecordViolation,
  [SecureChannelFailureCode.UnexpectedFrame]:
    SecureChannelFailureClass.PeerOrRecordViolation,
  [SecureChannelFailureCode.UnexpectedFinalization]:
    SecureChannelFailureClass.PeerOrRecordViolation,
  // Peer-initiated protocol/tamper close: already terminal on the peer side.
  [SecureChannelFailureCode.PeerRejected]:
    SecureChannelFailureClass.PeerRejected,

  // Handshake failures: retryable with backoff, never blocked, never close 4017.
  [SecureChannelFailureCode.HandshakeTimeout]:
    SecureChannelFailureClass.HandshakeFailure,
  [SecureChannelFailureCode.InvalidHandshakeSchema]:
    SecureChannelFailureClass.HandshakeFailure,
  [SecureChannelFailureCode.UnexpectedHandshakeFrame]:
    SecureChannelFailureClass.HandshakeFailure,

  // Identity: one trusted refresh, then block (existing behavior).
  [SecureChannelFailureCode.IdentityRejected]:
    SecureChannelFailureClass.Identity,

  // Transport: delegated to close-code / connection-loss classification.
  [SecureChannelFailureCode.TransportFailed]:
    SecureChannelFailureClass.Transport,
};

/**
 * Classifies a {@link SecureSessionError} by its structured failure code and
 * optional phase, rather than the coarse {@link SecureSessionFailure} bucket.
 */
export function classifySecureChannelFailure(
  error: SecureSessionError,
  phase?: SecureChannelPhase
): SecureChannelFailureClass {
  if (error.failure === SecureSessionFailure.Cancelled) {
    return SecureChannelFailureClass.Cancelled;
  }
  const effectivePhase = phase ?? error.phase;
  if (error.code === SecureChannelFailureCode.MalformedJson) {
    return effectivePhase === SecureChannelPhase.Handshake
      ? SecureChannelFailureClass.HandshakeFailure
      : SecureChannelFailureClass.PeerOrRecordViolation;
  }
  return FAILURE_CODE_CLASS[error.code];
}

/**
 * Whether a payload decode failure from `decodeDaemonPayload` hit the local
 * inflate-size limit (retryable) rather than a peer encoding error.
 */
export function isInflateLimitError(cause: unknown): boolean {
  return cause instanceof Error && cause.message.includes('inflate limit');
}

/**
 * Compute capped exponential backoff for a 1-based attempt number:
 * 1 s, 2 s, 4 s, 8 s, 16 s, 30 s, 30 s...
 */
export function computeSecureRetryDelayMs(attempt: number): number {
  const attempts = Math.max(0, attempt - 1);
  return (
    nextRetryDelay(
      { ...SECURE_RETRY_SCHEDULE, retries: Number.POSITIVE_INFINITY },
      undefined,
      attempts
    ) ?? SECURE_LOCAL_BACKOFF_MAX_MS
  );
}

/**
 * Per-computer stateful policy tracker for secure-channel failures:
 *
 * - **Local and handshake failures** (`local_resource_failure`, inflate over
 *   limit, `internal_failure`, `handshake_timeout`, etc.): always retryable
 *   (never blocked, never close 4017), sharing one bounded unhealthy-streak
 *   automatic retry cap (6) and exponential backoff (1 s .. 30 s) so
 *   alternating local and handshake failures cannot exceed the cap.
 * - **Peer or record violations**: allows one automatic fresh-handshake retry
 *   per rolling 5-minute window (closing with 1006, not 4017). Another
 *   violation within 5 minutes of the latest violation blocks with
 *   `SecureProtocolViolation` and close code 4017.
 * - **Identity**: non-retryable `SecureIdentityRejected` (after the existing
 *   single trusted refresh in `WebSocketDaemonTransport`), close code 4017.
 *
 * Decisions are memoized per {@link SecureSessionError} instance so calling
 * `recordFailure` from both `failSecureSession` and a rethrow site never
 * double-counts the same failure.
 */
export class SecureChannelRetryTracker implements SecureChannelRetryTrackerHandle {
  private readonly decisions = new WeakMap<
    SecureSessionError,
    SecureFailureDecision
  >();

  private lastViolationAt: number | undefined;

  private violationsInWindow = 0;

  private unhealthyFailureStreak = 0;

  private lastUnhealthyFailureAt: number | undefined;

  private connectedAt: number | undefined;

  private pendingRetryRecoveryPhase: SecureChannelPhase | undefined;

  /**
   * Record that an encrypted handshake completed and the secure channel became
   * usable. Emits `recovered_after_retry` when recovering from a prior
   * handshake-phase failure; record-phase recovery waits until
   * {@link recordRecordOpened} confirms a record opened cleanly. Does NOT clear
   * the 5-minute violation window or immediately zero the backoff streak (the
   * streak resets only after {@link SECURE_LOCAL_HEALTHY_RESET_MS} of actual
   * connected operation).
   */
  recordConnected(): { retryOutcome?: SecureChannelRetryOutcome } {
    this.connectedAt = Date.now();
    if (this.pendingRetryRecoveryPhase === SecureChannelPhase.Handshake) {
      this.pendingRetryRecoveryPhase = undefined;
      return { retryOutcome: SecureChannelRetryOutcome.RecoveredAfterRetry };
    }
    return {};
  }

  /**
   * End the current healthy encrypted interval when the transport closes or
   * tears down so offline time never counts toward
   * {@link SECURE_LOCAL_HEALTHY_RESET_MS}. If the completed connection stayed
   * up for at least that threshold since the last unhealthy failure, reset the
   * unhealthy backoff streak now.
   */
  recordDisconnected(): void {
    const now = Date.now();
    if (this.hasSustainedHealthyConnection(now)) {
      this.unhealthyFailureStreak = 0;
    }
    this.connectedAt = undefined;
  }

  /**
   * Record that an inbound encrypted record opened and decoded cleanly.
   * Completes any pending record-phase recovery by emitting
   * `recovered_after_retry`.
   */
  recordRecordOpened(): { retryOutcome?: SecureChannelRetryOutcome } {
    if (this.pendingRetryRecoveryPhase !== undefined) {
      this.pendingRetryRecoveryPhase = undefined;
      return { retryOutcome: SecureChannelRetryOutcome.RecoveredAfterRetry };
    }
    return {};
  }

  /**
   * Record a peer-initiated protocol/tamper close (wire 4017) so a pending
   * recovery from an earlier retry cannot emit a spurious
   * `recovered_after_retry` on a later session sharing this tracker.
   */
  recordPeerRejected(): void {
    this.pendingRetryRecoveryPhase = undefined;
  }

  /**
   * Clear per-computer retry state when the user explicitly initiates a retry
   * (for example clicking Retry on a blocked failure).
   */
  resetForExplicitRetry(): void {
    this.lastViolationAt = undefined;
    this.violationsInWindow = 0;
    this.unhealthyFailureStreak = 0;
    this.lastUnhealthyFailureAt = undefined;
    this.connectedAt = undefined;
    this.pendingRetryRecoveryPhase = undefined;
  }

  private markPendingRecovery(phase: SecureChannelPhase): void {
    // Never downgrade a pending record-phase recovery to handshake-only if an
    // intermediate reconnect attempt transiently fails during negotiation.
    if (this.pendingRetryRecoveryPhase === SecureChannelPhase.Record) {
      return;
    }
    this.pendingRetryRecoveryPhase = phase;
  }

  /**
   * Classify and record one secure-channel failure, returning its client
   * disposition (reason, close code, and optional auto-reconnect backoff).
   */
  recordFailure(
    error: SecureSessionError,
    context?: { phase?: SecureChannelPhase }
  ): SecureFailureDecision {
    const cached = this.decisions.get(error);
    if (cached) {
      return cached;
    }

    const decision = this.computeDecision(error, context?.phase);
    this.decisions.set(error, decision);
    return decision;
  }

  private hasSustainedHealthyConnection(now: number): boolean {
    if (
      this.connectedAt === undefined ||
      this.lastUnhealthyFailureAt === undefined
    ) {
      return false;
    }
    return (
      this.connectedAt >= this.lastUnhealthyFailureAt &&
      now - this.connectedAt >= SECURE_LOCAL_HEALTHY_RESET_MS
    );
  }

  private recordUnhealthyFailure(
    error: SecureSessionError,
    reason:
      | ConnectionFailureReason.SecureLocalFailure
      | ConnectionFailureReason.SecureHandshakeFailed,
    recoveryPhase: SecureChannelPhase,
    now: number
  ): SecureFailureDecision {
    if (this.hasSustainedHealthyConnection(now)) {
      this.unhealthyFailureStreak = 0;
    }
    this.unhealthyFailureStreak += 1;
    this.lastUnhealthyFailureAt = now;
    const retryDelayMs =
      nextRetryDelay(
        SECURE_RETRY_SCHEDULE,
        error,
        this.unhealthyFailureStreak - 1
      ) ?? undefined;
    if (retryDelayMs !== undefined) {
      this.markPendingRecovery(recoveryPhase);
    }
    return {
      reason,
      closeCode: WebSocketCloseCode.ABNORMAL_CLOSURE,
      ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
    };
  }

  private computeDecision(
    error: SecureSessionError,
    phase?: SecureChannelPhase
  ): SecureFailureDecision {
    const now = Date.now();
    const effectivePhase = phase ?? error.phase;
    const failureClass = classifySecureChannelFailure(error, effectivePhase);

    switch (failureClass) {
      case SecureChannelFailureClass.LocalFailure:
        return this.recordUnhealthyFailure(
          error,
          ConnectionFailureReason.SecureLocalFailure,
          effectivePhase ?? SecureChannelPhase.Record,
          now
        );

      case SecureChannelFailureClass.PeerOrRecordViolation: {
        if (
          this.lastViolationAt === undefined ||
          now - this.lastViolationAt >= SECURE_VIOLATION_WINDOW_MS
        ) {
          this.violationsInWindow = 0;
        }
        this.lastViolationAt = now;
        this.violationsInWindow += 1;

        if (this.violationsInWindow <= SECURE_VIOLATION_MAX_AUTO_RETRIES) {
          this.markPendingRecovery(effectivePhase ?? SecureChannelPhase.Record);
          return {
            reason: ConnectionFailureReason.SecureLocalFailure,
            closeCode: WebSocketCloseCode.ABNORMAL_CLOSURE,
            retryDelayMs: SECURE_LOCAL_BACKOFF_INITIAL_MS,
          };
        }

        this.pendingRetryRecoveryPhase = undefined;
        return {
          reason: ConnectionFailureReason.SecureProtocolViolation,
          closeCode: RelayCloseCode.TamperDetected,
          retryOutcome: SecureChannelRetryOutcome.Blocked,
        };
      }

      case SecureChannelFailureClass.HandshakeFailure:
        return this.recordUnhealthyFailure(
          error,
          ConnectionFailureReason.SecureHandshakeFailed,
          SecureChannelPhase.Handshake,
          now
        );

      case SecureChannelFailureClass.PeerRejected: {
        this.pendingRetryRecoveryPhase = undefined;
        return {
          reason: ConnectionFailureReason.SecureProtocolViolation,
          closeCode: RelayCloseCode.TamperDetected,
          retryOutcome: SecureChannelRetryOutcome.Blocked,
        };
      }

      case SecureChannelFailureClass.Identity: {
        this.pendingRetryRecoveryPhase = undefined;
        return {
          reason: ConnectionFailureReason.SecureIdentityRejected,
          closeCode: RelayCloseCode.TamperDetected,
          retryOutcome: SecureChannelRetryOutcome.Blocked,
        };
      }

      case SecureChannelFailureClass.Transport:
      case SecureChannelFailureClass.Cancelled: {
        const wsCloseCode =
          error.cause instanceof WebSocketConnectionError
            ? error.cause.closeCode
            : undefined;
        const reason =
          failureReasonFromCloseCode(wsCloseCode) ??
          ConnectionFailureReason.ConnectionLost;
        return {
          reason,
          closeCode: wsCloseCode ?? WebSocketCloseCode.ABNORMAL_CLOSURE,
        };
      }

      default: {
        const exhaustive: never = failureClass;
        return exhaustive;
      }
    }
  }
}
