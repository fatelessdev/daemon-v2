import { BackendRoute } from '@factory/common/api/backend';
import { SoftwareFactoryActivityKind } from '@factory/common/api/software-factory';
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
import { getAuthedUser } from '@factory/runtime/auth';
import { retry } from '@factory/utils/function';

import { createDaemonRequestCore } from './core/createDaemonRequestCore';
import {
  persistPendingElicitationRequests,
  restorePendingElicitationRequests,
} from './core/pendingElicitationPersistence';
import { DaemonIpcConnectionServer } from './ipc/ipc-connection-server';
import { DaemonWebSocketServer } from './web-socket-server';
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
  createSoftwareFactoryCapability,
  createTerminalCapability,
} from '../capabilities';
import { RELAY_STARTUP_BACKOFF } from '../relay/constants';
import { RelayConnection } from '../relay/RelayConnection';
import {
  getApiErrorStatusCode,
  initializeApiClient,
  isApiTransportFailure,
} from '../services/ApiClient';
import { BackgroundTaskRunner } from '../services/BackgroundTaskRunner';
import { HeartbeatService } from '../services/HeartbeatService';
import { ScmCredentialService } from '../services/scm-credentials/ScmCredentialService';
import { SfWorkerPool } from '../software-factory/SfWorkerPool';
import {
  createDaemonSfStoreHandle,
  kickTemplateWorkstreamCoordinator,
} from '../software-factory/store';
import { debugLog } from '../utils/debug-log';
import { MonotonicClock } from '../utils/monotonic-clock';

import type {
  ChildIpcAttacher,
  DaemonCapability,
  DaemonRequestCore,
} from './core/types';
import type { DaemonConnectionHandler } from './daemon-connection-handler';
import type { RelayControl } from './handlers/types';
import type { DaemonConfig, RelayConfig } from './types';
import type { FactoryApiClient } from '../services/ApiClient';
import type { RelayCloseCode } from '@factory/common/shared';
import type { ComputerIdentityKeyPair } from '@factory/crypto/secure-channel';

type CleanupStep = () => void | Promise<void>;

function isTransientPublicationFailure(error: unknown): boolean {
  const status = getApiErrorStatusCode(error);
  return status === undefined
    ? isApiTransportFailure(error)
    : isRetryableStatus(status);
}

async function recordDaemonStartPhase<T>(
  phase: StartupPhase,
  operation: () => T | Promise<T>
): Promise<T> {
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

  private readonly backgroundTasks: BackgroundTaskRunner;

  private scmCredentialService: ScmCredentialService | null = null;

  private dueRunPoller: DueRunPoller | null = null;

  private sfWorkerPool: SfWorkerPool | null = null;

  private relayConnection: RelayConnection | null = null;

  private relayComputerId: string | undefined;

  private apiClient: FactoryApiClient | null = null;

  private config: DaemonConfig;

  private isRunning: boolean = false;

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

  async start(): Promise<void> {
    if (this.isRunning) {
      throw new MetaError('Daemon server is already running');
    }

    // failure path observable.
    const startMs = Date.now();
    let outcome: 'ok' | 'error' = 'error';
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
              (await this.resolveHostIdentity())?.computerRegistration ?? null,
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
          prepareDroidChildLaunch: config.prepareDroidChildLaunch,
          agentHostFactory: config.agentHostFactory,
        }),
        createSettingsCapability({
          discoverConfigInstructions: config.discoverConfigInstructions,
          areSettingsWritesProhibited: config.areSettingsWritesProhibited,
        }),
        createSoftwareFactoryCapability(),
        createManagementCapability({
          onUpdate: idleUpdateHandler
            ? () => idleUpdateHandler(() => true)
            : undefined,
        }),
        createTerminalCapability(),
        createDesktopCapability(),
        ...(relayControl ? [createRelayCapability({ relayControl })] : []),
      ];

      const { core, connectionHandler } = await recordDaemonStartPhase(
        StartupPhase.DaemonRequestCore,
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
            shell: config.shell,
            loginShellEnv: config.loginShellEnv,
            getChildEnvironment: (inherited) =>
              this.scmCredentialService?.getChildEnvironment(inherited) ?? {},
            resolveRipgrepPath: config.resolveRipgrepPath,
            getRelayComputerId: () => this.relayComputerId,
            sessionTimeoutMsOverride: config.sessionTimeoutMsOverride,
            shouldRetainSessionForCleanup: config.shouldRetainSessionForCleanup,
            cliVersion: config.version,
            releaseVersion: config.releaseVersion,
            connectionLabel: config.ipcOnly ? 'IPC' : 'Daemon',
            capabilities,
            debug: config.debug,
            onAuthenticatedConnection: ({ restoresDispatch }) => {
              if (restoresDispatch) {
                this.dueRunPoller?.requestImmediateCheck();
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
          })
        : null;
      this.scmCredentialService = scmCredentialService;

      const heartbeatService = new HeartbeatService({
        droidRegistry: core.registry,
        apiClient,
        machineId: config.machineId,
        machineType: config.machineType,
        debug: config.debug,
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
      });
      this.heartbeatService = heartbeatService;

      const dueRunPoller = new DueRunPoller({
        basePath: config.homeDir,
        pollIntervalMs: 60_000,
        getActiveAutomationRuns: () =>
          this.core?.getActiveAutomationRuns() ?? [],
        isDispatchWithheldByBackend: (automationId) =>
          this.core?.isDispatchWithheldByBackend(automationId) ?? false,
        onScheduledRunApproaching: () => this.core?.syncBeforeRun(),
        isAutomationsProductEnabled: () =>
          this.core?.isAutomationsProductEnabled(),
        getResumeSettleRemainingMs: () =>
          this.core?.getResumeSettleRemainingMs() ?? 0,
        probeForDarkWake: () =>
          this.core?.probeForDarkWake() ?? Promise.resolve(false),
        dispatchFn: async (
          automationId: string,
          triggerSource?: 'scheduled' | 'manual'
        ) =>
          this.requireConnectionHandler().dispatchAutomationRun(
            automationId,
            config.homeDir,
            triggerSource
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

      const createSfStoreHandle = () =>
        createDaemonSfStoreHandle({
          apiBaseUrl: config.apiBaseUrl,
          runtimeAuthConfig: config.runtimeAuthConfig,
        });
      const sfWorkerPool = new SfWorkerPool({
        workstreamId: config.softwareFactoryWorkstream,
        homeDir: config.homeDir,
        appBaseUrl: config.appBaseUrl,
        getUserId: async () =>
          (await getAuthedUser(config.runtimeAuthConfig))?.userId,
        // Checked before claiming: getAuthedUser above can still resolve a
        // user from a token that can no longer be refreshed, so the cycle
        // gate alone does not prove a dispatch could start.
        hasUsableDispatchIdentity: async () =>
          this.requireConnectionHandler().hasUsableDispatchIdentity(),
        dispatchFn: async ({ workstream, activity, workstreamDir, prompt }) =>
          this.requireConnectionHandler().dispatchSoftwareFactoryWorkerRun({
            kind: 'change',
            canAuthorPullRequestManifest:
              workstream.repos.length > 0 &&
              (activity.kind === SoftwareFactoryActivityKind.Implementation ||
                activity.kind === SoftwareFactoryActivityKind.Steward),
            workstreamId: workstream.id,
            workstreamSlug: workstream.slug,
            workstreamTitle: workstream.title,
            changeId: activity.changeId,
            changeTitle: activity.changeTitle,
            cwd: workstreamDir,
            prompt,
          }),
        dispatchSkillsRegenerationFn: async ({
          workstream,
          workstreamDir,
          prompt,
        }) =>
          this.requireConnectionHandler().dispatchSoftwareFactoryWorkerRun({
            kind: 'skills-regeneration',
            workstreamId: workstream.id,
            workstreamSlug: workstream.slug,
            workstreamTitle: workstream.title,
            cwd: workstreamDir,
            prompt,
          }),
        isSessionAlive: (sessionId) => core.registry.hasDroidClient(sessionId),
        getResumeSettleRemainingMs: () => core.getResumeSettleRemainingMs(),
        probeForDarkWake: () => core.probeForDarkWake(),
        createStoreHandle: createSfStoreHandle,
        kickTemplateWorkstream: (workstreamId) =>
          kickTemplateWorkstreamCoordinator(
            {
              apiBaseUrl: config.apiBaseUrl,
              runtimeAuthConfig: config.runtimeAuthConfig,
            },
            workstreamId
          ),
        reconcileLocalAutomationSchedules:
          config.machineType === MachineType.Local,
      });
      this.sfWorkerPool = sfWorkerPool;

      await recordDaemonStartPhase(StartupPhase.DaemonTransport, async () => {
        if (this.ipcConnectionServer) {
          registerStartupCleanup(() => this.ipcConnectionServer?.stop());
          this.ipcConnectionServer.start();
        }

        if (this.webSocketServer) {
          registerStartupCleanup(() => this.webSocketServer?.close());
          await this.webSocketServer.start();
        }
      });

      // Recover any interrupted automation runs from previous session
      await recordDaemonStartPhase(
        StartupPhase.DaemonInterruptedRunRecovery,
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
        await recordDaemonStartPhase(StartupPhase.DaemonRelay, async () => {
          registerStartupCleanup(() => this.stopRelay());
          await this.startRelay(relayConfig);
        });
      }

      await recordDaemonStartPhase(StartupPhase.DaemonServices, () => {
        registerStartupCleanup(() => heartbeatService.stop());
        heartbeatService.start();

        registerStartupCleanup(() => this.backgroundTasks.stop());
        this.backgroundTasks.start();

        if (scmCredentialService) {
          registerStartupCleanup(() => scmCredentialService.stop());
          scmCredentialService.start();
        }

        if (runsLocalAutomationSchedules(config.machineType)) {
          registerStartupCleanup(() => dueRunPoller.stop());
          dueRunPoller.start();
        } else {
          logInfo('[Daemon] Skipping automation poller on non-local daemon');
        }
        // Software Factory services run on every machine type, restricted by
        // authenticated ownership and any explicit workstream selection.
        registerStartupCleanup(() => sfWorkerPool.stop());
        sfWorkerPool.start();
      });

      this.isRunning = true;
      outcome = 'ok';

      if (config.debug) {
        debugLog('Daemon server started successfully');
      }
    } catch (error) {
      await this.rollbackFailedStart(startupCleanups);
      this.isRunning = false;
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
    this.scmCredentialService = null;
    this.dueRunPoller = null;
    this.sfWorkerPool = null;
    this.relayConnection = null;
    this.relayComputerId = undefined;
  }

  /** @param closeCode reported to relay clients; see {@link RelayCloseCode}. */
  async stop(closeCode?: RelayCloseCode): Promise<void> {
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

      await stopStep('software factory worker pool', () =>
        this.sfWorkerPool?.stop()
      );

      await stopStep('heartbeat service', () => this.heartbeatService?.stop());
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
      this.relayConnection = null;
      this.relayComputerId = undefined;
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
    let lastFailure: unknown;
    // Publishing the same key again is harmless, so a backend brownout is
    // waited out under the relay handshake's backoff and the caller's deadline.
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
            lastFailure = error;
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
      if (!signal?.aborted) throw error;
      throw new MetaError(
        'Computer identity publication did not finish before the deadline',
        { computerId, cause: lastFailure }
      );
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

  getConfig(): DaemonConfig {
    return { ...this.config };
  }
}
