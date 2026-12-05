import { WebSocketCloseCode } from '@factory/droid-sdk-core/protocol/shared';

import {
  DaemonClient,
  getDaemonClientStallWatchSnapshot,
  hasDaemonClientWatchedPendingRequests,
  onDaemonClientWatchedRequestChange,
  sendDaemonClientProbe,
} from '../DaemonClient';
import { logWarn } from '../deps';
import {
  JsonRpcRequestError as DaemonClientJsonRpcRequestError,
  RequestTimeoutError,
} from '../errors';
import { DaemonClientTransportKind } from '../transports/enums';
import { isConnectionLossError } from './connection-failure';
import {
  DEFAULT_LIVENESS_PROBE_TIMEOUT_MS,
  STALL_WATCH_PROBE_TIMEOUT_MS,
  STALL_WATCH_SILENCE_MS,
} from './constants';

import type { IDaemonClient, WatchedPendingRequestSnapshot } from '../types';
import type { LivenessProbeState } from './types';

type LivenessCheckResult = 'alive' | 'dead' | 'not_connected';

interface ActiveLivenessProbe {
  generation: number;
  promise: Promise<LivenessCheckResult>;
  tightenDeadline: (nextDeadlineMs: number, nowMs: number) => void;
  resolveAlive: () => void;
  resolveDead: () => void;
  resolveNotConnected: () => void;
}

interface ConnectionLivenessMonitorOptions {
  daemonClient: IDaemonClient;
  machineId: string;
  getSharedSessionId?: () => string | undefined;
  isUsable: () => boolean;
  isManuallyDisconnected: () => boolean;
  getConnectionGeneration: () => number;
  getConnectionId: () => string | undefined;
  onHeartbeatTimeout: () => void;
  onFallbackClose: (code: number, reason: string) => void;
}

async function runProbeRpc({
  daemonClient,
  machineId,
  sharedSessionId,
  state,
  timeoutMs,
  fallbackOnMethodNotFound,
  signal,
}: {
  daemonClient: IDaemonClient;
  machineId: string;
  sharedSessionId?: string;
  state?: LivenessProbeState;
  timeoutMs: number;
  fallbackOnMethodNotFound: boolean;
  signal?: AbortSignal;
}): Promise<void> {
  // A member connection may not call the relay or catalog probes below, so
  // it reads one display-projected message of its own session instead.
  // `display: true` omits large attachment payloads while remaining
  // member-authorized and compatible with older daemons; skipping the
  // pre-request session load keeps an unloaded session from holding the probe
  // behind a much longer load timeout.
  if (sharedSessionId) {
    await sendDaemonClientProbe(daemonClient, {
      kind: 'session_messages',
      sessionId: sharedSessionId,
      timeoutMs,
      signal,
    });
    return;
  }

  if (!state?.usesLegacyConnectionProbe) {
    try {
      await sendDaemonClientProbe(daemonClient, {
        kind: 'relay_status',
        timeoutMs,
        signal,
      });
      return;
    } catch (error) {
      if (
        error instanceof DaemonClientJsonRpcRequestError &&
        error.isRelayCapabilityUnavailable
      ) {
        return;
      }
      if (
        !fallbackOnMethodNotFound ||
        !DaemonClient.isUnsupportedMethodFailure(error)
      ) {
        throw error;
      }
      logWarn(
        '[Daemon] Daemon relay status unavailable; using legacy connection probe',
        { machineId }
      );
      if (state) {
        state.usesLegacyConnectionProbe = true;
      }
    }
  }

  await sendDaemonClientProbe(daemonClient, {
    kind: 'list_opened_sessions',
    timeoutMs,
    signal,
  });
}

/**
 * Probes `daemonClient` with one lightweight RPC and resolves if the probe
 * succeeds or any inbound frame arrives before a timeout. Excludes the probe
 * RPC from stall-watch accounting so a probe never arms or extends stall
 * detection.
 */
export async function probeDaemonClientConnection({
  daemonClient,
  machineId,
  sharedSessionId,
  state,
  timeoutMs = DEFAULT_LIVENESS_PROBE_TIMEOUT_MS,
  fallbackOnMethodNotFound = true,
  signal,
}: {
  daemonClient: IDaemonClient;
  machineId: string;
  sharedSessionId?: string;
  state?: LivenessProbeState;
  timeoutMs?: number;
  fallbackOnMethodNotFound?: boolean;
  signal?: AbortSignal;
}): Promise<void> {
  const framesBeforeProbe = daemonClient.getInboundFrameCount?.();
  try {
    await runProbeRpc({
      daemonClient,
      machineId,
      sharedSessionId,
      state,
      timeoutMs,
      fallbackOnMethodNotFound,
      signal,
    });
  } catch (error) {
    if (
      error instanceof RequestTimeoutError &&
      daemonClient.getInboundFrameCount?.() !== framesBeforeProbe
    ) {
      return;
    }
    throw error;
  }
}

/**
 * Owns per-connection liveness probing, concurrent probe coalescing with
 * monotonic deadline tightening, fallback-close suppression for clients
 * without `abortConnection`, and WebSocket stall-watch timer management.
 */
export class ConnectionLivenessMonitor {
  private readonly daemonClient: IDaemonClient;

  private readonly machineId: string;

  private readonly getSharedSessionId: (() => string | undefined) | undefined;

  private readonly isUsable: () => boolean;

  private readonly isManuallyDisconnected: () => boolean;

  private readonly getConnectionGeneration: () => number;

  private readonly getConnectionId: () => string | undefined;

  private readonly onHeartbeatTimeout: () => void;

  private readonly onFallbackClose: (code: number, reason: string) => void;

  /** Active liveness probe for the current connection generation; shared across concurrent callers. */
  private activeLivenessProbe: ActiveLivenessProbe | undefined;

  /** One-shot stall-watch timer armed while a watched request waits on a WebSocket connection. */
  private stallWatchTimer:
    | {
        timer: ReturnType<typeof setTimeout>;
        generation: number;
      }
    | undefined;

  /** Last epoch ms a liveness check proved the current connection alive. */
  private lastLivenessAliveAt: number | undefined;

  /**
   * Tracks a synthetic fallback close on an injected client without
   * `abortConnection`, so its eventual async transport close cannot duplicate
   * `Disconnected` or invalidate a replacement connection.
   */
  private pendingFallbackClose: { openedReplacement: boolean } | undefined;

  private unsubscribeWatchedRequests: (() => void) | undefined;

  private destroyed = false;

  constructor(options: ConnectionLivenessMonitorOptions) {
    this.daemonClient = options.daemonClient;
    this.machineId = options.machineId;
    this.getSharedSessionId = options.getSharedSessionId;
    this.isUsable = options.isUsable;
    this.isManuallyDisconnected = options.isManuallyDisconnected;
    this.getConnectionGeneration = options.getConnectionGeneration;
    this.getConnectionId = options.getConnectionId;
    this.onHeartbeatTimeout = options.onHeartbeatTimeout;
    this.onFallbackClose = options.onFallbackClose;

    this.unsubscribeWatchedRequests = onDaemonClientWatchedRequestChange(
      this.daemonClient,
      () => this.syncStallWatch()
    );
  }

  private static nowMonotonicMs(): number {
    return typeof performance !== 'undefined' &&
      typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  }

  checkLiveness(options?: {
    timeoutMs?: number;
  }): Promise<LivenessCheckResult> {
    return this.runLivenessCheck(
      options?.timeoutMs ?? DEFAULT_LIVENESS_PROBE_TIMEOUT_MS,
      getDaemonClientStallWatchSnapshot(this.daemonClient)
    );
  }

  onInboundFrame(): void {
    if (
      this.activeLivenessProbe?.generation === this.getConnectionGeneration()
    ) {
      this.activeLivenessProbe.resolveAlive();
    }
  }

  onConnectionOpened(): void {
    if (this.pendingFallbackClose) {
      this.pendingFallbackClose.openedReplacement = true;
    }
  }

  /**
   * Consumes any pending synthetic fallback-close marker and returns `true`
   * when the transport's delayed close event should be suppressed.
   */
  shouldSuppressTransportClose(): boolean {
    if (!this.pendingFallbackClose) {
      return false;
    }
    const pending = this.pendingFallbackClose;
    this.pendingFallbackClose = undefined;
    return !pending.openedReplacement || this.daemonClient.isConnected();
  }

  /**
   * Clears per-connection liveness state and detaches any active probe.
   * Callers must invoke the returned `resolveDead` callback in a `finally`
   * block after emitting disconnect events so waiters observe the disconnect
   * before `checkLiveness` resolves `'dead'`.
   */
  onConnectionClosed(): { resolveDead: () => void } {
    this.clearStallWatchTimer();
    this.lastLivenessAliveAt = undefined;
    const activeProbe = this.activeLivenessProbe;
    this.activeLivenessProbe = undefined;
    return {
      resolveDead: () => {
        activeProbe?.resolveDead();
      },
    };
  }

  onManualDisconnect(): void {
    this.clearStallWatchTimer();
    this.lastLivenessAliveAt = undefined;
    this.pendingFallbackClose = undefined;
    const activeProbe = this.activeLivenessProbe;
    this.activeLivenessProbe = undefined;
    activeProbe?.resolveNotConnected();
  }

  syncStallWatch(): void {
    if (!this.isStallWatchEligible()) {
      this.clearStallWatchTimer();
      return;
    }
    const generation = this.getConnectionGeneration();
    if (
      this.stallWatchTimer &&
      this.stallWatchTimer.generation === generation
    ) {
      if (!hasDaemonClientWatchedPendingRequests(this.daemonClient)) {
        this.clearStallWatchTimer();
      }
      return;
    }
    const snapshot = getDaemonClientStallWatchSnapshot(this.daemonClient);
    if (!snapshot) {
      this.clearStallWatchTimer();
      return;
    }

    const currentFrameCount = this.daemonClient.getInboundFrameCount?.();
    const effectiveSilentSince = Math.max(
      snapshot.silentSince,
      this.lastLivenessAliveAt ?? 0
    );
    const elapsedMs = Math.max(0, Date.now() - effectiveSilentSince);
    const remainingMs = STALL_WATCH_SILENCE_MS - elapsedMs;

    if (remainingMs <= 0) {
      this.clearStallWatchTimer();
      this.runStallWatchProbe(generation, snapshot);
      return;
    }

    this.clearStallWatchTimer();
    const armedFrameCount = currentFrameCount;
    const armedSilentSince = effectiveSilentSince;
    const timer = setTimeout(() => {
      this.onStallWatchTimer(generation, armedFrameCount, armedSilentSince);
    }, remainingMs);
    timer.unref?.();
    this.stallWatchTimer = {
      timer,
      generation,
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.unsubscribeWatchedRequests?.();
    this.unsubscribeWatchedRequests = undefined;
    this.onManualDisconnect();
  }

  private runLivenessCheck(
    rawTimeoutMs: number,
    initialStalledSnapshot?: WatchedPendingRequestSnapshot
  ): Promise<LivenessCheckResult> {
    if (this.destroyed || !this.isUsable()) {
      return Promise.resolve('not_connected');
    }

    const timeoutMs = Number.isFinite(rawTimeoutMs)
      ? Math.max(0, rawTimeoutMs)
      : DEFAULT_LIVENESS_PROBE_TIMEOUT_MS;
    const startedMonotonicMs = ConnectionLivenessMonitor.nowMonotonicMs();
    const requestedDeadlineMs = startedMonotonicMs + timeoutMs;

    const generation = this.getConnectionGeneration();
    if (
      this.activeLivenessProbe &&
      this.activeLivenessProbe.generation === generation
    ) {
      this.activeLivenessProbe.tightenDeadline(
        requestedDeadlineMs,
        startedMonotonicMs
      );
      return this.activeLivenessProbe.promise;
    }

    const framesBeforeProbe = this.daemonClient.getInboundFrameCount?.();
    const probeAbort = new AbortController();

    let settled = false;
    let deadlineMs = requestedDeadlineMs;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveResult!: (result: LivenessCheckResult) => void;
    let probeHandle: ActiveLivenessProbe | undefined;

    const cleanup = (deferAbort: boolean) => {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      if (
        probeHandle !== undefined &&
        this.activeLivenessProbe === probeHandle
      ) {
        this.activeLivenessProbe = undefined;
      }
      if (deferAbort) {
        // Defer abort by a microtask when settling from messageInterceptor so
        // RequestEngine finishes matching this frame if it is the probe reply.
        queueMicrotask(() => probeAbort.abort());
      } else {
        probeAbort.abort();
      }
    };

    const finish = (
      result: LivenessCheckResult,
      { deferAbort = false }: { deferAbort?: boolean } = {}
    ) => {
      if (settled) return;
      settled = true;
      cleanup(deferAbort);
      if (result === 'alive' && this.getConnectionGeneration() === generation) {
        this.lastLivenessAliveAt = Date.now();
        this.syncStallWatch();
      }
      resolveResult(result);
    };

    const closeOnTimeout = () => {
      if (settled) return;
      if (this.destroyed || this.isManuallyDisconnected()) {
        finish('not_connected');
        return;
      }
      if (this.getConnectionGeneration() !== generation) {
        finish('dead');
        return;
      }
      if (
        framesBeforeProbe !== undefined &&
        this.daemonClient.getInboundFrameCount?.() !== framesBeforeProbe
      ) {
        finish('alive');
        return;
      }

      const currentSnapshot = getDaemonClientStallWatchSnapshot(
        this.daemonClient
      );
      const stalled = initialStalledSnapshot ?? currentSnapshot;
      const pendingCount = currentSnapshot?.pendingCount ?? 0;

      logWarn('[Daemon] Liveness check timed out', {
        machineId: this.machineId,
        connectionId: this.getConnectionId(),
        timeout: Math.round(Math.max(0, deadlineMs - startedMonotonicMs)),
        pendingCount,
        ...(stalled && {
          method: stalled.method,
          durationMs: Math.max(0, Date.now() - stalled.sentAt),
        }),
      });

      // Mark settled and detach activeLivenessProbe before aborting so the
      // synchronous handleConnectionClose cannot race with this completion.
      settled = true;
      cleanup(false);
      try {
        this.abortForHeartbeatTimeout(generation);
      } finally {
        resolveResult('dead');
      }
    };

    const scheduleDeadlineTimer = (delayMs: number) => {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
      }
      deadlineTimer = setTimeout(closeOnTimeout, Math.max(0, delayMs));
      deadlineTimer.unref?.();
    };

    const closeOnTransportLoss = () => {
      if (settled) return;
      if (this.destroyed || this.isManuallyDisconnected()) {
        finish('not_connected');
        return;
      }
      if (this.getConnectionGeneration() !== generation) {
        finish('dead');
        return;
      }
      settled = true;
      cleanup(false);
      try {
        this.abortTransportIfStillOpen(
          generation,
          WebSocketCloseCode.ABNORMAL_CLOSURE,
          'Liveness check failed'
        );
      } finally {
        resolveResult('dead');
      }
    };

    const promise = new Promise<LivenessCheckResult>((resolve) => {
      resolveResult = resolve;
    });

    probeHandle = {
      generation,
      promise,
      tightenDeadline: (nextDeadlineMs: number, nowMs: number) => {
        if (settled || nextDeadlineMs >= deadlineMs) return;
        deadlineMs = nextDeadlineMs;
        scheduleDeadlineTimer(deadlineMs - nowMs);
      },
      resolveAlive: () => finish('alive', { deferAbort: true }),
      resolveDead: () => finish('dead'),
      resolveNotConnected: () => finish('not_connected'),
    };
    this.activeLivenessProbe = probeHandle;

    // A stall watch timer is not needed while a liveness probe is active;
    // finish('alive') re-arms it if any application request is still pending.
    this.clearStallWatchTimer();

    scheduleDeadlineTimer(timeoutMs);

    void probeDaemonClientConnection({
      daemonClient: this.daemonClient,
      machineId: this.machineId,
      sharedSessionId: this.getSharedSessionId?.(),
      timeoutMs,
      fallbackOnMethodNotFound: false,
      signal: probeAbort.signal,
    }).then(
      () => {
        if (settled) return;
        if (this.destroyed || this.isManuallyDisconnected()) {
          finish('not_connected');
          return;
        }
        if (this.getConnectionGeneration() !== generation) {
          finish('dead');
          return;
        }
        finish('alive');
      },
      (error: unknown) => {
        if (settled) return;
        if (this.destroyed || this.isManuallyDisconnected()) {
          finish('not_connected');
          return;
        }
        if (this.getConnectionGeneration() !== generation) {
          finish('dead');
          return;
        }
        if (
          framesBeforeProbe !== undefined &&
          this.daemonClient.getInboundFrameCount?.() !== framesBeforeProbe
        ) {
          finish('alive');
          return;
        }
        if (error instanceof RequestTimeoutError) {
          closeOnTimeout();
          return;
        }
        if (error instanceof DaemonClientJsonRpcRequestError) {
          finish('alive');
          return;
        }
        if (isConnectionLossError(error)) {
          closeOnTransportLoss();
        }
        // Local refusal (e.g. admitRequest) or other local failure proves
        // neither liveness nor connection loss; keep deadlineTimer armed so an
        // inbound frame resolves 'alive' while a silent link times out.
      }
    );

    return promise;
  }

  private abortForHeartbeatTimeout(expectedGeneration: number): void {
    if (
      this.destroyed ||
      this.isManuallyDisconnected() ||
      this.getConnectionGeneration() !== expectedGeneration
    ) {
      return;
    }
    this.onHeartbeatTimeout();
    this.abortTransportIfStillOpen(
      expectedGeneration,
      WebSocketCloseCode.ABNORMAL_CLOSURE,
      'Heartbeat timeout'
    );
  }

  private abortTransportIfStillOpen(
    expectedGeneration: number,
    code: number,
    reason: string
  ): void {
    if (this.daemonClient.abortConnection) {
      this.daemonClient.abortConnection(code, reason);
    } else {
      this.daemonClient.disconnect();
    }
    if (
      this.getConnectionGeneration() === expectedGeneration &&
      !this.isManuallyDisconnected() &&
      !this.destroyed
    ) {
      this.pendingFallbackClose = { openedReplacement: false };
      this.onFallbackClose(code, reason);
    }
  }

  private isStallWatchEligible(): boolean {
    return (
      !this.destroyed &&
      !this.isManuallyDisconnected() &&
      this.activeLivenessProbe === undefined &&
      this.isUsable() &&
      this.daemonClient.getTransportKind?.() ===
        DaemonClientTransportKind.WebSocket
    );
  }

  private clearStallWatchTimer(): void {
    if (this.stallWatchTimer) {
      clearTimeout(this.stallWatchTimer.timer);
      this.stallWatchTimer = undefined;
    }
  }

  private onStallWatchTimer(
    expectedGeneration: number,
    armedFrameCount: number | undefined,
    armedSilentSince: number
  ): void {
    this.stallWatchTimer = undefined;
    if (
      this.getConnectionGeneration() !== expectedGeneration ||
      !this.isStallWatchEligible()
    ) {
      return;
    }
    const snapshot = getDaemonClientStallWatchSnapshot(this.daemonClient);
    if (!snapshot) {
      return;
    }
    const currentFrameCount = this.daemonClient.getInboundFrameCount?.();
    const effectiveSilentSince = Math.max(
      snapshot.silentSince,
      this.lastLivenessAliveAt ?? 0
    );
    const silenceElapsed =
      Date.now() - effectiveSilentSince >= STALL_WATCH_SILENCE_MS ||
      (currentFrameCount === armedFrameCount &&
        effectiveSilentSince === armedSilentSince);
    if (!silenceElapsed) {
      this.syncStallWatch();
      return;
    }
    this.runStallWatchProbe(expectedGeneration, snapshot);
  }

  private runStallWatchProbe(
    expectedGeneration: number,
    snapshot: WatchedPendingRequestSnapshot
  ): void {
    if (
      this.getConnectionGeneration() !== expectedGeneration ||
      !this.isStallWatchEligible()
    ) {
      return;
    }
    void this.runLivenessCheck(STALL_WATCH_PROBE_TIMEOUT_MS, snapshot);
  }
}
