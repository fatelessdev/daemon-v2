import { MachineType } from '@factory/droid-sdk-core/protocol/daemon';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getCustomerPremOrigin } from '@factory/runtime/auth';
import { subscribeFeatureFlagChanges } from '@factory/runtime/feature-flags';
import {
  FactorydToolsIsolation,
  startFactorydCgroupMonitor,
  startFactorydMemoryGuard,
} from '@factory/runtime/shell';
import { assertCustomerRelayUrl } from '@factory/utils/computers';

import { DaemonServer } from './server/daemon-server';
import {
  ensureManagedFactorydUnit,
  relaunchManagedFactoryd,
} from './services/ensureManagedFactorydUnit';
import { ensureManagedLoginShellEnv } from './services/ensureManagedLoginShellEnv';
import { FactorydStartOutcome } from './services/enums';

import type { DaemonConfig } from './server/types';
import type { DaemonCoreConfig } from './types';
import type { RelayCloseCode } from '@factory/common/shared';

/**
 * Upper bound on how long `stop()` waits for background self-heal migrations to
 * settle. Bounds shutdown latency so a slow or hung `sudo` (askpass misconfig,
 * contended systemd) can never hold the daemon's shutdown hostage.
 */
const SELF_HEAL_DRAIN_TIMEOUT_MS = 3_000;

/**
 * How long an admitted start waits for its first unit pass before serving
 * without it. The image's factoryd unit is `Type=notify` with
 * `TimeoutStartSec=120`, and the pass's 26 sudo commands may each take up to
 * their 10 s timeout, so an unbounded wait could fail the start job.
 */
const RELAUNCH_DECISION_TIMEOUT_MS = 30_000;

/**
 * The admitted first pass's outcome, or Serve once stop() began or the pass
 * outlasted {@link RELAUNCH_DECISION_TIMEOUT_MS}. A pass that serves late
 * still publishes its files for the next start, as every later pass does.
 */
async function decideFirstStart(
  stopped: Promise<void>,
  initialPass: Promise<FactorydStartOutcome>
): Promise<FactorydStartOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const undecided = new Promise<FactorydStartOutcome>((resolve) => {
    timer = setTimeout(() => {
      logWarn('[Daemon] Factoryd unit pass undecided; serving without it', {
        timeout: RELAUNCH_DECISION_TIMEOUT_MS,
      });
      resolve(FactorydStartOutcome.Serve);
    }, RELAUNCH_DECISION_TIMEOUT_MS);
  });
  try {
    return (
      (await Promise.race([stopped, initialPass, undecided])) ??
      FactorydStartOutcome.Serve
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * DaemonCore is the main entry point for running a daemon instance.
 * It orchestrates all daemon components and provides start/stop lifecycle.
 *
 * Usage:
 * ```ts
 * const core = new DaemonCore({
 *   port: 37643,
 *   host: '127.0.0.1',
 *   shell: '/bin/zsh',
 *   homeDir: '/Users/me',
 *   apiBaseUrl: 'https://api.factory.ai',
 *   appBaseUrl: 'https://app.factory.ai',
 *   deploymentEnv: 'production',
 *   isProductionTier: true,
 * });
 * await core.start();
 * // ... daemon is running
 * await core.stop();
 * ```
 */
export class DaemonCore {
  private readonly config: DaemonCoreConfig;

  private server: DaemonServer | null = null;

  private livenessAbort: AbortController | null = null;

  private livenessReader: ReadableStreamDefaultReader | null = null;

  private parentPidInterval: ReturnType<typeof setInterval> | null = null;

  /**
   * Best-effort self-heal migrations started in `start()`, which awaits only
   * an admitted daemon's first unit pass. Tracked here rather than left as
   * floating promises, and joined in `stop()` so shutdown never interrupts an
   * in-flight unit/profile rewrite. The tasks catch internally, so awaiting
   * them never rejects.
   */
  private selfHealTasks: Array<Promise<unknown>> = [];

  /**
   * The instance's one lifetime, aborted first in `stop()`. Once it is
   * aborted, `start()` acquires nothing more and requests no factoryd
   * relaunch, whatever a unit pass it already awaited returned, and the
   * server's startup unwinds through its own rollback. systemd's SIGTERM
   * usually reaches `stop()` before a relaunch request returns.
   */
  private readonly lifetime = new AbortController();

  /** Settles when {@link lifetime} aborts; wakes an admitted `start()`. */
  private readonly stopped = new Promise<void>((resolve) => {
    this.lifetime.signal.addEventListener('abort', () => resolve(), {
      once: true,
    });
  });

  private stopToolsMonitors: (() => void) | undefined;

  private unsubscribeCgroupAdmission: (() => void) | undefined;

  constructor(config: DaemonCoreConfig) {
    const runtimeAuthConfig = config.runtimeAuthConfig;
    const origin = getCustomerPremOrigin(runtimeAuthConfig);
    if (origin) {
      if (runtimeAuthConfig.airgapEnabled && config.relay) {
        throw new MetaError(
          'Remote Control is unavailable in air-gapped mode.'
        );
      }
      // A provisioned computer is reachable only through its startup Relay,
      // which the host resolved from the Prem-authorized computer record.
      const relayComputer =
        config.machineType === MachineType.Computer && config.relay;
      if (
        config.relayCapable ||
        (config.relay && !relayComputer) ||
        (config.machineType !== undefined &&
          config.machineType !== MachineType.Local &&
          !relayComputer) ||
        (config.host !== undefined &&
          !['localhost', '127.0.0.1', '::1'].includes(config.host))
      ) {
        throw new MetaError('Customer deployments support local daemons only.');
      }
      if (config.relay) assertCustomerRelayUrl(config.relay.relayUrl, origin);
    }
    this.config = {
      ...config,
      ...(origin && !config.ipcOnly && !config.unix
        ? { host: config.host ?? '127.0.0.1' }
        : {}),
      runtimeAuthConfig,
    };
  }

  /**
   * Initialize and start the daemon server.
   */
  async start(): Promise<void> {
    if (this.lifetime.signal.aborted) return;
    // On managed computers, kick off the best-effort self-heal migrations
    // (existing computers reach these via auto-update):
    // - ensureManagedLoginShellEnv: interactive `droid` over SSH uses the
    //   machine API key instead of prompting a sign-in.
    // - ensureManagedFactorydUnit: publish factoryd's managed drop-in
    //   (NotifyAccess=main + memory hardening + session bus), the session bus
    //   unit, and the stock or bootstrap ExecStart. Limits apply at its
    //   daemon-reload, the environment and ExecStart at factoryd's next start.
    //   An admitted daemon awaits this first pass or stop(), whichever comes
    //   first. When systemd launched the daemon without the bootstrap, the
    //   pass resolves Relaunch and this start brings that bootstrap launch
    //   forward: it relaunches factoryd and parks until stop() without
    //   opening a transport. Later passes never restart factoryd.
    // Both are started before the first `await` so they are tracked in
    // selfHealTasks up front; otherwise a stop() that interleaves during
    // server.start() could drain the list before a task is pushed, leaving it
    // un-joined. Apart from that admitted first pass they are not awaited
    // here, so they stay off the readiness-critical path, and are joined in
    // stop().
    if (this.config.machineType === MachineType.Computer) {
      const reserveOverride = this.config.managedCgroupReserveOverride;
      const isCgroupAdmitted = () =>
        this.config.toolsIsolation?.() === FactorydToolsIsolation.Cgroup;
      const isGuardAdmitted = () =>
        this.config.toolsIsolation?.() === FactorydToolsIsolation.Guard;
      const stopCgroupMonitor = startFactorydCgroupMonitor();
      // A guard admitted later waits for the next start, as cgroup placement does.
      const stopMemoryGuard = isGuardAdmitted()
        ? startFactorydMemoryGuard({ admitted: isGuardAdmitted })
        : () => {};
      this.stopToolsMonitors = () => {
        stopCgroupMonitor();
        stopMemoryGuard();
      };
      const admittedAtStart = isCgroupAdmitted();
      let previousAdmission = admittedAtStart;
      const initialPass = ensureManagedFactorydUnit(undefined, {
        cgroupIsolation: admittedAtStart,
        reserveOverride,
      });
      let reconciliation = initialPass;
      if (this.config.toolsIsolation) {
        this.unsubscribeCgroupAdmission = subscribeFeatureFlagChanges(() => {
          const admitted = isCgroupAdmitted();
          if (admitted === previousAdmission) return;
          previousAdmission = admitted;
          // Serialize admission changes with the first install so a rollback
          // cannot race an older admitted write back onto disk.
          reconciliation = reconciliation.then(() =>
            ensureManagedFactorydUnit(undefined, {
              cgroupIsolation: admitted,
              reserveOverride,
            })
          );
          this.selfHealTasks.push(reconciliation);
        });
      }
      this.selfHealTasks.push(
        ensureManagedLoginShellEnv(this.config.homeDir),
        reconciliation
      );
      // The pass outlives this lifetime, since stop() drains it, so it only
      // decides; a restart requested after stop() would cancel the operator's
      // stop job and launch a replacement daemon.
      if (
        admittedAtStart &&
        (await decideFirstStart(this.stopped, initialPass)) ===
          FactorydStartOutcome.Relaunch &&
        !this.lifetime.signal.aborted &&
        (await relaunchManagedFactoryd()) === FactorydStartOutcome.Relaunch
      )
        await this.stopped;
    }
    if (this.lifetime.signal.aborted) return;

    const serverConfig = this.buildServerConfig();

    this.server = new DaemonServer(serverConfig);
    try {
      await this.server.start(this.lifetime.signal);
    } catch (err) {
      this.server = null;
      this.unsubscribeCgroupAdmission?.();
      this.unsubscribeCgroupAdmission = undefined;
      this.stopToolsMonitors?.();
      this.stopToolsMonitors = undefined;
      throw err;
    }
    // A stop() that began while the server started has already cleared the
    // monitors; the server either rolled its startup back or is stopped by
    // that stop().
    if (this.lifetime.signal.aborted) return;

    if (this.config.parentPid != null) {
      this.startParentPidMonitor();
    } else {
      this.startLivenessMonitor();
    }

    if (this.config.ipcOnly) {
      logInfo('[Daemon] DaemonCore started on parent IPC', {
        version: this.config.version,
      });
    } else if (this.config.unix) {
      logInfo('[Daemon] DaemonCore started on Unix socket', {
        path: this.config.unix,
        version: this.config.version,
      });
    } else if (this.config.port != null) {
      logInfo('[Daemon] DaemonCore started', {
        port: this.getPort(),
        host: this.config.host,
        version: this.config.version,
      });
    } else {
      logInfo('[Daemon] DaemonCore started (no inbound transport)', {
        version: this.config.version,
      });
    }
  }

  /**
   * Stop the daemon server and clean up resources.
   *
   * @param closeCode reported to relay clients; see {@link RelayCloseCode}.
   */
  async stop(closeCode?: RelayCloseCode): Promise<void> {
    this.lifetime.abort();
    this.unsubscribeCgroupAdmission?.();
    this.unsubscribeCgroupAdmission = undefined;
    this.stopToolsMonitors?.();
    this.stopToolsMonitors = undefined;
    this.stopLivenessMonitor();
    this.stopParentPidMonitor();

    // Join the best-effort self-heal migrations started in start() so shutdown
    // never interrupts an in-flight unit/profile rewrite. They catch internally
    // (so the drain never rejects), but a `sudo` can still be slow/hung, so the
    // drain is bounded by SELF_HEAL_DRAIN_TIMEOUT_MS. Cleared first so a repeated
    // stop() never re-drains.
    if (this.selfHealTasks.length > 0) {
      const tasks = this.selfHealTasks;
      this.selfHealTasks = [];
      await Promise.race([
        Promise.allSettled(tasks),
        new Promise<void>((resolve) => {
          setTimeout(resolve, SELF_HEAL_DRAIN_TIMEOUT_MS).unref();
        }),
      ]);
    }

    if (this.server) {
      await this.server.stop(closeCode);
      this.server = null;
      logInfo('[Daemon] DaemonCore stopped');
    }
  }

  /**
   * Monitor an inherited file descriptor as a liveness pipe.
   * When the parent process exits (or crashes), the OS closes the pipe
   * and we trigger the onLivenessPipeClosed callback.
   *
   * Uses Bun.file(fd).stream() to read from the inherited pipe. The
   * for-await loop completes when the write end is closed (parent gone).
   */
  private startLivenessMonitor(): void {
    const fd = this.config.livenessFd;
    if (fd == null) return;

    if (fd < 0) {
      logWarn('[Daemon] Invalid livenessFd, skipping liveness monitor', {
        value: fd,
      });
      return;
    }

    const abort = new AbortController();
    this.livenessAbort = abort;

    const monitor = async () => {
      try {
        const reader = Bun.file(fd).stream().getReader();
        this.livenessReader = reader;
        for (;;) {
          if (abort.signal.aborted) return;
          const { done } = await reader.read();
          if (done) break;
        }
      } catch (err) {
        // Stream error (e.g. reader cancelled during stop)
        logWarn('[Daemon] Liveness pipe stream error', { cause: err });
      }
      if (abort.signal.aborted) return;
      logInfo('[Daemon] Liveness pipe closed, parent process is gone');
      this.config.onLivenessPipeClosed?.();
    };

    void monitor();

    logInfo('[Daemon] Liveness pipe monitoring started', { value: fd });
  }

  private stopLivenessMonitor(): void {
    if (this.livenessAbort) {
      this.livenessAbort.abort();
      this.livenessAbort = null;
    }
    if (this.livenessReader) {
      this.livenessReader.cancel().catch(() => {});
      this.livenessReader = null;
    }
  }

  private static readonly PARENT_PID_POLL_INTERVAL_MS = 2000;

  /**
   * Poll the parent PID to detect when the parent process exits.
   * Uses `process.kill(pid, 0)` which sends no signal but throws if the
   * process doesn't exist. This avoids the Bun.file().stream() code path
   * that triggers bmalloc/libpas GC crashes on Windows.
   */
  private startParentPidMonitor(): void {
    const parentPid = this.config.parentPid;
    if (parentPid == null) return;

    if (parentPid <= 0) {
      logWarn('[Daemon] Invalid parentPid, skipping parent PID monitor', {
        value: parentPid,
      });
      return;
    }

    this.parentPidInterval = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch (err) {
        logWarn('[Daemon] Parent PID check failed; stopping monitor', {
          cause: err,
          value: parentPid,
        });
        this.stopParentPidMonitor();
        logInfo('[Daemon] Parent process gone (PID poll)', {
          value: parentPid,
        });
        this.config.onParentPidGone?.();
      }
    }, DaemonCore.PARENT_PID_POLL_INTERVAL_MS);

    logInfo('[Daemon] Parent PID monitoring started', { value: parentPid });
  }

  private stopParentPidMonitor(): void {
    if (this.parentPidInterval) {
      clearInterval(this.parentPidInterval);
      this.parentPidInterval = null;
    }
  }

  /**
   * Check if the daemon server is currently running.
   */
  isRunning(): boolean {
    return this.server?.isServerRunning() ?? false;
  }

  /**
   * TCP port the daemon is listening on once started. Resolves port 0 to the
   * port the OS assigned; undefined without a TCP transport.
   */
  getPort(): number | undefined {
    return this.server?.getPort();
  }

  private stopAfterParentIpcDisconnect(): void {
    logInfo(
      '[Daemon] Parent IPC channel disconnected, shutting down IPC-only daemon'
    );
    void this.stop().catch((err) => {
      logWarn('[Daemon] Failed to stop daemon after parent IPC disconnect', {
        cause: err,
      });
    });
  }

  private buildServerConfig(): DaemonConfig {
    const base = {
      debug: this.config.debug ?? false,
      droidExecPath: this.config.droidExecPath,
      agentHostFactory: this.config.agentHostFactory,
      startConfigPull: this.config.startConfigPull,
      onAuthenticatedConnection: this.config.onAuthenticatedConnection,
      discoverConfigInstructions: this.config.discoverConfigInstructions,
      areSettingsWritesProhibited: this.config.areSettingsWritesProhibited,
      testCustomModel: this.config.testCustomModel,
      prepareDroidChildLaunch: this.config.prepareDroidChildLaunch,
      connectSharedSessionPeer: this.config.connectSharedSessionPeer,
      listSubagentSessionIds: this.config.listSubagentSessionIds,
      resolveRipgrepPath: this.config.resolveRipgrepPath,
      isProductionTier: this.config.isProductionTier,
      apiBaseUrl: this.config.apiBaseUrl,
      appBaseUrl: this.config.appBaseUrl,
      runtimeAuthConfig: this.config.runtimeAuthConfig,
      resolveOperation: this.config.resolveOperation,
      deploymentEnv: this.config.deploymentEnv,
      homeDir: this.config.homeDir,
      shell: this.config.shell,
      loginShellEnv: this.config.loginShellEnv,
      version: this.config.version ?? 'unknown',
      releaseVersion: this.config.releaseVersion,
      machineId: this.config.machineId,
      machineType: this.config.machineType,
      scmCredentialMode: this.config.scmCredentialMode,
      scmCredentialPremOrigin: this.config.scmCredentialPremOrigin,
      onScmCredentialsChanged: this.config.onScmCredentialsChanged,
      testingBypassTokenPassword: this.config.testingBypassTokenPassword,
      relay: this.config.relay,
      relayCapable: this.config.relayCapable,
      getHostIdentity: this.config.getHostIdentity,
      getFreshHostIdentity: this.config.getFreshHostIdentity,
      getComputerIdentity: this.config.getComputerIdentity,
      onIdleUpdate: this.config.onIdleUpdate,
      hostAdmission: this.config.hostAdmission,
      maxSessions: this.config.maxSessions,
      sessionTimeoutMsOverride: this.config.sessionTimeoutMsOverride,
      heartbeatIntervalMsOverride: this.config.heartbeatIntervalMsOverride,
      checkInDelayMsOverride: this.config.checkInDelayMsOverride,
      shouldRetainSessionForCleanup: this.config.shouldRetainSessionForCleanup,
      canReclaimSession: this.config.canReclaimSession,
    };

    if (this.config.ipcOnly) {
      return {
        ...base,
        ipcOnly: true,
        parentIpc: true,
        onParentIpcDisconnected: () => {
          this.stopAfterParentIpcDisconnect();
        },
      };
    }

    if (this.config.unix) {
      return {
        ...base,
        unix: this.config.unix,
        parentIpc: this.config.parentIpc,
      };
    }

    return {
      ...base,
      port: this.config.port,
      host: this.config.host,
      parentIpc: this.config.parentIpc,
    };
  }
}
