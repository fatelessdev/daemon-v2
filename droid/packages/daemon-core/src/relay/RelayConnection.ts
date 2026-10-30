import {
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_PING_TIMEOUT_MS,
  RelayControlType,
  RelayEnvelopeType,
  RelayFrameType,
  RelayPingSchema,
  RelayPongSchema,
} from '@factory/common/relay';
import { RelayCloseCode } from '@factory/common/shared';
import {
  RelayAuthErrorCode,
  RelayFailureDisposition,
  relayFailureDisposition,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  ChannelFailure,
  TransportFrameType,
  type TransportFrame,
} from '@factory/droid-sdk-core/transport-protocol';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { OtelTracing, SpanAttribute, SpanName } from '@factory/logging/tracing';
import { assertNever } from '@factory/utils/errors';
import { nextRetryDelay, retry } from '@factory/utils/function';
import { decodeEnvelope, encodeEnvelope } from '@factory/utils/relay';

import {
  RELAY_DRAIN_RECONNECT_SPREAD_MS,
  RELAY_RECONNECT_BACKOFF,
  RELAY_STARTUP_BACKOFF,
  RESUME_DETECTION_GAP_MS,
  RESUME_PROBE_TIMEOUT_MS,
} from './constants';
import {
  RelayAdmissionError,
  RelayConnectionClosedError,
  RelayCredentialUnavailableError,
} from './errors';
import { RelayServerTransport } from './relay-server-transport';
import { DESKTOP_TUNNEL_PORTS } from '../desktop/constants';
import { UnauthedDaemonConnection } from '../server/unauthed-daemon-connection';
import { ServerChannel } from '../transport-protocol/ServerChannel';
import { MonotonicClock } from '../utils/monotonic-clock';

import type {
  RelayChannelCloseIntent,
  RelayConnectionConfig,
  RelayTransport,
} from './types';
import type { AuthGateConnection } from '../server/types';
import type { TraceContextMeta } from '@factory/droid-sdk-core/protocol/shared';
import type { Context, Span } from '@opentelemetry/api';
import type { Socket } from 'bun';

/** Maps a channel failure to the relay close code sent for its client. */
function relayCloseCodeForFailure(
  failure: ChannelFailure | undefined
): RelayCloseCode | undefined {
  if (failure === undefined) return undefined;
  switch (failure) {
    case ChannelFailure.ProtocolViolation:
      // Older relays reject unknown codes by closing the shared computer
      // socket; Unauthorized is already supported by those versions.
      return RelayCloseCode.Unauthorized;
    default:
      return assertNever(failure);
  }
}

/** Reads a failed handshake through the table every relay peer shares. */
function initialConnectDisposition(error: unknown): RelayFailureDisposition {
  if (error instanceof RelayCredentialUnavailableError) {
    return RelayFailureDisposition.Terminal;
  }
  if (error instanceof RelayAdmissionError) {
    return relayFailureDisposition({
      authError: { code: error.code, retryable: error.retryable },
    });
  }
  if (error instanceof RelayConnectionClosedError) {
    return relayFailureDisposition({ closeCode: error.closeCode });
  }
  // Socket timeouts, transport errors, and anything else the relay never
  // answered.
  return RelayFailureDisposition.Retry;
}

/**
 * The relay's own wait when it rate-limited the handshake. Any attempt inside
 * that window is a guaranteed rejection that still costs the relay a whoami
 * and an ownership call.
 */
function relayRetryAfterMs(error: unknown): number | undefined {
  return error instanceof RelayAdmissionError ? error.retryAfterMs : undefined;
}

// A reboot can outpace the relay's detection of the previous socket's loss.
// Retry admission without changing epochs or displacing a live incumbent.
const INITIAL_ADMISSION_CONFLICT_RETRY_MS = 15_000;
const INITIAL_ADMISSION_CONFLICT_RETRY_DELAY_MS = 500;
const MAX_PENDING_TUNNEL_FRAMES = 256;
const MAX_PENDING_TUNNEL_BYTES = 1024 * 1024;

/**
 * Grace period after a successful reconnect during which the relay may
 * re-announce existing clients (self-flap). Clients not re-announced
 * within this window are closed — the relay treated the reconnect as a
 * new session, so their auth state is stale.
 */
const REANNOUNCE_GRACE_MS = 2_000;

/**
 * Absolute upper bound on how long preserved client connections are held
 * while the transport is down. Cleanup normally runs
 * {@link REANNOUNCE_GRACE_MS} after a successful reconnect, but during a
 * prolonged relay outage no reconnect ever succeeds, so this cap ensures
 * connections in {@link RelayConnection.pendingReannounce} don't linger
 * indefinitely. By the time it fires, browser clients have long since
 * dropped their own relay sockets, so nothing recoverable is lost.
 */
const MAX_DISCONNECTED_HOLD_MS = 60_000;

interface RelayClientConnection {
  channel: ServerChannel;
  gate: AuthGateConnection;
  transport: RelayServerTransport;
}

interface PendingTunnelConnection {
  port: number;
  frames: Buffer[];
  byteLength: number;
  closed: boolean;
}

interface ClientFrameParams {
  clientId: string;
  frameType: RelayFrameType;
  data: string;
  spanContext: Context;
}

interface TunnelClientFrameParams {
  clientId: string;
  frameType: RelayFrameType;
  data: string;
}

/**
 * Maintains a persistent outbound WebSocket to the relay server and
 * multiplexes N remote clients onto the daemon's auth + RPC pipeline.
 *
 * Each relay clientId maps to a logical daemon connection. The web client
 * sends `daemon.authenticate` as its first JSON-RPC message, identical to
 * direct WebSocket and IPC connections.
 *
 * Reconnects to the relay with exponential backoff on disconnection.
 */
export class RelayConnection {
  private readonly config: RelayConnectionConfig;

  private readonly transport: RelayTransport;

  private readonly clientConnections = new Map<string, RelayClientConnection>();

  private readonly tunnelConnections = new Map<string, Socket>();

  private readonly pendingTunnelConnections = new Map<
    string,
    PendingTunnelConnection
  >();

  /** Pending and live desktop tunnels, whose traffic is not user activity. */
  private readonly desktopTunnelClientIds = new Set<string>();

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private pingTimer: ReturnType<typeof setInterval> | null = null;

  private lastPongAt = 0;

  private lastPingTickAt = 0;

  /**
   * When the current resume probe started, or null when none is running. A
   * pong received at or after this time proves the socket is still live.
   */
  private resumeProbeStartedAt: number | null = null;

  /** Skips the backoff delay for the next scheduled reconnect. */
  private reconnectImmediately = false;

  /** Backoff reconnects scheduled since the last successful connect. */
  private reconnectAttempts = 0;

  private stopped = false;

  /** Ends the first connect, attempt in flight included, when stopped. */
  private startupAbort: AbortController | null = null;

  /**
   * ClientIds that existed when the transport last closed. On reconnect,
   * the relay may re-announce them (self-flap) — those are removed from
   * this set so their auth state is preserved. Any remaining after the
   * grace period are orphaned (relay treated the reconnect as a new
   * session) and are closed. Only JSON-RPC clients are preserved; tunnel
   * connections are torn down on transport close (see
   * {@link handleTransportClose}).
   */
  private readonly pendingReannounce = new Set<string>();

  /**
   * Secure clients whose channel was discarded on transport loss. The relay
   * still holds their sockets and may re-announce them, but their next sealed
   * record cannot open a fresh channel, which would fail as a protocol
   * violation (`Unauthorized`, a non-retryable sign-in error for clients).
   * A re-announcement instead drops them with a retryable close code.
   */
  private readonly discardedSecureClients = new Set<string>();

  private reannounceGraceTimer: ReturnType<typeof setTimeout> | null = null;

  private disconnectedHoldTimer: ReturnType<typeof setTimeout> | null = null;

  private connectInProgress = false;

  /**
   * True while `start()` is retrying the first connect. Suppresses
   * reconnect-on-close scheduling so a synchronous close fired by
   * `transport.close()` after a failed initial attempt doesn't race a
   * parallel reconnect timer in alongside the explicit retry loop.
   */
  private inInitialConnect = false;

  private readonly activityClock = new MonotonicClock();

  /**
   * Stable identity for this RelayConnection instance. Reconnects from the
   * same process reuse the same epoch (connection generation, not a timestamp)
   * so the relay can treat them as benign self-flaps; a restarted daemon gets
   * a new epoch, which the relay treats as a competing connection and resolves
   * deterministically.
   */
  private readonly connectionEpoch = crypto.randomUUID();

  /**
   * Tracks whether the very first relay handshake has succeeded. The
   * first connect must surface failures synchronously so `daemon.start()`
   * (and therefore systemd's `Type=notify` readiness signal) reflects
   * actual relay registration. Subsequent reconnects continue to retry
   * silently with backoff so mid-session relay outages don't crash the
   * daemon.
   */
  private hasConnectedOnce = false;

  constructor(config: RelayConnectionConfig, transport: RelayTransport) {
    this.config = config;
    this.transport = transport;
  }

  get url(): string {
    return this.config.relayUrl;
  }

  get isConnected(): boolean {
    return this.transport.isConnected;
  }

  get clientCount(): number {
    return this.clientConnections.size;
  }

  get tunnelClientCount(): number {
    return this.tunnelConnections.size;
  }

  /**
   * Timestamp of last relay activity, excluding desktop tunnel traffic.
   * Viewers report user input over RPC; RFB protocol traffic is not input.
   */
  getLastActivityAt(): number {
    return this.activityClock.now();
  }

  /**
   * Connects to the relay. Transient failures (DNS hiccups, a relay deploy
   * mid-flight, slow sandbox network bring-up, a browned-out backend behind
   * the relay) are retried until the relay admits the computer, gives a
   * verdict no retry can change, or `signal` aborts; the rejection then
   * carries the relay's last answer. Once connected, reconnects run in the
   * background.
   */
  async start({ signal }: { signal?: AbortSignal } = {}): Promise<void> {
    this.stopped = false;
    this.transport.onMessage((data) => this.handleEnvelope(data));
    this.transport.onClose((code, reason) =>
      this.handleTransportClose(code, reason)
    );
    this.transport.onError((error) =>
      RelayConnection.handleTransportError(error)
    );
    const startupAbort = new AbortController();
    this.startupAbort = startupAbort;
    const startupSignal = signal
      ? AbortSignal.any([startupAbort.signal, signal])
      : startupAbort.signal;
    this.inInitialConnect = true;
    const conflictDeadlineAt = Date.now() + INITIAL_ADMISSION_CONFLICT_RETRY_MS;
    let attempts = 0;
    let lastFailure: unknown;
    const connectOnce = async (): Promise<void> => {
      attempts += 1;
      try {
        await this.connect(startupSignal);
        if (this.stopped) {
          throw new MetaError('Relay startup stopped before connecting');
        }
        if (!this.isConnected) {
          throw new MetaError('Relay disconnected before startup completed');
        }
      } catch (error) {
        // An aborted attempt says nothing about the relay.
        if (!startupSignal.aborted) lastFailure = error;
        throw error;
      }
    };
    const logRetry = (reason: string) => (error: unknown) => {
      logWarn('[Relay] Initial connect attempt failed, retrying', {
        attempt: attempts,
        reason,
        cause: error,
      });
    };
    // A lingering incumbent clears within seconds or not at all, so it is
    // polled at a fixed interval for a bounded window of its own.
    const connectPastConflict = retry(connectOnce, {
      retries: Infinity,
      delay: INITIAL_ADMISSION_CONFLICT_RETRY_DELAY_MS,
      isRetryableError: (error) =>
        !startupSignal.aborted &&
        initialConnectDisposition(error) ===
          RelayFailureDisposition.BoundedRetry &&
        Date.now() < conflictDeadlineAt,
      onRetry: logRetry('admission_conflict'),
      logRetryWarnings: false,
      signal: startupSignal,
    });
    try {
      await retry(connectPastConflict, {
        ...RELAY_STARTUP_BACKOFF,
        retries: Infinity,
        getRetryAfter: relayRetryAfterMs,
        isRetryableError: (error) =>
          !startupSignal.aborted &&
          initialConnectDisposition(error) === RelayFailureDisposition.Retry,
        onRetry: logRetry('connection_failure'),
        logRetryWarnings: false,
        signal: startupSignal,
      })();
      if (attempts > 1) {
        logInfo('[Relay] Initial connect recovered after retries', {
          attempt: attempts,
        });
      }
    } catch (error) {
      // An abort ends the retries with a bare AbortError, which says less
      // than the relay's last answer.
      let failure: unknown = error;
      if (this.stopped) {
        failure = new MetaError('Relay startup stopped before connecting', {
          cause: lastFailure,
        });
      } else if (startupSignal.aborted) {
        failure =
          lastFailure ??
          new MetaError('Relay did not answer before the deadline');
      }
      // Prevent a delayed close callback from reviving failed startup after
      // the caller has rejected readiness and begun cleaning up the daemon.
      this.stop();
      throw failure;
    } finally {
      this.inInitialConnect = false;
      this.startupAbort = null;
    }
  }

  /**
   * @param closeCode reported to each client; see {@link RelayCloseCode}.
   * Omit it when the daemon is not going away, such as tearing this
   * connection down to replace it, so clients are not told it is stopping.
   */
  stop(closeCode?: RelayCloseCode): void {
    this.stopped = true;
    this.startupAbort?.abort();
    this.clearPingTimer();
    this.clearReannounceGraceTimer();
    this.pendingReannounce.clear();
    this.clearReconnectTimer();
    this.closeAll(closeCode);
    this.transport.close();
    logInfo('[Relay] Connection stopped', { code: closeCode });
  }

  /**
   * Tear down all relay client and tunnel connections (e.g. on relay disconnect).
   *
   * Call before closing the transport: once it is gone the relay can no longer
   * be told why, and falls back to `ComputerDisconnected`.
   */
  closeAll(closeCode?: RelayCloseCode): void {
    this.clearReannounceGraceTimer();
    this.clearDisconnectedHoldTimer();
    this.pendingReannounce.clear();
    this.discardedSecureClients.clear();

    for (const clientId of Array.from(this.clientConnections.keys())) {
      this.closeClientConnection(clientId, {
        code: closeCode,
        reason: 'relay disconnected',
        notifyRelay: closeCode !== undefined,
      });
    }

    this.closeAllTunnelConnections();
  }

  /** End every live and pending tunnel TCP connection. */
  private closeAllTunnelConnections(): void {
    for (const clientId of this.tunnelConnections.keys()) {
      this.closeTunnelConnection(clientId, false);
      logInfo('[Relay] Closed tunnel connection', { clientId });
    }

    for (const clientId of this.pendingTunnelConnections.keys()) {
      this.closeTunnelConnection(clientId, false);
      logInfo('[Relay] Closed pending tunnel connection', { clientId });
    }
    this.desktopTunnelClientIds.clear();
  }

  // -- Transport lifecycle --------------------------------------------------

  /**
   * @param signal abandons the attempt, socket included. Only the first
   * connect passes one.
   */
  private connect(signal?: AbortSignal): Promise<void> {
    if (this.connectInProgress) {
      return Promise.resolve();
    }

    this.connectInProgress = true;
    return OtelTracing.trace(SpanName.DAEMON_RELAY_CONNECT, async (span) => {
      const isInitialConnect = !this.hasConnectedOnce;
      const connectStartedAt = Date.now();
      try {
        // Re-resolve the credential on every connect attempt (including
        // reconnects) so refreshable JWTs don't get stuck on an expired
        // snapshot captured at daemon boot.
        const credentialStartedAt = Date.now();
        const credential = await this.config.resolveCredential();
        const credentialMs = Date.now() - credentialStartedAt;
        // stop() may have been called while we awaited the resolver; bail
        // before touching the transport so shutdown stays terminal.
        if (this.stopped) return;
        if (credential === null) {
          throw new RelayCredentialUnavailableError();
        }

        const timings = await this.transport.connect(
          this.url,
          credential,
          this.connectionEpoch,
          signal
        );
        // stop() races with transport.connect(): if the socket opened after
        // stop() set `stopped = true` (and its transport.close() saw no ws
        // yet), close the freshly opened connection and skip timer setup.
        if (this.stopped) {
          this.transport.close();
          return;
        }

        this.hasConnectedOnce = true;
        this.reconnectAttempts = 0;
        this.reconnectImmediately = false;
        this.clearReconnectTimer();
        this.startPingTimer();
        // The shorter post-reconnect grace window supersedes the absolute
        // disconnected-hold cap.
        this.clearDisconnectedHoldTimer();
        this.startReannounceGraceTimer();

        // Attribute the structural daemon.start() floor to a specific
        // phase: credential refresh vs socket bring-up vs auth probe vs
        // the relay.authenticate handshake.
        const totalMs = Date.now() - connectStartedAt;
        span.setAttributes({
          [SpanAttribute.FACTORY_RELAY_COMPUTER_ID]: this.config.computerId,
          [SpanAttribute.FACTORY_RELAY_CONNECT_IS_INITIAL]: isInitialConnect,
          [SpanAttribute.FACTORY_RELAY_CONNECT_CREDENTIAL_MS]: credentialMs,
          [SpanAttribute.FACTORY_RELAY_CONNECT_SOCKET_MS]: timings.socketOpenMs,
          [SpanAttribute.FACTORY_RELAY_CONNECT_PROBE_MS]: timings.probeMs,
          [SpanAttribute.FACTORY_RELAY_CONNECT_HANDSHAKE_MS]:
            timings.handshakeMs,
          [SpanAttribute.FACTORY_RELAY_CONNECT_TOTAL_MS]: totalMs,
        });
        // Per-substep durations (credential/socket/probe/handshake) are
        // stamped as `factory.relay.connect.*_ms` span attributes above;
        // the log carries only the aggregate so its metadata stays flat.
        logInfo('[Relay] Connect timing', {
          computerId: this.config.computerId,
          url: this.url,
          durationMs: totalMs,
          isInitial: isInitialConnect,
        });

        logInfo('[Relay] Connected', { url: this.url });
        this.config.onStatusChange?.();
      } catch (error) {
        if (!this.hasConnectedOnce) {
          // Including admission conflicts: start() owns bounded retries and
          // must reject instead of letting an unregistered daemon report ready.
          this.transport.close();
          throw error;
        }
        if (
          error instanceof RelayAdmissionError &&
          error.code === RelayAuthErrorCode.ComputerAlreadyConnected
        ) {
          this.enterDuplicateState(RelayCloseCode.DuplicateComputerConflict);
          return;
        }
        logException(error, '[Relay] Connection failed');
        this.scheduleReconnect({ error });
      } finally {
        this.connectInProgress = false;
      }
    });
  }

  private handleTransportClose(code: number, reason: string): void {
    this.clearPingTimer();
    this.clearReannounceGraceTimer();

    logWarn('[Relay] Disconnected', { code, reason });

    if (this.stopped) return;
    if (
      code === RelayCloseCode.DuplicateComputer ||
      code === RelayCloseCode.DuplicateComputerConflict
    ) {
      // Before the first admission, a rejected handshake owns the retry.
      // Same-epoch replacement and established ownership conflicts stay terminal.
      if (
        code === RelayCloseCode.DuplicateComputerConflict &&
        this.inInitialConnect &&
        !this.hasConnectedOnce
      ) {
        return;
      }
      this.enterDuplicateState(code);
      return;
    }

    // Record existing JSON-RPC client IDs so we can detect relay
    // re-announcement on reconnect. If the relay re-announces a client
    // (self-flap), we preserve its auth state. If not (new session or
    // the relay already processed the close), we close it after a grace
    // period.
    for (const [clientId, { channel }] of Array.from(this.clientConnections)) {
      this.pendingReannounce.add(clientId);
      // The channel owns its loss policy. Terminal notifications remove the
      // registration and pending re-announcement together.
      channel.handleTransportLoss();
      if (!this.clientConnections.has(clientId)) {
        this.discardedSecureClients.add(clientId);
        // Keeps the re-announce and hold timers responsible for expiry.
        this.pendingReannounce.add(clientId);
      }
    }
    this.startDisconnectedHoldTimer();

    // Tunnel connections carry raw TCP with no message framing: bytes
    // read from the local socket while the transport is down are dropped,
    // and client->daemon frames sent to the relay in the same window are
    // lost, so a preserved tunnel would resume with a silent hole in the
    // byte stream. End them now so both ends get a clean EOF and
    // reconnect. The relay mirrors this by closing tunnel clients instead
    // of re-announcing them on a self-flap reconnect.
    this.closeAllTunnelConnections();

    if (!this.stopped && !this.inInitialConnect) {
      this.config.onStatusChange?.();
      this.scheduleReconnect({
        spreadMs:
          code === RelayCloseCode.RelayShuttingDown
            ? RELAY_DRAIN_RECONNECT_SPREAD_MS
            : 0,
      });
    }
  }

  private static handleTransportError(error: Error): void {
    logWarn('[Relay] Transport error', { errorMessage: error.message });
  }

  private enterDuplicateState(
    code:
      | RelayCloseCode.DuplicateComputer
      | RelayCloseCode.DuplicateComputerConflict
  ): void {
    this.stopped = true;
    this.clearPingTimer();
    this.clearReannounceGraceTimer();
    this.clearReconnectTimer();
    // No close code: both entry points are reached after the relay has already
    // closed the agent socket, so it can no longer be told why.
    this.closeAll();
    this.transport.close();
    logWarn(
      code === RelayCloseCode.DuplicateComputer
        ? '[Relay] Connection superseded by same-epoch owner'
        : '[Relay] Computer already has another connected daemon'
    );
    this.config.onStatusChange?.();
  }

  /**
   * @param error the failed reconnect attempt, whose relay retry-after hint
   * (rate limiting) raises the delay: any attempt inside that window is a
   * guaranteed rejection.
   * @param spreadMs spreads the attempt uniformly over at least this window.
   */
  private scheduleReconnect({
    error,
    spreadMs = 0,
  }: { error?: unknown; spreadMs?: number } = {}): void {
    if (this.stopped || this.reconnectTimer) return;

    const immediate = this.reconnectImmediately;
    this.reconnectImmediately = false;
    let delay = 0;
    if (!immediate) {
      delay = Math.max(
        nextRetryDelay(
          { ...RELAY_RECONNECT_BACKOFF, getRetryAfter: relayRetryAfterMs },
          error,
          this.reconnectAttempts
        ) ?? RELAY_RECONNECT_BACKOFF.maxDelay,
        Math.random() * spreadMs
      );
      this.reconnectAttempts += 1;
    }

    logInfo('[Relay] Scheduling reconnect', { delay });
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      await this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  // -- Ping / pong -----------------------------------------------------------

  private startPingTimer(): void {
    this.clearPingTimer();
    this.lastPongAt = Date.now();
    this.lastPingTickAt = this.lastPongAt;
    this.resumeProbeStartedAt = null;

    this.pingTimer = setInterval(() => {
      const now = Date.now();
      const tickGapMs = now - this.lastPingTickAt;
      this.lastPingTickAt = now;
      if (
        tickGapMs >= RESUME_DETECTION_GAP_MS &&
        this.resumeProbeStartedAt === null
      ) {
        // The process was frozen or the clock jumped. Pongs processed before
        // this tick may have been buffered before a pause, so only a pong to
        // a ping sent from here on shows the socket is live.
        logWarn('[Relay] Heartbeat ran late, probing connection', {
          durationMs: tickGapMs,
        });
        this.resumeProbeStartedAt = now;
      }
      if (
        this.resumeProbeStartedAt !== null &&
        this.lastPongAt >= this.resumeProbeStartedAt
      ) {
        this.resumeProbeStartedAt = null;
      }
      if (this.resumeProbeStartedAt !== null) {
        // While probing, the stale lastPongAt must not trigger the regular
        // pong timeout, which would reconnect with backoff.
        if (now - this.resumeProbeStartedAt >= RESUME_PROBE_TIMEOUT_MS) {
          logWarn('[Relay] No pong after late heartbeat, reconnecting now');
          this.clearPingTimer();
          this.reconnectImmediately = true;
          this.transport.close();
          return;
        }
      } else if (now - this.lastPongAt > DEFAULT_PING_TIMEOUT_MS) {
        logWarn('[Relay] Pong timeout, closing connection');
        this.clearPingTimer();
        this.transport.close();
        return;
      }
      try {
        this.transport.send(JSON.stringify({ type: RelayControlType.Ping }));
      } catch (error) {
        logException(error, '[Relay] Failed to send ping, closing connection');
        this.clearPingTimer();
        this.transport.close();
      }
    }, DEFAULT_PING_INTERVAL_MS);
  }

  private clearPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  // -- Re-announcement grace period ------------------------------------------

  /**
   * Start a grace period after a successful reconnect. If the relay
   * re-announces clients (self-flap), they are removed from
   * {@link pendingReannounce} as their `ClientConnected`/`TunnelClientConnected`
   * envelopes arrive. When the grace period expires, any remaining entries
   * are closed — the relay treated the reconnect as a new session, so their
   * auth state is stale.
   */
  private startReannounceGraceTimer(): void {
    this.clearReannounceGraceTimer();
    if (this.pendingReannounce.size === 0) return;
    this.reannounceGraceTimer = setTimeout(() => {
      this.reannounceGraceTimer = null;
      const orphaned = this.pendingReannounce.size;
      this.closeOrphanedConnections();
      if (orphaned > 0) {
        logInfo('[Relay] Closed orphaned connections after re-announce grace', {
          count: orphaned,
        });
      }
    }, REANNOUNCE_GRACE_MS);
  }

  private clearReannounceGraceTimer(): void {
    if (this.reannounceGraceTimer) {
      clearTimeout(this.reannounceGraceTimer);
      this.reannounceGraceTimer = null;
    }
  }

  /**
   * Start the absolute hold cap after a transport close. If no reconnect
   * succeeds within {@link MAX_DISCONNECTED_HOLD_MS} (prolonged relay
   * outage), the preserved connections are closed — reconnect attempts
   * continue, but there is no longer anything to re-announce. A
   * successful reconnect clears this timer and hands cleanup to the
   * shorter re-announce grace window.
   */
  private startDisconnectedHoldTimer(): void {
    if (this.disconnectedHoldTimer || this.pendingReannounce.size === 0) {
      return;
    }
    this.disconnectedHoldTimer = setTimeout(() => {
      this.disconnectedHoldTimer = null;
      const orphaned = this.pendingReannounce.size;
      this.closeOrphanedConnections();
      if (orphaned > 0) {
        logInfo('[Relay] Closed preserved connections after disconnect cap', {
          count: orphaned,
        });
      }
    }, MAX_DISCONNECTED_HOLD_MS);
  }

  private clearDisconnectedHoldTimer(): void {
    if (this.disconnectedHoldTimer) {
      clearTimeout(this.disconnectedHoldTimer);
      this.disconnectedHoldTimer = null;
    }
  }

  /**
   * Close all client connections still in {@link pendingReannounce}.
   * These were not re-announced by the relay within the grace period,
   * meaning the relay treated the reconnect as a new session (or the
   * daemon never reconnected). Their auth state and associated CLI
   * sessions are cleaned up via {@link closeClientConnection}.
   */
  private closeOrphanedConnections(): void {
    for (const clientId of this.pendingReannounce) {
      if (this.clientConnections.has(clientId)) {
        this.closeClientConnection(clientId, {
          code: RelayCloseCode.ClientOrphaned,
          reason: 'relay did not re-announce after reconnect',
          notifyRelay: true,
        });
      }
    }
    this.pendingReannounce.clear();
    this.discardedSecureClients.clear();
  }

  // -- Envelope multiplexing ------------------------------------------------

  private handleEnvelope(raw: string): void {
    // Intercept relay.pong before envelope decoding (it's not a valid envelope).
    // Pong frames are not counted as activity to avoid keeping idle computers alive.
    if (raw.includes(RelayControlType.Pong)) {
      try {
        if (RelayPongSchema.safeParse(JSON.parse(raw)).success) {
          this.lastPongAt = Date.now();
          return;
        }
      } catch (err) {
        // Not JSON -- fall through to normal envelope decoding
        logWarn('[Relay] Failed to parse pong message', { cause: err });
      }
    }

    // Answer relay-initiated pings. Not counted as activity,
    // same as pong above.
    if (raw.includes(RelayControlType.Ping)) {
      let isPing = false;
      try {
        isPing = RelayPingSchema.safeParse(JSON.parse(raw)).success;
      } catch (err) {
        // Not JSON -- fall through to normal envelope decoding
        logWarn('[Relay] Failed to parse ping message', { cause: err });
      }
      if (isPing) {
        try {
          this.transport.send(JSON.stringify({ type: RelayControlType.Pong }));
        } catch (error) {
          logException(
            error,
            '[Relay] Failed to send pong, closing connection'
          );
          this.transport.close();
        }
        return;
      }
    }

    let envelope;
    try {
      envelope = decodeEnvelope(raw);
    } catch (error) {
      logException(error, '[Relay] Failed to decode envelope');
      return;
    }

    // Opening, streaming, and reconnecting a desktop tunnel are all
    // background work. Only explicit input RPCs should renew its activity.
    const isDesktopTunnel =
      envelope.type === RelayEnvelopeType.TunnelClientConnected
        ? DESKTOP_TUNNEL_PORTS.has(envelope.port)
        : (envelope.type === RelayEnvelopeType.TunnelClientFrame ||
            envelope.type === RelayEnvelopeType.TunnelClientDisconnected) &&
          this.desktopTunnelClientIds.has(envelope.clientId);
    // Late frames need no retained desktop ID once the tunnel has closed.
    const isClosedTunnel =
      (envelope.type === RelayEnvelopeType.TunnelClientFrame ||
        envelope.type === RelayEnvelopeType.TunnelClientDisconnected) &&
      !this.tunnelConnections.has(envelope.clientId) &&
      !this.pendingTunnelConnections.has(envelope.clientId);
    if (!isDesktopTunnel && !isClosedTunnel) {
      this.activityClock.update();
    }

    switch (envelope.type) {
      case RelayEnvelopeType.ClientConnected:
        this.traceRelayForward(envelope, false, () =>
          this.handleClientConnected(envelope.clientId)
        );
        break;
      case RelayEnvelopeType.ClientDisconnected:
        this.traceRelayForward(envelope, false, () =>
          this.handleClientDisconnected(envelope.clientId)
        );
        break;
      case RelayEnvelopeType.ClientFrame:
        this.traceRelayForward(envelope, false, (_span, spanContext) => {
          void this.handleClientFrame({
            clientId: envelope.clientId,
            frameType: envelope.frameType,
            data: envelope.data,
            spanContext,
          });
        });
        break;
      case RelayEnvelopeType.TunnelClientFrame:
        this.traceRelayForward(envelope, true, () =>
          this.handleTunnelClientFrame({
            clientId: envelope.clientId,
            frameType: envelope.frameType,
            data: envelope.data,
          })
        );
        break;
      case RelayEnvelopeType.TunnelClientConnected:
        this.traceRelayForward(envelope, true, () => {
          void this.handleTunnelClientConnected(
            envelope.clientId,
            envelope.port
          );
        });
        break;
      case RelayEnvelopeType.TunnelClientDisconnected:
        this.traceRelayForward(envelope, true, () =>
          this.handleTunnelClientDisconnected(envelope.clientId)
        );
        break;
      default:
        break;
    }
  }

  private traceRelayForward<T>(
    envelope: {
      clientId: string;
      _meta?: TraceContextMeta;
    },
    isTunnel: boolean,
    fn: (span: Span, spanContext: Context) => T
  ): T {
    return OtelTracing.trace(SpanName.RELAY_FORWARD, fn, {
      parentContext: OtelTracing.extractContext(envelope._meta),
      attributes: {
        [SpanAttribute.FACTORY_RELAY_DIRECTION]: 'client_to_daemon',
        [SpanAttribute.FACTORY_RELAY_CLIENT_ID]: envelope.clientId,
        [SpanAttribute.FACTORY_RELAY_COMPUTER_ID]: this.config.computerId,
        [SpanAttribute.FACTORY_RELAY_TUNNEL]: isTunnel,
      },
    });
  }

  private handleClientConnected(clientId: string): void {
    // The relay re-announced this client after a self-flap reconnect.
    // Remove from pending set so its auth state is preserved.
    this.pendingReannounce.delete(clientId);

    if (this.discardedSecureClients.delete(clientId)) {
      this.sendClientDisconnect(clientId, RelayCloseCode.ClientOrphaned);
      logInfo('[Relay] Dropped re-announced secure client', { clientId });
      return;
    }

    if (this.clientConnections.has(clientId)) {
      logWarn('[Relay] Duplicate clientId (re-announced, preserving)', {
        clientId,
      });
      return;
    }

    const sendFrame = (frame: TransportFrame) => {
      OtelTracing.trace(
        SpanName.RELAY_FORWARD,
        (_span, spanContext) => {
          const envelope = encodeEnvelope({
            type: RelayEnvelopeType.ClientFrame,
            clientId,
            frameType:
              frame.type === TransportFrameType.Binary
                ? RelayFrameType.Binary
                : RelayFrameType.Text,
            data:
              frame.type === TransportFrameType.Binary
                ? Buffer.from(frame.data).toString('base64')
                : frame.data,
            _meta: OtelTracing.injectContext({}, spanContext),
          });
          // Deliberate tradeoff: frames emitted while the transport is
          // down are dropped, so a preserved (re-announced) client may
          // miss daemon->client responses or events from the reconnect
          // window. The client protocol bounds this: DaemonClient
          // enforces per-request timeouts, so a dropped response
          // surfaces as a timed-out request the frontend retries or
          // resolves via its session-reload path rather than hanging.
          if (!this.transport.isConnected) return;
          this.transport.send(envelope);
        },
        {
          attributes: {
            [SpanAttribute.FACTORY_RELAY_DIRECTION]: 'daemon_to_client',
            [SpanAttribute.FACTORY_RELAY_CLIENT_ID]: clientId,
            [SpanAttribute.FACTORY_RELAY_COMPUTER_ID]: this.config.computerId,
            [SpanAttribute.FACTORY_RELAY_TUNNEL]: false,
          },
        }
      );
    };

    const channel = new ServerChannel({
      sendFrame,
      identity: this.config.computerIdentity,
      context: {
        transport: 'relay',
        purpose: 'rpc',
        computerId: this.config.computerId,
        clientId,
      },
      onClose: (intent) => {
        // The channel invalidates and disposes before this one owner cleanup.
        const entry = this.clientConnections.get(clientId);
        if (entry?.channel !== channel) return;
        this.clientConnections.delete(clientId);
        this.pendingReannounce.delete(clientId);
        if (intent.notifyPeer) {
          this.sendClientDisconnect(
            clientId,
            relayCloseCodeForFailure(intent.failure)
          );
        }
        this.config.connectionHandler.handleClose(entry.gate);
        logInfo('[Relay] Closed client connection', {
          clientId,
          reason: intent.reason,
          code: intent.failure,
        });
      },
    });
    const transport = new RelayServerTransport(channel, clientId);
    // This auth-gate identity must survive every live duplicate/re-announcement:
    // DaemonConnectionHandler keys authentication state by the gate object.
    const gate = new UnauthedDaemonConnection(transport);
    this.clientConnections.set(clientId, { channel, gate, transport });
    logInfo('[Relay] Client connected (daemon relay)', { clientId });
  }

  /** Ask the relay to drop a client, carrying why. */
  private sendClientDisconnect(
    clientId: string,
    closeCode?: RelayCloseCode,
    type:
      | RelayEnvelopeType.ClientDisconnected
      | RelayEnvelopeType.TunnelClientDisconnected = RelayEnvelopeType.ClientDisconnected
  ): void {
    if (!this.transport.isConnected) return;
    try {
      this.transport.send(
        encodeEnvelope({
          type,
          clientId,
          ...(closeCode === undefined ? {} : { closeCode }),
        })
      );
    } catch (error) {
      logException(error, '[Relay] Failed to send client disconnect', {
        clientId,
      });
    }
  }

  private handleClientDisconnected(clientId: string): void {
    if (!this.clientConnections.has(clientId)) {
      logWarn('[Relay] Disconnect for unknown clientId', { clientId });
      return;
    }
    this.closeClientConnection(clientId, {
      reason: 'client disconnected',
      notifyRelay: false,
    });
    logInfo('[Relay] Client disconnected (daemon relay)', { clientId });
  }

  private closeClientConnection(
    clientId: string,
    intent: RelayChannelCloseIntent
  ): void {
    const entry = this.clientConnections.get(clientId);
    if (!entry) return;
    try {
      if (intent.notifyRelay) this.sendClientDisconnect(clientId, intent.code);
    } finally {
      entry.channel.close({ reason: intent.reason, notifyPeer: false });
    }
  }

  // -- Tunnel lifecycle -------------------------------------------------------

  private async handleTunnelClientConnected(
    clientId: string,
    port: number
  ): Promise<void> {
    if (
      this.tunnelConnections.has(clientId) ||
      this.pendingTunnelConnections.has(clientId)
    ) {
      logWarn('[Relay] Duplicate tunnel clientId, ignoring', { clientId });
      return;
    }
    if (DESKTOP_TUNNEL_PORTS.has(port)) {
      this.desktopTunnelClientIds.add(clientId);
    }

    const pending: PendingTunnelConnection = {
      port,
      frames: [],
      byteLength: 0,
      closed: false,
    };
    this.pendingTunnelConnections.set(clientId, pending);
    let tunnelSocket: Socket | undefined;
    const isCurrentTunnel = () =>
      this.pendingTunnelConnections.get(clientId) === pending ||
      (tunnelSocket !== undefined &&
        this.tunnelConnections.get(clientId) === tunnelSocket);
    const closeTunnel = () => {
      // A late callback must not close a replacement using the same clientId.
      if (!isCurrentTunnel()) return;
      this.closeTunnelConnection(clientId, true);
    };

    try {
      const socket = await Bun.connect({
        hostname: 'localhost',
        port,
        socket: {
          data: (_socket, data) => {
            if (!isCurrentTunnel()) return;
            const envelope = encodeEnvelope({
              type: RelayEnvelopeType.TunnelClientFrame,
              clientId,
              frameType: RelayFrameType.Binary,
              data: Buffer.from(data).toString('base64'),
            });
            // Transport close ends tunnel sockets synchronously, but Bun
            // may still deliver buffered reads before the end() lands;
            // those bytes have no destination and are dropped.
            if (!this.transport.isConnected) return;
            this.transport.send(envelope);
          },
          close: () => {
            closeTunnel();
            logInfo('[Relay] Tunnel TCP closed', { clientId, port });
          },
          error: (_socket, error) => {
            logException(error, '[Relay] Tunnel TCP error', {
              clientId,
              port,
            });
            closeTunnel();
          },
        },
      });
      tunnelSocket = socket;

      if (
        pending.closed ||
        this.pendingTunnelConnections.get(clientId) !== pending
      ) {
        socket.end();
        return;
      }

      this.pendingTunnelConnections.delete(clientId);
      this.tunnelConnections.set(clientId, socket);
      for (const frame of pending.frames) {
        socket.write(frame);
      }
      // Socket callbacks keep `pending` alive for identity checks, so drop
      // the already-forwarded payload.
      pending.frames = [];
      pending.byteLength = 0;
      logInfo('[Relay] Tunnel opened', { clientId, port });
    } catch (error) {
      closeTunnel();
      logException(error, '[Relay] Failed to connect tunnel to port', {
        port,
        clientId,
      });
    }
  }

  private handleTunnelClientDisconnected(clientId: string): void {
    if (!this.closeTunnelConnection(clientId, false)) {
      logWarn('[Relay] Tunnel disconnect for unknown clientId', { clientId });
      return;
    }
    logInfo('[Relay] Daemon tunnel client disconnected', { clientId });
  }

  private closeTunnelConnection(
    clientId: string,
    notifyRelay: boolean
  ): boolean {
    const socket = this.tunnelConnections.get(clientId);
    const pending = this.pendingTunnelConnections.get(clientId);
    if (!socket && !pending) return false;

    // Release ownership before end(), which can synchronously report close.
    this.tunnelConnections.delete(clientId);
    this.pendingTunnelConnections.delete(clientId);
    this.desktopTunnelClientIds.delete(clientId);
    if (pending) {
      pending.closed = true;
      pending.frames = [];
      pending.byteLength = 0;
    }
    if (notifyRelay) {
      this.sendClientDisconnect(
        clientId,
        undefined,
        RelayEnvelopeType.TunnelClientDisconnected
      );
    }
    socket?.end();
    return true;
  }

  // -- Client frame routing --------------------------------------------------

  private async handleClientFrame(params: ClientFrameParams): Promise<void> {
    const { clientId } = params;
    const connection = this.clientConnections.get(clientId);
    if (!connection) {
      logWarn('[Relay] Frame for unknown clientId (daemon relay)', {
        clientId,
      });
      return;
    }
    const frame: TransportFrame =
      params.frameType === RelayFrameType.Binary
        ? {
            type: TransportFrameType.Binary,
            data: Buffer.from(params.data, 'base64'),
          }
        : { type: TransportFrameType.Text, data: params.data };
    try {
      const payload = await connection.channel.receiveFrame(frame);
      // Close may win after synchronous decoding but before this continuation.
      if (payload === undefined || !connection.channel.isOpen()) return;
      await this.config.connectionHandler.handleMessage(
        connection.gate,
        connection.transport.receive(payload, params.spanContext)
      );
    } catch (error) {
      logException(error, '[Relay] Client frame processing failed');
    }
  }

  private handleTunnelClientFrame(params: TunnelClientFrameParams): void {
    const { clientId, frameType, data } = params;
    const buffer =
      frameType === RelayFrameType.Binary
        ? Buffer.from(data, 'base64')
        : Buffer.from(data);

    const tunnelSocket = this.tunnelConnections.get(clientId);
    if (tunnelSocket) {
      tunnelSocket.write(buffer);
      return;
    }

    const pending = this.pendingTunnelConnections.get(clientId);
    if (pending) {
      const nextFrameCount = pending.frames.length + 1;
      const nextByteLength = pending.byteLength + buffer.byteLength;
      if (
        nextFrameCount > MAX_PENDING_TUNNEL_FRAMES ||
        nextByteLength > MAX_PENDING_TUNNEL_BYTES
      ) {
        logWarn('[Relay] Pending tunnel frame buffer exceeded limit', {
          clientId,
          count: nextFrameCount,
          length: nextByteLength,
          port: pending.port,
        });
        this.closeTunnelConnection(clientId, true);
        return;
      }
      pending.frames.push(buffer);
      pending.byteLength = nextByteLength;
      return;
    }

    logWarn('[Relay] Tunnel frame for unknown clientId (daemon relay)', {
      clientId,
    });
  }
}
