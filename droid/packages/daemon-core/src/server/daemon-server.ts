import os from 'node:os';

import { BackendRoute } from '@factory/common/api/backend';
import { ComputerScmCredentialMode } from '@factory/common/api/v0/computers';
import {
  DaemonRelayEvent,
  DaemonRelayGetStatusResult,
  DaemonRelayStatusChangedNotification,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  FACTORY_PROTOCOL_VERSION,
  LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION,
} from '@factory/droid-sdk-core/protocol/droid';
import { JsonRpcMessageType } from '@factory/droid-sdk-core/protocol/shared';
import {
  logException,
  logInfo,
  logWarn,
  Metric,
  Metrics,
} from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  SpanName,
  StartupPhase,
  getStartupTraceRecorder,
} from '@factory/logging/tracing/startup';
import { DiskMonitor } from '@factory/runtime/host';
import { getUserFactoryDir } from '@factory/runtime/spec-paths';
import { retry } from '@factory/utils/function';

import { isRetryableStatus } from '../attention/utils';
import {
  DueRunPoller,
  recoverInterruptedRuns,
  runsLocalAutomationSchedules,
} from '../automations';
import {
  createDesktopCapability,
  createDroidCapability,
  createManagementCapability,
  createRelayCapability,
  createSettingsCapability,
  createTerminalCapability,
} from '../capabilities';
import { getSessionHostLockDir } from '../droid/SessionHostLock';
import { RELAY_STARTUP_BACKOFF } from '../relay/constants';
import { RelayConnection } from '../relay/RelayConnection';
import {
  getApiErrorStatusCode,
  initializeApiClient,
  isApiTransportFailure,
} from '../services/ApiClient';
import { BackgroundTaskRunner } from '../services/BackgroundTaskRunner';
import {
  COMPUTER_DISK_CONSUMER_SCAN_BUDGET_MS,
  DISK_CONSUMER_SCAN_BUDGET_MS,
} from '../services/constants';
import { DiskConsumerReporter } from '../services/DiskConsumerReporter';
import {
  DiskPressureService,
  reclaimScriptArtifacts,
} from '../services/DiskPressureService';
import { HeartbeatService } from '../services/HeartbeatService';
import { ListeningPortsService } from '../services/ListeningPortsService';
import { ScmCredentialService } from '../services/scm-credentials/ScmCredentialService';
import { debugLog } from '../utils/debug-log';
import { MonotonicClock } from '../utils/monotonic-clock';
import { createDaemonRequestCore } from './core/createDaemonRequestCore';
import {
  persistPendingElicitationRequests,
  restorePendingElicitationRequests,
} from './core/pendingElicitationPersistence';
import { sweepOrphanedBtwForkSessions } from './handlers/session-index-cache';
import { WorktreeLifecycleManager } from './handlers/worktree/lifecycle-manager';
import { DaemonIpcConnectionServer } from './ipc/ipc-connection-server';
import { DaemonWebSocketServer } from './web-socket-server';

import type { FactoryApiClient } from '../services/ApiClient';
import type {
  ChildIpcAttacher,
  DaemonCapability,
  DaemonRequestCore,
} from './core/types';
import type { DaemonConnectionHandler } from './daemon-connection-handler';
import type { RelayControl } from './handlers/types';
import type { DaemonConfig, RelayConfig } from './types';
import type { RelayCloseCode } from '@factory/common/shared';
import type { ComputerIdentityKeyPair } from '@factory/crypto/secure-channel';

type CleanupStep = () => void | Promise<void>;

function isTransientPublicationFailure(error: unknown): boolean {
  const status = getApiErrorStatusCode(error);
  return status === undefined
    ? isApiTransportFailure(error)
    : isRetryableStatus(status);
}

/**
 * Each phase acquires resources, so an aborted start begins none and unwinds
 * through the startup rollback instead.
 */
async function recordDaemonStartPhase<T>(
  phase: StartupPhase,
  signal: AbortSignal,
  operation: () => T | Promise<T>
): Promise<T> {
  signal.throwIfAborted();
  return getStartupTraceRecorder().runOperation(
    { name: SpanName.CLI_STARTUP_PHASE, phase },
    operation
  );
}

export class DaemonServer {
  private webSocketServer: DaemonWebSocketServer | null = null;

  private ipcConnectionServer: DaemonIpcConnectionServer | null = null;

  private core: DaemonRequestCore | null = null;

  private connectionHandler: DaemonConnectionHandler | null = null;

  private heartbeatService: HeartbeatService | null = null;

  private diskMonitor: DiskMonitor | undefined;

  private diskPressure: DiskPressureService | undefined;

  private diskConsumers: DiskConsumerReporter | undefined;

  private readonly listeningPorts = new ListeningPortsService();

  private readonly backgroundTasks: BackgroundTaskRunner;

  private scmCredentialService: ScmCredentialService | null = null;

  private dueRunPoller: DueRunPoller | null = null;

  private relayConnection: RelayConnection | null = null;

  private relayComputerId: string | undefined;

  private apiClient: FactoryApiClient | null = null;

  private config: DaemonConfig;

  private isRunning: boolean = false;

  /** The start in flight, which {@link stop} waits for before stopping. */
  private startup: Promise<void> | undefined;

  private ipcActivityClock = new MonotonicClock();

  constructor(config: DaemonConfig) {
    this.config = config;
    this.backgroundTasks = new BackgroundTaskRunner(
      config.backgroundTasks ?? []
    );

    if (this.config.debug) {
      debugLog('Daemon server initialized', {
        port: 'port' in config ? config.port : undefined,
        host: 'host' in config ? config.host : undefined,
        ipcOnly: config.ipcOnly ?? false,
        parentIpc: config.parentIpc ?? false,
      });
    }
  }

  private requireConnectionHandler(): DaemonConnectionHandler {
    if (!this.connectionHandler) {
      throw new MetaError(
        'Daemon connection handler is unavailable before start()'
      );
    }
    return this.connectionHandler;
  }

  /**
   * @param signal ends startup: no later phase begins, the startup rollback
   * releases what earlier phases acquired, and this resolves with the server
   * stopped. Any other failure rolls back the same way and rejects.
   */
  async start(signal: AbortSignal): Promise<void> {
    if (this.isRunning || this.startup) {
      throw new MetaError('Daemon server is already running');
    }
    this.startup = this.runStartup(signal);
    try {
      await this.startup;
    } finally {
      this.startup = undefined;
    }
  }

  private async runStartup(signal: AbortSignal): Promise<void> {
    // failure path observable.
    const startMs = Date.now();
    let outcome: 'ok' | 'error' | 'aborted' = 'error';
    const startupCleanups: CleanupStep[] = [];
    const registerStartupCleanup = (cleanup: CleanupStep): void => {
      startupCleanups.push(cleanup);
    };

    try {
      const config = this.config;

      const apiClient = initializeApiClient(
        config.runtimeAuthConfig,
        config.resolveOperation
      );
      this.apiClient = apiClient;

      const relayControl: RelayControl | null = config.relayCapable
        ? {
            start: this.startRelay.bind(this),
            stop: () => this.stopRelay({ broadcast: true }),
            getStatus: this.getRelayStatus.bind(this),
            getComputerRegistration: async () =>
              (await this.resolveRelayHostIdentity())?.computerRegistration ??
              null,
            getApiBaseUrl: () => this.config.apiBaseUrl,
          }
        : null;

      const attachChildIpc: ChildIpcAttacher = (params) => {
        if (!this.ipcConnectionServer) {
          throw new MetaError('Child IPC connection server is unavailable');
        }
        this.ipcConnectionServer.attachChildProcess(params);
      };
      const idleUpdateHandler = config.onIdleUpdate;

      const capabilities: DaemonCapability[] = [
        createDroidCapability({
          attachChildIpc,
          // Desktop's own daemon listens on parent IPC, and its check-ins
          // reopen unloaded workstreams too.
          openCronSession: (sessionId) =>
            this.requireConnectionHandler().openCronSession(sessionId),
          checkInDelayMsOverride: config.checkInDelayMsOverride,
          prepareDroidChildLaunch: config.prepareDroidChildLaunch,
          agentHostFactory: config.agentHostFactory,
          connectSharedSessionPeer: config.connectSharedSessionPeer,
          listSubagentSessionIds: config.listSubagentSessionIds,
        }),
        createSettingsCapability({
          startConfigPull: config.startConfigPull,
          discoverConfigInstructions: config.discoverConfigInstructions,
          areSettingsWritesProhibited: config.areSettingsWritesProhibited,
          testCustomModel: config.testCustomModel,
        }),
        createManagementCapability({
          onUpdate: idleUpdateHandler
            ? () =>
                idleUpdateHandler(
                  () => true,
                  (sessionId) =>
                    this.core?.registry.getSessionHostPid(sessionId)
                )
            : undefined,
          getDiskPressure: () => ({
            report: this.diskMonitor?.current,
            topConsumers: this.diskConsumers?.topConsumers,
          }),
          reclaimDisk: () => {
            if (!this.diskPressure) {
              throw new MetaError('Disk pressure service is not running');
            }
            return this.diskPressure.reclaimNow();
          },
          listListeningPorts: () => this.listeningPorts.list(),
        }),
        createTerminalCapability(),
        createDesktopCapability(),
        ...(relayControl ? [createRelayCapability({ relayControl })] : []),
      ];

      const { core, connectionHandler } = await recordDaemonStartPhase(
        StartupPhase.DaemonRequestCore,
        signal,
        () =>
          createDaemonRequestCore({
            machineId: config.machineId,
            machineType: config.machineType ?? MachineType.Local,
            apiBaseUrl: config.apiBaseUrl,
            deploymentEnv: config.deploymentEnv,
            isDevelopment: !config.isProductionTier,
            droidExecPath: config.droidExecPath,
            runtimeAuthConfig: config.runtimeAuthConfig,
            apiClient,
            homeDir: config.homeDir,
            sessionHostLockDir:
              config.machineType === MachineType.Computer
                ? getSessionHostLockDir(config.homeDir)
                : undefined,
            hostAdmission: config.hostAdmission,
            shell: config.shell,
            loginShellEnv: config.loginShellEnv,
            getChildEnvironment: (inherited) =>
              this.scmCredentialService?.getChildEnvironment(inherited) ?? {},
            resolveRipgrepPath: config.resolveRipgrepPath,
            getRelayComputerId: () => this.relayComputerId,
            maxSessions: config.maxSessions,
            sessionTimeoutMsOverride: config.sessionTimeoutMsOverride,
            shouldRetainSessionForCleanup: config.shouldRetainSessionForCleanup,
            canReclaimSession: config.canReclaimSession,
            cliVersion: config.version,
            releaseVersion: config.releaseVersion,
            connectionLabel: config.ipcOnly ? 'IPC' : 'Daemon',
            capabilities,
            debug: config.debug,
            onAuthenticatedConnection: ({ restoresDispatch }) => {
              if (restoresDispatch) {
                this.dueRunPoller?.requestImmediateCheck();
                config.onAuthenticatedConnection?.();
              }
              // A newly connected integration is first needed when a client
              // attaches, so pick it up now rather than at the next refresh.
              this.scmCredentialService?.requestSync();
            },
          })
      );

      this.core = core;
      this.connectionHandler = connectionHandler;

      // Restore any user prompts a previous instance of this daemon had
      // in flight when it stopped, before any transport below can accept a
      // client connection. Otherwise a client that reconnects and answers a
      // question surviving from before the restart would have its response
      // rejected as an unknown request id (see persistPendingElicitationRequests
      // in stop()).
      await restorePendingElicitationRequests(core.pendingRequests);

      // When no transport is configured, skip creating the WebSocket server.
      // This applies to ipc-only mode and to relay-only daemons (Droid
      // Computers) that receive inbound connections through the relay.
      const hasUnixSocket = 'unix' in config && config.unix;
      const hasTcpPort = 'port' in config && config.port != null;
      const skipWebSocket = config.ipcOnly || (!hasUnixSocket && !hasTcpPort);
      this.webSocketServer = skipWebSocket
        ? null
        : new DaemonWebSocketServer(connectionHandler, config);

      this.ipcConnectionServer = new DaemonIpcConnectionServer({
        connectionHandler,
        enableParentIpc: config.parentIpc ?? false,
        onActivity: () => this.ipcActivityClock.update(),
        onParentIpcDisconnected: config.onParentIpcDisconnected,
      });

      const daemonManagedScm =
        config.machineType === MachineType.Computer &&
        config.scmCredentialMode === ComputerScmCredentialMode.DaemonManaged;
      const scmCredentialService = daemonManagedScm
        ? new ScmCredentialService({
            apiClient,
            computerId: config.machineId,
            homeDir: config.homeDir,
            premOrigin: config.scmCredentialPremOrigin,
            environment: config.loginShellEnv,
            onCredentialsChanged: config.onScmCredentialsChanged,
          })
        : null;
      this.scmCredentialService = scmCredentialService;

      // `~/.factory` and the default managed repos root live under the home
      // directory, so its filesystem is the one daemon writers fill. Reclaim
      // expires Script logs and removes an idle worktree only on the device
      // this monitor samples, since bytes freed elsewhere do not relieve its
      // band.
      // Not gated on MachineType.Computer: a registered (BYOM) Local daemon
      // heartbeats as a computer and reports this disk too.
      const diskMonitor = new DiskMonitor({ path: config.homeDir });
      this.diskMonitor = diskMonitor;
      // A Computer's disk is the owner's to fill, so its inventory lists their
      // home and temp directory too and takes the time `du` needs to total a
      // home. Any other daemon lists Factory's folders and its live sessions'.
      const inventory =
        config.machineType === MachineType.Computer
          ? {
              ownerRoots: [config.homeDir, os.tmpdir()],
              budgetMs: COMPUTER_DISK_CONSUMER_SCAN_BUDGET_MS,
            }
          : { ownerRoots: [], budgetMs: DISK_CONSUMER_SCAN_BUDGET_MS };
      const diskConsumers = new DiskConsumerReporter({
        monitor: diskMonitor,
        budgetMs: inventory.budgetMs,
        getRoots: async () => [
          await WorktreeLifecycleManager.resolveWorktreesRoot(),
          getUserFactoryDir(),
          ...core.registry.getLiveSessionCwds(),
          ...inventory.ownerRoots,
        ],
      });
      this.diskConsumers = diskConsumers;
      const diskPressure = new DiskPressureService({
        monitor: diskMonitor,
        reclaim: async (device, requested, isPressured) => {
          const bytesFreed = await reclaimScriptArtifacts({
            device,
            registry: core.registry,
          });
          // One worktree a pass, and only on the service's own passes: the
          // band of each retry says whether another must go, and a requested
          // pass answers with the bytes it freed, which a removal that deletes
          // in the background cannot give. This waits for the daemon's
          // identity and not for the removal, which reads checkouts and so
          // can wait on a mount: the next pass, and a requested one, start
          // on time whatever it is waiting on.
          if (!requested) {
            await connectionHandler.reclaimIdleWorktree(device, isPressured);
          }
          // Re-rank after every pass, requested passes and retries included,
          // so a full disk's list drops what this pass or the user removed.
          // Below full this starts nothing. Nothing waits on the scan.
          diskConsumers.refresh();
          return bytesFreed;
        },
      });
      this.diskPressure = diskPressure;
      diskMonitor.onBandChange((band) => {
        diskPressure.onBandChange(band);
        diskConsumers.onBandChange(band);
      });

      const heartbeatService = new HeartbeatService({
        droidRegistry: core.registry,
        apiClient,
        machineId: config.machineId,
        machineType: config.machineType,
        getWakeInMs: () => connectionHandler.getCronWakeInMs(),
        debug: config.debug,
        intervalMs: config.heartbeatIntervalMsOverride,
        getLastServerActivityAt: () =>
          Math.max(
            this.relayConnection?.getLastActivityAt() ?? 0,
            this.webSocketServer?.getLastActivityAt() ?? 0,
            this.ipcActivityClock.now()
          ),
        onIdleUpdate: config.onIdleUpdate,
        getHostIdentity: async () =>
          (await this.resolveHostIdentity()) ?? undefined,
        getFreshHostIdentity: async () =>
          (await config.getFreshHostIdentity?.()) ?? undefined,
        ...(scmCredentialService
          ? {
              getScmCredentialReport: () => scmCredentialService.getReport(),
            }
          : {}),
        getDiskReport: () => diskMonitor.current,
      });
      this.heartbeatService = heartbeatService;

      const dueRunPoller = new DueRunPoller({
        basePath: config.homeDir,
        getActiveAutomationRuns: () =>
          this.core?.getActiveAutomationRuns() ?? [],
        isDispatchWithheldByBackend: (automationId) =>
          this.core?.isDispatchWithheldByBackend(automationId) ?? false,
        isOwnedByAnotherHost: (automationId) =>
          this.core?.isOwnedByAnotherHost(automationId) ?? false,
        isAwaitingOwnershipAnswer: (automationId) =>
          this.core?.isAwaitingOwnershipAnswer(automationId) ?? false,
        onScheduledRunApproaching: () => this.core?.syncBeforeRun(),
        isAutomationsProductEnabled: () =>
          this.core?.isAutomationsProductEnabled(),
        getResumeSettleRemainingMs: () =>
          this.core?.getResumeSettleRemainingMs() ?? 0,
        probeForDarkWake: () =>
          this.core?.probeForDarkWake() ?? Promise.resolve(false),
        dispatchFn: async (automationId: string) =>
          this.requireConnectionHandler().dispatchAutomationRun(
            automationId,
            config.homeDir
          ),
        recordDispatchFailure: async (automationId, reason, errorMessage) =>
          this.requireConnectionHandler().recordAutomationDispatchFailure(
            automationId,
            reason,
            config.homeDir,
            errorMessage
          ),
        recordEvent: async (automationId, event) =>
          this.requireConnectionHandler().recordAutomationEvent(
            automationId,
            event,
            config.homeDir
          ),
        recordCatchUpContext: async (automationId, context) =>
          this.requireConnectionHandler().recordAutomationCatchUpContext(
            automationId,
            context,
            config.homeDir
          ),
      });
      this.dueRunPoller = dueRunPoller;

      await recordDaemonStartPhase(
        StartupPhase.DaemonTransport,
        signal,
        async () => {
          if (this.ipcConnectionServer) {
            registerStartupCleanup(() => this.ipcConnectionServer?.stop());
            this.ipcConnectionServer.start();
          }

          if (this.webSocketServer) {
            registerStartupCleanup(() => this.webSocketServer?.close());
            await this.webSocketServer.start();
          }
        }
      );

      // Recover any interrupted automation runs from previous session
      await recordDaemonStartPhase(
        StartupPhase.DaemonInterruptedRunRecovery,
        signal,
        async () => {
          try {
            const recovered = await recoverInterruptedRuns(config.homeDir);
            if (recovered.length > 0) {
              logInfo('[Daemon] Recovered interrupted automation runs', {
                count: recovered.length,
              });
            }
          } catch (err) {
            // Non-blocking - recovery failure should not prevent startup
            logException(
              err,
              '[Daemon] Failed to recover interrupted automation runs'
            );
          }
        }
      );

      const relayConfig = config.relay;
      if (relayConfig) {
        await recordDaemonStartPhase(
          StartupPhase.DaemonRelay,
          signal,
          async () => {
            registerStartupCleanup(() => this.stopRelay());
            await this.startRelay({ ...relayConfig, signal });
          }
        );
      }

      await recordDaemonStartPhase(StartupPhase.DaemonServices, signal, () => {
        registerStartupCleanup(() => diskPressure.dispose());
        registerStartupCleanup(() => diskMonitor.stop());
        diskMonitor.start();

        registerStartupCleanup(() => heartbeatService.stop());
        heartbeatService.start();

        registerStartupCleanup(() => this.backgroundTasks.stop());
        this.backgroundTasks.start();

        if (scmCredentialService) {
          registerStartupCleanup(() => scmCredentialService.stop());
          scmCredentialService.start();
        }

        connectionHandler.startCheckInTimers();

        if (runsLocalAutomationSchedules(config.machineType)) {
          registerStartupCleanup(() => dueRunPoller.stop());
          dueRunPoller.start();
        } else {
          logInfo('[Daemon] Skipping automation poller on non-local daemon');
        }
        core.startCronRuntime();
        void sweepOrphanedBtwForkSessions({
          isSessionLoaded: (sessionId) =>
            core.isSessionLoadedOrLoading(sessionId),
          onTranscriptRemoved: (sessionId) =>
            core.registry.endSessionLifetime(sessionId),
        });
      });

      signal.throwIfAborted();
      this.isRunning = true;
      outcome = 'ok';

      if (config.debug) {
        debugLog('Daemon server started successfully');
      }
    } catch (error) {
      // A failure that lands after the abort is still a failure.
      const aborted = signal.aborted && error === signal.reason;
      outcome = aborted ? 'aborted' : 'error';
      await this.rollbackFailedStart(startupCleanups);
      this.isRunning = false;
      if (aborted) return;
      throw error;
    } finally {
      const startDurationMs = Date.now() - startMs;
      logInfo('[Daemon] Daemon-internal start complete', {
        durationMs: startDurationMs,
        platform: process.platform,
        outcome,
      });
      Metrics.recordHistogram(
        Metric.DAEMON_INTERNAL_START_DURATION_MS,
        startDurationMs,
        { os: process.platform, outcome }
      );
    }
  }

  private async rollbackFailedStart(
    startupCleanups: CleanupStep[]
  ): Promise<void> {
    for (const cleanup of startupCleanups.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        logException(error, '[Daemon] Failed to rollback startup step');
      }
    }

    if (this.core) {
      await persistPendingElicitationRequests(this.core.pendingRequests);
      try {
        await this.core.shutdown();
      } catch (error) {
        logException(
          error,
          '[Daemon] Failed to shut down core during rollback'
        );
      }
    }

    this.core = null;
    this.connectionHandler = null;
    this.webSocketServer = null;
    this.ipcConnectionServer = null;
    this.heartbeatService = null;
    this.diskMonitor = undefined;
    this.diskPressure = undefined;
    this.diskConsumers = undefined;
    this.scmCredentialService = null;
    this.dueRunPoller = null;
    this.relayConnection = null;
    this.relayComputerId = undefined;
  }

  /** @param closeCode reported to relay clients; see {@link RelayCloseCode}. */
  async stop(closeCode?: RelayCloseCode): Promise<void> {
    // A start in flight finishes or, once its signal aborts, unwinds through
    // its own rollback; stopping only after it settles leaves nothing it
    // opens running past this call.
    await Promise.allSettled([this.startup]);
    if (!this.isRunning) {
      return;
    }

    // Daemon-internal shutdown duration. try/finally + outcome keeps
    // failure paths alertable.
    const stopStartMs = Date.now();
    let outcome: 'ok' | 'error' = 'error';
    let firstStopError: unknown;
    const stopStep = async (
      name: string,
      cleanup: CleanupStep
    ): Promise<void> => {
      try {
        await cleanup();
      } catch (error) {
        firstStopError ??= error;
        logException(error, '[Daemon] Failed to stop service', {
          name,
        });
      }
    };

    try {
      await stopStep('background tasks', () => this.backgroundTasks.stop());
      await stopStep('relay connection', () => this.stopRelay({ closeCode }));

      await stopStep('due-run poller', () => this.dueRunPoller?.stop());

      await stopStep('heartbeat service', () => this.heartbeatService?.stop());
      await stopStep('disk monitor', () => this.diskMonitor?.stop());
      await stopStep('disk pressure response', () =>
        this.diskPressure?.dispose()
      );
      await stopStep('SCM credential service', () =>
        this.scmCredentialService?.stop()
      );
      await stopStep('IPC connection server', () =>
        this.ipcConnectionServer?.stop()
      );
      await stopStep('WebSocket server', async () => {
        await this.webSocketServer?.close();
      });
      await stopStep('persist pending elicitation requests', async () => {
        if (this.core) {
          await persistPendingElicitationRequests(this.core.pendingRequests);
        }
      });
      await stopStep('request core', async () => {
        await this.core?.shutdown();
      });

      if (firstStopError) {
        throw firstStopError;
      }

      this.isRunning = false;
      outcome = 'ok';

      if (this.config.debug) {
        debugLog('Daemon server stopped successfully');
      }
    } finally {
      const stopEndMs = Date.now();
      const stopDurationMs = stopEndMs - stopStartMs;
      logInfo('[Daemon] Daemon-internal stop complete', {
        durationMs: stopDurationMs,
        platform: process.platform,
        outcome,
      });
      Metrics.recordHistogram(
        Metric.DAEMON_INTERNAL_STOP_DURATION_MS,
        stopDurationMs,
        { os: process.platform, outcome }
      );
    }
  }

  private async startRelay(relayConfig: RelayConfig): Promise<void> {
    // Publish before tearing anything down: a failed publish must leave an
    // existing relay connection intact and must never admit a new one.
    const computerIdentity = await this.publishComputerIdentityBeforeStart(
      relayConfig.computerId,
      relayConfig.signal
    );
    this.stopRelay();

    const { WebSocketRelayTransport } =
      await import('../relay/WebSocketRelayTransport');
    const transport = new WebSocketRelayTransport();

    const relayConnection = new RelayConnection(
      {
        relayUrl: relayConfig.relayUrl,
        computerId: relayConfig.computerId,
        connectionHandler: this.requireConnectionHandler(),
        resolveCredential: relayConfig.resolveCredential,
        computerIdentity,
        onStatusChange: () => {
          this.broadcastRelayStatus();
          if (this.relayConnection?.isConnected) {
            this.scmCredentialService?.requestSync();
          }
        },
      },
      transport
    );
    this.relayConnection = relayConnection;
    this.relayComputerId = relayConfig.computerId;

    try {
      await relayConnection.start({ signal: relayConfig.signal });
      if (!relayConnection.isConnected) {
        throw new MetaError('Relay disconnected before startup completed');
      }
      logInfo('[Daemon] Relay connection started', {
        url: relayConnection.url,
      });
    } catch (error) {
      try {
        relayConnection.stop();
      } catch (cleanupError) {
        logException(
          cleanupError,
          '[Daemon] Failed to cleanup failed relay startup'
        );
      }
      // An overlapping start may have replaced this connection while it was
      // starting; clearing the fields then would orphan the live replacement,
      // which keeps holding the computer while status reports disconnected.
      if (this.relayConnection === relayConnection) {
        this.relayConnection = null;
        this.relayComputerId = undefined;
      }
      throw error;
    }
  }

  private async publishComputerIdentityBeforeStart(
    computerId: string,
    signal: AbortSignal | undefined
  ): Promise<ComputerIdentityKeyPair> {
    const loadIdentity = this.config.getComputerIdentity;
    if (!loadIdentity) {
      throw new MetaError('Computer identity loader is not configured');
    }
    const apiClient = this.apiClient;
    if (!apiClient) {
      throw new MetaError('Daemon API client is unavailable');
    }

    const computerIdentity = await loadIdentity();
    const body = {
      computerIdentity: {
        publicKey: Buffer.from(computerIdentity.publicKey).toString('base64'),
        keyId: computerIdentity.keyId,
        algorithm: 'X25519',
      },
    };
    // Publishing the same key again is harmless, so a backend brownout is
    // waited out under the relay handshake's backoff until the caller's
    // signal ends it.
    try {
      await retry(
        () =>
          apiClient.requestRoute(
            { route: BackendRoute.UpdateComputer, params: { computerId } },
            { body, signal }
          ),
        {
          ...RELAY_STARTUP_BACKOFF,
          retries: Infinity,
          isRetryableError: (error) =>
            !signal?.aborted && isTransientPublicationFailure(error),
          onRetry: (error, attempt) => {
            logWarn('[Daemon] Computer identity publication failed, retrying', {
              computerId,
              attempt,
              cause: error,
            });
          },
          logRetryWarnings: false,
          signal,
        }
      )();
    } catch (error) {
      throw signal?.aborted ? signal.reason : error;
    }
    return computerIdentity;
  }

  private stopRelay({
    broadcast = false,
    closeCode,
  }: { broadcast?: boolean; closeCode?: RelayCloseCode } = {}): void {
    if (!this.relayConnection) {
      return;
    }

    this.relayConnection.stop(closeCode);
    this.relayConnection = null;
    this.relayComputerId = undefined;
    logInfo('[Daemon] Relay connection stopped');

    if (broadcast) {
      this.broadcastRelayStatus();
    }
  }

  private broadcastRelayStatus(): void {
    const status = this.getRelayStatus();
    const message: DaemonRelayStatusChangedNotification = {
      type: JsonRpcMessageType.Notification,
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      method: DaemonRelayEvent.STATUS_CHANGED,
      params: status,
    };

    this.connectionHandler?.broadcastToAuthenticatedConnections(message);
  }

  private getRelayStatus(): DaemonRelayGetStatusResult {
    if (!this.relayConnection) {
      return { connected: false };
    }
    return {
      connected: this.relayConnection.isConnected,
      url: this.relayConnection.url,
      clientCount: this.relayConnection.clientCount,
      computerId: this.relayComputerId,
    };
  }

  isServerRunning(): boolean {
    return this.isRunning;
  }

  /** Bound TCP port of the WebSocket transport; see {@link DaemonWebSocketServer.getPort}. */
  getPort(): number | undefined {
    return this.webSocketServer?.getPort();
  }

  private async resolveHostIdentity() {
    return (await this.config.getHostIdentity?.()) ?? null;
  }

  /**
   * A relay start binds the computer it reads here. The lazy loader's first
   * answer can be the registration read at startup, which predates a computer
   * registered or deleted since, so a Local daemon reads it fresh, as its
   * heartbeat does.
   */
  private async resolveRelayHostIdentity() {
    const readFreshHostIdentity =
      (this.config.machineType ?? MachineType.Local) === MachineType.Local
        ? this.config.getFreshHostIdentity
        : undefined;
    return readFreshHostIdentity
      ? ((await readFreshHostIdentity()) ?? null)
      : await this.resolveHostIdentity();
  }

  getConfig(): DaemonConfig {
    return { ...this.config };
  }
}
