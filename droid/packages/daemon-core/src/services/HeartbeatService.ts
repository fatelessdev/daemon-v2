import {
  BackendRoute,
  type BackendOperation,
} from '@factory/common/api/backend';
import {
  DaemonHeartbeatRequest,
  DaemonHeartbeatResponse,
} from '@factory/common/daemon';
import {
  DAEMON_HEARTBEAT_INTERVAL_MS,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { OtelTracing, SpanName } from '@factory/logging/tracing';

import { FactoryApiClient } from './ApiClient';
import { DroidRegistry } from '../droid/droid-registry';
import { debugLog } from '../utils/debug-log';

import type { ComputerIdleUpdateHandler } from '../server/types';
import type { ComputerScmCredentialReport } from '@factory/common/api/v0/computers';
import type { ResolvedHostIdentity } from '@factory/droid-sdk-core/protocol/host';
import type { ApiResponse } from '@factory/utils/api';

/**
 * Cadence for refreshing computer secrets and backend-managed SCM credentials.
 * Daemon-managed SCM has its own Prem sync; this endpoint refreshes only its
 * computer secrets. Covers headless/SSH access, which never
 * hits the frontend's connect-time refresh. Must stay comfortably below the
 * shortest lifetime of a served installation token (the shared cache re-mints
 * at 45m against a ~60m real TTL, so a token can have as little as ~15m of
 * real life left when served) — 10m leaves a safe margin.
 */
const CREDENTIAL_REFRESH_INTERVAL_MS = 10 * 60_000;
const CREDENTIAL_REFRESH_RETRY_INITIAL_MS = 2 * 60_000;
const CREDENTIAL_REFRESH_RETRY_MAX_MS = CREDENTIAL_REFRESH_INTERVAL_MS;

/**
 * Upper bounds for the heartbeat and refresh POSTs. `fetch` has no built-in
 * timeout, so without these a stuck connection hangs forever: a hung heartbeat
 * would starve the refresh (it runs after the awaited heartbeat) and a hung
 * refresh would wedge the in-flight guard, blocking all future refreshes. The
 * heartbeat is lightweight so it gets a tight bound (well under its interval);
 * the refresh does real work in the sandbox so it gets generous headroom.
 */
const HEARTBEAT_REQUEST_TIMEOUT_MS = 30_000;
const CREDENTIAL_REFRESH_REQUEST_TIMEOUT_MS = 2 * 60_000;

interface HeartbeatServiceOptions {
  droidRegistry: DroidRegistry;
  apiClient: FactoryApiClient;
  machineId: string;
  machineType?: MachineType;
  debug: boolean;
  intervalMs?: number;
  getLastServerActivityAt?: () => number;
  onIdleUpdate?: ComputerIdleUpdateHandler;
  getHostIdentity?: () => Promise<ResolvedHostIdentity | undefined>;
  /** Local heartbeats must not fall back to a cached registration. */
  getFreshHostIdentity?: () => Promise<ResolvedHostIdentity | undefined>;
  /** SCM credential state to report, for daemons that install their own. */
  getScmCredentialReport?: () => ComputerScmCredentialReport;
}

/**
 * HeartbeatService manages periodic pings to the backend API
 * to indicate the daemon is alive and managing active sessions.
 *
 * Ephemeral sandboxes only heartbeat when there is recent daemon activity
 * (droid sessions, terminal I/O, tunnels, proxied connections) so they can
 * expire when unused. Computers always heartbeat and report `idleMs` so the
 * backend can signal activity and run any provider-specific idle lifecycle.
 * Registered local hosts send computer heartbeats without managed lifecycle work.
 */
export class HeartbeatService {
  private intervalId: NodeJS.Timeout | null;

  private readonly droidRegistry: DroidRegistry;

  private readonly apiClient: FactoryApiClient;

  private readonly machineId: string;

  private readonly machineType: MachineType;

  private readonly debug: boolean;

  private readonly intervalMs: number;

  private readonly getLastServerActivityAt: (() => number) | undefined;

  private readonly onIdleUpdate: ComputerIdleUpdateHandler | undefined;

  private readonly getHostIdentity:
    | (() => Promise<ResolvedHostIdentity | undefined>)
    | undefined;

  private readonly getFreshHostIdentity:
    | (() => Promise<ResolvedHostIdentity | undefined>)
    | undefined;

  private readonly getScmCredentialReport:
    | (() => ComputerScmCredentialReport)
    | undefined;

  private idleUpdateTriggered = false;

  // Seeded one interval out so the first refresh fires after startup: a freshly
  // provisioned computer already has valid credentials.
  private nextCredentialRefreshAt = Date.now() + CREDENTIAL_REFRESH_INTERVAL_MS;

  private credentialRefreshInFlight = false;

  private credentialRefreshFailureCount = 0;

  constructor(opts: HeartbeatServiceOptions) {
    this.droidRegistry = opts.droidRegistry;
    this.apiClient = opts.apiClient;
    this.machineId = opts.machineId;
    this.getLastServerActivityAt = opts.getLastServerActivityAt;
    this.onIdleUpdate = opts.onIdleUpdate;
    this.getHostIdentity = opts.getHostIdentity;
    this.getFreshHostIdentity = opts.getFreshHostIdentity;
    this.getScmCredentialReport = opts.getScmCredentialReport;
    this.machineType = opts.machineType ?? MachineType.Local;
    this.debug = opts.debug;
    this.intervalMs = DAEMON_HEARTBEAT_INTERVAL_MS;
    this.intervalId = null;
  }

  /**
   * Starts the heartbeat interval.
   * Ephemeral sandboxes only heartbeat when there is recent activity;
   * Computers always heartbeat (see `sendHeartbeat`).
   */
  start(): void {
    // Heartbeats report liveness to Factory's backend, which airgap forbids.
    if (this.apiClient.getRuntimeAuthConfig().airgapEnabled) {
      return;
    }
    if (this.intervalId !== null) {
      logException(
        new MetaError('HeartbeatService is already running'),
        'Attempted to start already running HeartbeatService'
      );
      return;
    }

    if (this.debug) {
      debugLog('Starting HeartbeatService');
    }

    this.intervalId = setInterval(() => {
      void this.sendHeartbeat();
    }, this.intervalMs);
  }

  /**
   * Stops the heartbeat interval and cleans up resources.
   */
  stop(): void {
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;

      if (this.debug) {
        debugLog('Stopped HeartbeatService');
      }
    }
  }

  /**
   * Sends a heartbeat to the backend, gated by machine type.
   *
   * Ephemeral sandboxes are gated on a combined activity signal: droid
   * process I/O (SESSION_NOTIFICATION) OR WebSocket activity
   * (open/message/close). If neither signal fires within one heartbeat
   * interval, we skip the heartbeat and let E2B's own 5-minute timeout
   * expire the sandbox, keeping the idle tail at ~5-6 min.
   *
   * Computers always heartbeat and report `idleMs` so the backend can signal
   * activity and run any provider-specific idle lifecycle.
   */
  private async sendHeartbeat(): Promise<void> {
    switch (this.machineType) {
      case MachineType.Local:
        // BYOM keeps Local execution semantics; registration supplies heartbeat identity.
        break;

      case MachineType.Ephemeral: {
        if (!this.shouldSendRemoteHeartbeat()) {
          return;
        }
        break;
      }

      case MachineType.Computer: {
        // Computers always heartbeat so the backend can distinguish activity
        // from idleness for each provider. The existing idle auto-update
        // trigger is preserved.
        this.maybeTriggerComputerIdleUpdate();
        break;
      }

      default: {
        const exhaustiveCheck: never = this.machineType;
        throw new MetaError('Unsupported machine type', {
          value: exhaustiveCheck,
        });
      }
    }

    await this.postHeartbeat();

    // Refresh after the heartbeat so a slow/heavy refresh never delays the
    // liveness signal the backend gates idle decisions on.
    if (this.machineType === MachineType.Computer) {
      await this.maybeRefreshComputerCredentials();
    }
  }

  /**
   * Determines whether a heartbeat should be sent for an Ephemeral sandbox.
   *
   * Ephemeral sandboxes exist solely for droid sessions, so we gate on a
   * combined activity signal: droid process I/O (SESSION_NOTIFICATION events
   * from stdin/stdout) OR WebSocket activity (open/message/close). If neither
   * fires within one heartbeat interval, we skip the heartbeat so E2B's own
   * 5-minute timeout can expire the sandbox.
   *
   * Computers do NOT use this gate. They always heartbeat (see
   * `sendHeartbeat`) so the backend can apply provider-specific lifecycle
   * policy.
   */
  private shouldSendRemoteHeartbeat(): boolean {
    if (this.droidRegistry.getDroidClientCount() === 0) {
      if (this.debug) {
        debugLog('Skipping heartbeat - no active droid sessions');
      }
      return false;
    }

    if (this.hasRecentActivity()) {
      return true;
    }

    if (this.debug) {
      debugLog('Skipping heartbeat - no recent droid or WebSocket activity');
    }
    return false;
  }

  /**
   * Checks whether there has been recent droid process I/O or WebSocket
   * activity within the last heartbeat interval.
   *
   * Droid activity comes from the registry's activity clock, which the
   * registry keeps fresh while any session is in an active working state
   * (thinking, streaming, executing a tool, or compacting). This covers
   * long-running, low-chatter work (e.g. a lengthy tool call or an
   * orchestrated mission worker) and remains bounded by the per-session
   * inactivity timeout, which removes silently-stuck sessions.
   */
  private hasRecentActivity(): boolean {
    const now = Date.now();
    const threshold = this.intervalMs;

    const droidIdleMs = now - this.droidRegistry.getLastDroidActivityAt();
    if (droidIdleMs <= threshold) {
      return true;
    }

    if (this.getLastServerActivityAt) {
      const wsIdleMs = now - this.getLastServerActivityAt();
      if (wsIdleMs <= threshold) {
        return true;
      }
    }

    return false;
  }

  /**
   * Preserves the idle auto-update behaviour for Computers without gating
   * the heartbeat: on the first idle tick (no recent activity) it fires
   * `onIdleUpdate` once; any fresh activity re-arms the trigger. The
   * heartbeat itself is always sent regardless.
   */
  private maybeTriggerComputerIdleUpdate(): void {
    if (this.hasRecentActivity()) {
      this.idleUpdateTriggered = false;
      return;
    }

    const onIdleUpdate = this.onIdleUpdate;
    if (!onIdleUpdate) {
      logWarn('Missing onIdleUpdate callback for Computer', {
        machineId: this.machineId,
      });
      return;
    }

    if (this.idleUpdateTriggered) {
      return;
    }

    this.idleUpdateTriggered = true;
    logInfo('Triggering idle update');
    void (async () => {
      try {
        await OtelTracing.trace(SpanName.DAEMON_IDLE_UPDATE, () =>
          onIdleUpdate(() => !this.hasRecentActivity())
        );
      } catch (error) {
        logException(
          error instanceof Error ? error : new MetaError(String(error)),
          'Idle update failed'
        );
        this.idleUpdateTriggered = false;
      }
    })();
  }

  /**
   * Refreshes computer secrets and, when backend-managed, SCM credentials.
   * Daemon-managed SCM syncs independently with Prem. The frontend refreshes
   * on connect, so headless/SSH access would otherwise go stale. The backend serves the
   * shared installation-token cache, keeping cross-computer minting deduped.
   * Runs on a fixed interval, overlap-guarded; failures are best-effort and
   * retried with jittered exponential backoff.
   */
  private async maybeRefreshComputerCredentials(): Promise<void> {
    if (this.credentialRefreshInFlight) {
      return;
    }

    const now = Date.now();
    if (now < this.nextCredentialRefreshAt) {
      return;
    }

    this.credentialRefreshInFlight = true;

    try {
      if (this.debug) {
        debugLog('Refreshing computer secrets and backend-managed credentials');
      }
      await this.requestWithTimeout(
        {
          route: BackendRoute.RefreshComputer,
          params: { computerId: this.machineId },
        },
        undefined,
        CREDENTIAL_REFRESH_REQUEST_TIMEOUT_MS
      );
      this.credentialRefreshFailureCount = 0;
      this.nextCredentialRefreshAt =
        Date.now() + CREDENTIAL_REFRESH_INTERVAL_MS;
      logInfo('Refreshed computer secrets and backend-managed credentials', {
        machineId: this.machineId,
      });
    } catch (error) {
      this.credentialRefreshFailureCount += 1;
      const exponentialDelayMs =
        CREDENTIAL_REFRESH_RETRY_INITIAL_MS *
        2 ** (this.credentialRefreshFailureCount - 1);
      const cappedDelayMs = Math.min(
        exponentialDelayMs,
        CREDENTIAL_REFRESH_RETRY_MAX_MS
      );
      const retryDelayMs = Math.round(
        cappedDelayMs * 0.5 + Math.random() * cappedDelayMs * 0.5
      );
      this.nextCredentialRefreshAt = Date.now() + retryDelayMs;
      logWarn(
        'Failed to refresh computer secrets and backend-managed credentials',
        {
          attempt: this.credentialRefreshFailureCount,
          cause: error,
          durationMs: retryDelayMs,
          failureReason: 'credential_refresh_failed',
          machineId: this.machineId,
        }
      );
    } finally {
      this.credentialRefreshInFlight = false;
    }
  }

  /**
   * Computes elapsed ms since the daemon last observed activity of any kind
   * (droid process I/O or relay/WebSocket/IPC). Returns `null` when no
   * activity has ever been observed — deliberately NOT process-start, so an
   * idle or crash-looping daemon does not reset the backend's idle baseline.
   */
  private computeIdleMs(): number | null {
    const lastDroidActivityAt = this.droidRegistry.getLastDroidActivityAt();
    const lastServerActivityAt = this.getLastServerActivityAt?.() ?? 0;
    const lastActivityAt = Math.max(lastDroidActivityAt, lastServerActivityAt);
    if (lastActivityAt <= 0) {
      return null;
    }
    return Math.max(0, Date.now() - lastActivityAt);
  }

  /**
   * POST that aborts after `timeoutMs` so a stuck connection cannot hang
   * indefinitely. `fetch` has no built-in timeout, so an unbounded POST would
   * either starve the refresh (heartbeat) or wedge the in-flight guard
   * (refresh). The abort surfaces as a rejection the caller already handles.
   */
  private async requestWithTimeout<TResponse, TRequest = unknown>(
    operation: BackendOperation,
    body: TRequest,
    timeoutMs: number
  ): Promise<ApiResponse<TResponse>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.apiClient.requestRoute<TResponse, TRequest>(operation, {
        body,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async postHeartbeat(): Promise<void> {
    try {
      const hostIdentity = await this.getHeartbeatHostIdentity();
      const isLocal = this.machineType === MachineType.Local;
      const byomComputerId = isLocal
        ? hostIdentity?.computerRegistration?.computerId
        : undefined;
      if (isLocal && !byomComputerId) {
        if (this.debug) {
          debugLog('Skipping heartbeat', { machineId: this.machineId });
        }
        return;
      }

      const request: DaemonHeartbeatRequest = {
        sandboxId: byomComputerId ?? this.machineId,
        machineType: isLocal ? MachineType.Computer : this.machineType,
      };
      const hostId = hostIdentity?.hostId;
      if (hostId) {
        request.hostId = hostId;
      }
      if (this.machineType === MachineType.Computer) {
        request.idleMs = this.computeIdleMs();
        if (this.getScmCredentialReport) {
          request.scmCredentials = this.getScmCredentialReport();
        }
      }

      if (this.debug) {
        debugLog('Sending daemon heartbeat');
      }

      const response = await this.requestWithTimeout<
        DaemonHeartbeatResponse,
        DaemonHeartbeatRequest
      >(
        { route: BackendRoute.DaemonHeartbeat },
        request,
        HEARTBEAT_REQUEST_TIMEOUT_MS
      );

      if (this.debug) {
        debugLog('Heartbeat sent successfully', {
          success: response.data.success,
        });
      }
    } catch (error) {
      logException(
        error instanceof Error ? error : new MetaError(String(error)),
        'Failed to send daemon heartbeat'
      );
    }
  }

  private async getHeartbeatHostIdentity(): Promise<
    ResolvedHostIdentity | undefined
  > {
    const readHostIdentity =
      this.machineType === MachineType.Local
        ? this.getFreshHostIdentity
        : this.getHostIdentity;
    if (
      this.machineType === MachineType.Ephemeral ||
      readHostIdentity === undefined
    ) {
      return undefined;
    }

    try {
      const hostIdentity = await readHostIdentity();
      if (!hostIdentity) {
        return undefined;
      }
      // Managed computers only attach host identity when registration matches machineId.
      if (
        this.machineType === MachineType.Computer &&
        hostIdentity.computerRegistration?.computerId !== this.machineId
      ) {
        return undefined;
      }
      return hostIdentity;
    } catch (error) {
      logWarn('Failed to resolve host identity for daemon heartbeat', {
        cause: error,
        machineId: this.machineId,
      });
      return undefined;
    }
  }
}
