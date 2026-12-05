import {
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_PING_TIMEOUT_MS,
  RelayControlType,
  RelayEnvelopeType,
  RelayComputerFrameSchema,
  RelayFrameType,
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
import { encodeEnvelope } from '@factory/utils/relay';

import { DESKTOP_TUNNEL_PORTS } from '../desktop/constants';
import { isActivityNeutralClientMessage } from '../server/envelope-helpers';
import { UnauthedDaemonConnection } from '../server/unauthed-daemon-connection';
import { ServerChannel } from '../transport-protocol/ServerChannel';
import { MonotonicClock } from '../utils/monotonic-clock';
import {
  MAX_PENDING_TUNNEL_BYTES,
  MAX_TUNNEL_WRITE_BYTES,
  RELAY_DRAIN_RECONNECT_SPREAD_MS,
  RELAY_RECONNECT_BACKOFF,
  RELAY_STARTUP_BACKOFF,
  RESUME_DETECTION_GAP_MS,
  RESUME_PROBE_TIMEOUT_MS,
  TUNNEL_FRAME_BOOKKEEPING_BYTES,
  TUNNEL_LINGER_TIMEOUT_MS,
} from './constants';
import {
  RelayAdmissionError,
  RelayConnectionClosedError,
  RelayCredentialUnavailableError,
} from './errors';
import { RelayServerTransport } from './relay-server-transport';

import type { AuthGateConnection } from '../server/types';
import type {
  RelayChannelCloseIntent,
  RelayConnectionConfig,
  RelayTransport,
} from './types';
import type {
  TraceContextMeta,
  TunnelStreamCloseCode,
} from '@factory/droid-sdk-core/protocol/shared';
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

/**
 * How a closing tunnel finishes its target socket.
 *
 * A finished upload is held, not ended: the kernel holding the last byte is not
 * the target having read it, and a reply that lands on a closed descriptor
 * draws a reset that discards whatever the target has not read. Holding means
 * half-closing once nothing is owed and keeping the socket until the target
 * closes it or the tunnel is released.
 */
type TunnelCloseMode =
  /**
   * The client left without a verdict: browser-proxy closes, CLI shutdown, and
   * every client older than the signal. Bytes still owed after one flush mean
   * the stream may be short, so it is released at once; otherwise it is held
   * like a finished one.
   */
  | 'flush'
  /** The client finished its stream: hold it until every byte is written. */
  | 'linger'
  /**
   * Nobody will wait for this tunnel any longer: the daemon is stopping, the
   * relay link is gone, the target closed, or a held tunnel's deadline passed.
   * Release it: reset if bytes are still owed, else end, which leaves the
   * kernel to deliver what it already holds.
   */
  | 'end'
  /** The client reported its forward failed, or this tunnel overflowed: reset now. */
  | 'reset';

interface PendingTunnelConnection {
  port: number;
  frames: Buffer[];
  /** Sum of `tunnelQueuedBytes` over `frames`, bounded by its budget. */
  chargedBytes: number;
}

/**
 * What one queued write costs its queue: the bytes it carries, or the floor
 * every entry is charged, whichever is larger, so a budget counted this way
 * bounds memory rather than payload and no frame size can claim more room than
 * the budget accounts for.
 */
function tunnelQueuedBytes(buffer: Buffer): number {
  return Math.max(buffer.length, TUNNEL_FRAME_BOOKKEEPING_BYTES);
}

/**
 * The bytes of `buffer` the socket refused, as a copy the queue owns.
 *
 * A `subarray` would be a view into the frame the socket already accepted, so
 * retaining one byte would retain its whole frame while the budget counted a
 * byte. The returned buffer is charged {@link tunnelQueuedBytes} of the
 * remainder, never of the frame it came from.
 */
function refusedBytes(buffer: Buffer, accepted: number): Buffer {
  return accepted > 0 ? Buffer.from(buffer.subarray(accepted)) : buffer;
}

/** One write waiting for the target's receive buffer to make room. */
interface QueuedTunnelWrite {
  bytes: Buffer;
  /**
   * What {@link MAX_TUNNEL_WRITE_BYTES} accounts for this entry. Set when the
   * write is queued and never recomputed, so the budget over-counts as the
   * remainder shrinks and can never under-count the memory it bounds.
   */
  charge: number;
}

/**
 * A live tunnel to the target port, and the bytes the kernel has not taken yet.
 *
 * Bun's `socket.write()` returns the bytes it accepted, not the bytes it
 * buffered: anything beyond the return value is dropped unless the caller keeps
 * it. A target that reads slower than the relay delivers therefore loses the
 * tail of an upload unless the remainder is retained here and replayed from the
 * socket's `drain` handler.
 */
interface TunnelTcpConnection {
  clientId: string;
  socket: Socket;
  /** Unaccepted writes, in order. Empty when the socket has room. */
  pendingWrites: QueuedTunnelWrite[];
  /** Sum of every queued write's `charge`, bounded by `MAX_TUNNEL_WRITE_BYTES`. */
  pendingWriteBytes: number;
  /**
   * Set while this tunnel outlives its client: from the client's departure
   * until the target closes the socket or the tunnel is released. Also what
   * marks it as lingering, for `flushTunnelBytes` and
   * `abandonLingeringTunnel`. Target traffic never touches it, so a target
   * that keeps writing cannot extend the deadline.
   */
  lingerTimer: ReturnType<typeof setTimeout> | null;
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

  private readonly tunnelConnections = new Map<string, TunnelTcpConnection>();

  /**
   * Tunnels whose client is gone but whose target socket is still held, owed
   * bytes or half-closed. They are out of `tunnelConnections`, so no client
   * can address them and no count includes them; this set is what keeps a
   * shutdown from leaving their sockets open.
   */
  private readonly lingeringTunnels = new Set<TunnelTcpConnection>();

  private readonly pendingTunnelConnections = new Map<
    string,
    PendingTunnelConnection
  >();

  /**
   * Dials still in flight whose client already left, each with the close it
   * owes its target once it resolves. The frames parked behind it must still
   * reach that target: they are already paid for, and dropping them hands the
   * target a clean FIN on an upload it never received. Nothing keys these
   * dials by client id, so the relay can announce their id again at once;
   * this map is what lets a teardown reach them.
   */
  private readonly departedDials = new Map<
    PendingTunnelConnection,
    TunnelCloseMode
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
   * verdict no retry can change, or `signal` aborts, which rejects with its
   * reason; {@link stop} rejects the same way. Each failed attempt is logged
   * as it happens. Once connected, reconnects run in the background.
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
    const connectOnce = async (): Promise<void> => {
      attempts += 1;
      await this.connect(startupSignal);
      if (this.stopped) {
        throw new MetaError('Relay startup stopped before connecting');
      }
      if (!this.isConnected) {
        throw new MetaError('Relay disconnected before startup completed');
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
      // Read before stop(), which aborts startupSignal itself.
      const failure: unknown = startupSignal.aborted
        ? startupSignal.reason
        : error;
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
    this.startupAbort?.abort(
      new MetaError('Relay startup stopped before connecting')
    );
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

  /**
   * Settle every tunnel this connection holds, synchronously: shutdown awaits
   * this, so nothing here waits on a FIN, a target, or a dial.
   *
   * Every tunnel is released the way `end` says, whether its client is still
   * there or already left: a linger would outlive the connection that owns it.
   * Running this again changes nothing: the first run empties the live map and
   * the held set, and a dial still in flight keeps the close it recorded.
   */
  private closeAllTunnelConnections(): void {
    // Snapshot the keys: closing deletes from the map under the iterator.
    for (const [clientId] of [...this.tunnelConnections]) {
      this.closeTunnelConnection(clientId, undefined, 'end');
      logInfo('[Relay] Closed tunnel connection', { clientId });
    }

    for (const [clientId] of [...this.pendingTunnelConnections]) {
      this.closeTunnelConnection(clientId, undefined, 'end');
      logInfo('[Relay] Closed pending tunnel connection', { clientId });
    }

    // A dial still in flight settles when it resolves: a recorded reset (an
    // abort or an overflow) stays one, and any other departure is released
    // like every tunnel here rather than held.
    for (const [dial, mode] of this.departedDials) {
      if (mode !== 'reset') this.departedDials.set(dial, 'end');
    }

    // No map holds a lingering tunnel, so the loops above cannot reach it.
    for (const tunnel of [...this.lingeringTunnels]) {
      this.releaseTunnel(tunnel, 'end');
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
    // A socket that died during a VM pause usually reports its close on thaw,
    // before the late-heartbeat probe can time out, sometimes even before the
    // late tick runs. Only the live connection's heartbeat counts, and only
    // once: a failed reconnect has no running timer, and reusing a stale probe
    // or tick would retry a down relay in a tight loop.
    const thawed =
      this.resumeProbeStartedAt !== null ||
      (this.pingTimer !== null &&
        Date.now() - this.lastPingTickAt >= RESUME_DETECTION_GAP_MS);
    this.resumeProbeStartedAt = null;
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
    // byte stream. End them now so both ends see the stream stop and
    // reconnect; a tunnel still owed bytes is reset instead. The relay
    // mirrors this by closing tunnel clients instead of re-announcing them on
    // a self-flap reconnect.
    this.closeAllTunnelConnections();

    if (!this.stopped && !this.inInitialConnect) {
      this.config.onStatusChange?.();
      // The backoff and drain spread pace a relay-wide disconnect. A thawed
      // daemon rarely belongs to one (only a stall that overlapped a drain
      // skips its spread, and such stalls seldom line up across daemons), and
      // the wake that resumed it is waiting on this reconnect.
      if (thawed) this.reconnectImmediately = true;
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
    let frame;
    try {
      frame = RelayComputerFrameSchema.parse(JSON.parse(raw));
    } catch (error) {
      logException(error, '[Relay] Failed to decode envelope');
      return;
    }

    // Relay pongs and pings are not counted as activity, so they do not keep
    // idle computers alive.
    if (frame.type === RelayControlType.Pong) {
      this.lastPongAt = Date.now();
      return;
    }
    if (frame.type === RelayControlType.Ping) {
      try {
        this.transport.send(JSON.stringify({ type: RelayControlType.Pong }));
      } catch (error) {
        logException(error, '[Relay] Failed to send pong, closing connection');
        this.transport.close();
      }
      return;
    }
    const envelope = frame;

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
    // handleClientFrame counts a client frame once decoded, since it may be
    // a presence report.
    if (
      !isDesktopTunnel &&
      !isClosedTunnel &&
      envelope.type !== RelayEnvelopeType.ClientFrame
    ) {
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
          this.handleTunnelClientDisconnected(
            envelope.clientId,
            envelope.closeCode
          )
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
    const gate = new UnauthedDaemonConnection(transport, {
      isExternalClientConnection: true,
    });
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
      chargedBytes: 0,
    };
    this.pendingTunnelConnections.set(clientId, pending);
    let tunnel: TunnelTcpConnection | undefined;
    const isCurrentTunnel = () =>
      this.pendingTunnelConnections.get(clientId) === pending ||
      (tunnel !== undefined && this.tunnelConnections.get(clientId) === tunnel);
    // The client learns from the verdict whether the target's stream ended or
    // broke: a short reply that ends cleanly would look complete to it.
    const closeTunnel = (verdict: TunnelStreamCloseCode) => {
      // A late callback must not close a replacement using the same clientId.
      if (!isCurrentTunnel()) {
        // The one case that legitimately reaches here with a socket: a target
        // that closed or errored while this tunnel was finishing a departed
        // client. The socket is already gone, so only the linger is left.
        if (tunnel !== undefined) this.abandonLingeringTunnel(tunnel);
        return;
      }
      this.closeTunnelConnection(clientId, verdict, 'end');
    };
    const failDial = () => {
      // No socket was produced, so the parked frames have no adopter and can
      // never land: discard them rather than leaving an entry that looks like a
      // duplicate on the next announce. The relay is told, which fails the
      // client's tunnel instead of leaving it waiting on a port that is closed.
      // A client that already left was told then, and its id may be someone
      // else's by now.
      if (this.departedDials.delete(pending)) return;
      this.pendingTunnelConnections.delete(clientId);
      this.desktopTunnelClientIds.delete(clientId);
      this.sendClientDisconnect(
        clientId,
        RelayCloseCode.TunnelStreamAborted,
        RelayEnvelopeType.TunnelClientDisconnected
      );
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
          close: (_socket, error) => {
            closeTunnel(
              error
                ? RelayCloseCode.TunnelStreamAborted
                : RelayCloseCode.TunnelStreamEnded
            );
            logInfo('[Relay] Tunnel TCP closed', { clientId, port });
          },
          error: (_socket, error) => {
            logException(error, '[Relay] Tunnel TCP error', {
              clientId,
              port,
            });
            closeTunnel(RelayCloseCode.TunnelStreamAborted);
          },
          // The target drained its receive buffer: replay what it has not
          // accepted yet. Verified on Bun 1.4.4: `drain` fires after a refused
          // write (including a zero-accept one) and re-arms when the write
          // issued inside `drain` is refused again, but `bun-types` documents
          // none of that. Were it ever to stop firing, the cost is bounded:
          // the queue grows to the retention ceiling and the tunnel closes,
          // so a missed drain cannot hang a connection.
          drain: () => {
            // Live or held, this is where the queue drains, and where a held
            // tunnel half-closes once nothing is owed.
            if (tunnel === undefined) return;
            this.flushTunnelBytes(tunnel);
          },
        },
      });

      const opened: TunnelTcpConnection = {
        clientId,
        socket,
        pendingWrites: [],
        pendingWriteBytes: 0,
        lingerTimer: null,
      };
      tunnel = opened;
      // Frames that arrived before the tunnel opened go through the same
      // backpressure queue as live ones, so a slow target cannot lose them.
      // The replay cannot overflow the retention ceiling: the pre-connect
      // buffer is charged the same way and its budget is smaller than the
      // retention budget, so replaying everything it holds leaves room to
      // spare.
      const parked = pending.frames;
      // Socket callbacks keep `pending` alive for their identity checks, so drop
      // the already-forwarded payload.
      pending.frames = [];
      pending.chargedBytes = 0;
      const departure = this.departedDials.get(pending);
      if (departure !== undefined) {
        // The client left while this dial was in flight, and the relay may
        // have given its id to another client since, so nothing here goes by
        // the id. The parked frames are this tunnel's queue, and the flush
        // that finishes it the way its own client left is their replay.
        this.departedDials.delete(pending);
        for (const bytes of parked) this.enqueueTunnelBytes(opened, bytes);
        this.finishTunnel(opened, departure);
        return;
      }
      this.pendingTunnelConnections.delete(clientId);
      this.tunnelConnections.set(clientId, opened);
      for (const frame of parked) {
        this.writeTunnelBytes(opened, frame);
      }
      // A replay can close the tunnel (a dead socket reports -1), so only
      // report it open while it still is.
      if (this.tunnelConnections.get(clientId) === opened) {
        logInfo('[Relay] Tunnel opened', { clientId, port });
      }
    } catch (error) {
      failDial();
      logException(error, '[Relay] Failed to connect tunnel to port', {
        port,
        clientId,
      });
    }
  }

  private handleTunnelClientDisconnected(
    clientId: string,
    closeCode: RelayCloseCode | undefined
  ): void {
    // The close code is the only evidence: the envelope says nothing else. A
    // client that reported its forward failed gets the target cut, because a
    // short upload must not look complete. No code at all proves nothing
    // either way, so guessing "aborted" there would reset the target on every
    // such departure and discard bytes the kernel had already accepted.
    const mode: TunnelCloseMode =
      closeCode === RelayCloseCode.TunnelStreamEnded
        ? 'linger'
        : closeCode === RelayCloseCode.TunnelStreamAborted
          ? 'reset'
          : 'flush';
    if (!this.closeTunnelConnection(clientId, undefined, mode)) {
      logWarn('[Relay] Tunnel disconnect for unknown clientId', { clientId });
      return;
    }
    logInfo('[Relay] Daemon tunnel client disconnected', {
      clientId,
      reason: mode,
    });
  }

  /**
   * @param relayVerdict tells the relay, and through it the client, how the
   * target's stream ended; unset when the relay is not to be told.
   */
  private closeTunnelConnection(
    clientId: string,
    relayVerdict: TunnelStreamCloseCode | undefined,
    mode: TunnelCloseMode
  ): boolean {
    const tunnel = this.tunnelConnections.get(clientId);
    const pending = this.pendingTunnelConnections.get(clientId);
    if (!tunnel && !pending) return false;

    // Release ownership before end(), which can synchronously report close.
    this.tunnelConnections.delete(clientId);
    this.pendingTunnelConnections.delete(clientId);
    this.desktopTunnelClientIds.delete(clientId);
    if (relayVerdict !== undefined) {
      this.sendClientDisconnect(
        clientId,
        relayVerdict,
        RelayEnvelopeType.TunnelClientDisconnected
      );
    }
    // A dial still in flight is finished by this mode once it resolves.
    if (pending) this.departedDials.set(pending, mode);
    if (tunnel) this.finishTunnel(tunnel, mode);
    return true;
  }

  /**
   * Finishes a tunnel no client addresses any longer, the way its client
   * left: a finished stream is held, and so is a silent departure that owes
   * nothing after one flush; everything else is released.
   */
  private finishTunnel(
    tunnel: TunnelTcpConnection,
    mode: TunnelCloseMode
  ): void {
    if (mode === 'linger' || mode === 'flush') {
      // Lingering before the flush, so the flush half-closes the socket when
      // it empties the queue, whether that is now or on a later drain.
      tunnel.lingerTimer = setTimeout(() => {
        logWarn(
          '[Relay] Tunnel linger deadline passed before the target closed',
          {
            clientId: tunnel.clientId,
            length: tunnel.pendingWriteBytes,
          }
        );
        this.releaseTunnel(tunnel, 'end');
      }, TUNNEL_LINGER_TIMEOUT_MS);
      tunnel.lingerTimer.unref?.();
      this.lingeringTunnels.add(tunnel);
      this.flushTunnelBytes(tunnel);
      // Still owed after the flush a silent client gets: nothing says the
      // stream was complete, so it is not held for the rest.
      if (mode === 'flush' && tunnel.pendingWrites.length > 0) {
        this.releaseTunnel(tunnel, 'end');
      }
      return;
    }

    this.releaseTunnel(tunnel, mode);
  }

  /**
   * Finishes a tunnel nobody will wait for, live or held, after one last flush
   * (under `reset` it saves nothing, but keeps one accounting rule).
   *
   * Bytes still owed, or a tunnel that failed outright, get a reset
   * (`SO_LINGER` 0): a clean `end()` sends FIN, which makes a short stream
   * look complete, so a client that left mid-stall would leave the target's
   * file truncated with no error anywhere. Anything else ends: every byte and
   * the FIN are the kernel's to deliver after the descriptor closes, and a
   * reset would discard what the target has not read yet.
   */
  private releaseTunnel(
    tunnel: TunnelTcpConnection,
    mode: 'end' | 'reset'
  ): void {
    // Stop holding first, so this flush cannot half-close a socket it closes.
    this.abandonLingeringTunnel(tunnel);
    this.flushTunnelBytes(tunnel);
    const owed = tunnel.pendingWrites.length > 0;
    tunnel.pendingWrites = [];
    tunnel.pendingWriteBytes = 0;
    if (owed || mode === 'reset') tunnel.socket.terminate();
    else tunnel.socket.end();
  }

  /** Stops waiting on a lingering tunnel, leaving its socket to the caller. */
  private abandonLingeringTunnel(tunnel: TunnelTcpConnection): void {
    if (tunnel.lingerTimer === null) return;
    this.lingeringTunnels.delete(tunnel);
    clearTimeout(tunnel.lingerTimer);
    tunnel.lingerTimer = null;
  }

  // -- Client frame routing --------------------------------------------------

  private async handleClientFrame(params: ClientFrameParams): Promise<void> {
    const { clientId } = params;
    const connection = this.clientConnections.get(clientId);
    if (!connection) {
      this.activityClock.update();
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
    let message: string | undefined;
    try {
      const payload = await connection.channel.receiveFrame(frame);
      // Close may win after synchronous decoding but before this continuation.
      if (payload !== undefined && connection.channel.isOpen()) {
        message = connection.transport.receive(payload, params.spanContext);
      }
    } catch (error) {
      this.activityClock.update();
      logException(error, '[Relay] Client frame decode failed');
      return;
    }
    // Every client frame but a presence report counts as activity.
    if (message === undefined || !isActivityNeutralClientMessage(message)) {
      this.activityClock.update();
    }
    if (message === undefined) return;
    try {
      await this.config.connectionHandler.handleMessage(
        connection.gate,
        message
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
    // A zero-byte frame is a no-op on the wire. Kept, it would only consume a
    // slot in a budget, and at a queue's head it would stall the flush, which
    // stops on any zero accept.
    if (buffer.length === 0) return;

    const tunnel = this.tunnelConnections.get(clientId);
    if (tunnel) {
      this.writeTunnelBytes(tunnel, buffer);
      return;
    }

    const pending = this.pendingTunnelConnections.get(clientId);
    if (pending) {
      const nextCharge = pending.chargedBytes + tunnelQueuedBytes(buffer);
      if (nextCharge > MAX_PENDING_TUNNEL_BYTES) {
        logWarn('[Relay] Pending tunnel frame buffer exceeded limit', {
          clientId,
          count: pending.frames.length + 1,
          length: nextCharge,
          port: pending.port,
        });
        this.closeTunnelConnection(
          clientId,
          RelayCloseCode.TunnelStreamAborted,
          'reset'
        );
        return;
      }
      pending.frames.push(buffer);
      pending.chargedBytes = nextCharge;
      return;
    }

    logWarn('[Relay] Tunnel frame for unknown clientId (daemon relay)', {
      clientId,
    });
  }

  /**
   * Hands the target as much of `buffer` as its receive buffer takes, keeping
   * the rest queued for {@link flushTunnelBytes}.
   *
   * Bun's `write()` reports accepted bytes, not buffered ones: whatever it does
   * not accept is dropped unless retained here. Once bytes are queued, later
   * frames join the queue rather than overtaking it, so byte order holds.
   */
  private writeTunnelBytes(tunnel: TunnelTcpConnection, buffer: Buffer): void {
    if (tunnel.pendingWriteBytes > 0) {
      this.enqueueTunnelBytes(tunnel, buffer);
      return;
    }

    const accepted = tunnel.socket.write(buffer);
    // Bun reports -1 once the socket is closed or shutting down; no drain will
    // follow, so retaining the bytes would only hold memory for a dead peer.
    if (accepted < 0) {
      this.closeTunnelConnection(
        tunnel.clientId,
        RelayCloseCode.TunnelStreamAborted,
        'reset'
      );
      return;
    }
    if (accepted >= buffer.length) return;
    this.enqueueTunnelBytes(tunnel, refusedBytes(buffer, accepted));
  }

  private enqueueTunnelBytes(tunnel: TunnelTcpConnection, bytes: Buffer): void {
    const charge = tunnelQueuedBytes(bytes);
    const nextCharge = tunnel.pendingWriteBytes + charge;
    if (nextCharge > MAX_TUNNEL_WRITE_BYTES) {
      // The target has stopped reading. Resetting is the only honest outcome:
      // dropping the tail would silently truncate the stream, and the relay
      // would already have closed a computer socket this far behind. It is
      // forced because the refused bytes include this frame: letting the
      // teardown flush the older queue and then end cleanly would deliver a
      // stream that is missing it and still look complete.
      logWarn('[Relay] Tunnel write buffer exceeded limit', {
        clientId: tunnel.clientId,
        count: tunnel.pendingWrites.length + 1,
        length: nextCharge,
      });
      this.closeTunnelConnection(
        tunnel.clientId,
        RelayCloseCode.TunnelStreamAborted,
        'reset'
      );
      return;
    }
    tunnel.pendingWrites.push({ bytes, charge });
    tunnel.pendingWriteBytes = nextCharge;
  }

  /**
   * Replays queued bytes after the target's receive buffer drained, and
   * half-closes a lingering tunnel once its last byte is in the kernel.
   */
  private flushTunnelBytes(tunnel: TunnelTcpConnection): void {
    while (tunnel.pendingWrites.length > 0) {
      const head = tunnel.pendingWrites[0]!;
      const accepted = tunnel.socket.write(head.bytes);
      if (accepted <= 0) return;
      if (accepted >= head.bytes.length) {
        tunnel.pendingWrites.shift();
        tunnel.pendingWriteBytes -= head.charge;
        continue;
      }
      head.bytes = refusedBytes(head.bytes, accepted);
      return;
    }
    // The kernel holding the last byte is not the target having read it. A
    // reply that lands on a closed descriptor draws a reset, which discards
    // whatever the target has not read, so the socket keeps reading until the
    // target closes it. Only `shutdown()` does that on Bun 1.4.4: it is
    // `SHUT_WR`, though `bun-types` says it closes both halves; `end()`
    // closes the descriptor, and `shutdown(true)` stops reading. The
    // tunnel-write contract harness pins this against real sockets.
    if (tunnel.lingerTimer !== null) tunnel.socket.shutdown();
  }
}
