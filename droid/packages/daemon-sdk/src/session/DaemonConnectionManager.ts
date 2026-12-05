import { EventEmitter } from 'eventemitter3';

import {
  LOCAL_MACHINE_ID,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';

import { ComputerConnectIntentTracker } from '../computer-connect-intent';
import {
  getComputerSpanIdentity,
  recordComputerConnectSli,
} from '../computer-connect-sli';
import {
  createWebSocketDaemonClientFromConfig,
  getDaemonClientSurface,
} from '../createWebSocketDaemonClient';
import { logInfo, logWarn, OtelTracing } from '../deps';
import {
  SpanAttribute,
  SpanName,
  ComputerConnectAttemptTrigger,
  ComputerConnectStartType,
} from '../enums';
import {
  ConnectAttemptSupersededError,
  MetaError,
  OperationCanceledError,
} from '../errors';
import { SecureChannelRetryTracker } from '../secure-session/failure-policy';
import {
  createConnectionFailure,
  isConnectionLossError,
} from './connection-failure';
import {
  DEFAULT_LIVENESS_PROBE_TIMEOUT_MS,
  MACHINE_TYPE_CONFIG,
  DEFAULT_CONNECTION_CONFIG,
  PASSIVE_CATALOG_DISCOVERY_MAX_POLL_ATTEMPTS,
  PASSIVE_CATALOG_DISCOVERY_STOP_ON_RETRYABLE_ERRORS,
} from './constants';
import { ControllerEventAggregator } from './ControllerEventAggregator';
import { DaemonSessionController } from './DaemonSessionController';
import {
  ConnectionFailureReason,
  ConnectionEvent,
  ConnectionManagerEvent,
  DroidEvent,
} from './enums';
import { ConnectionFailureError, MachineNotFoundError } from './errors';
import { probeDaemonClientConnection } from './liveness-probe';
import { serverIdentityPinsEqual } from './trusted-identity';

import type { ClientUiSurface } from '../telemetry-values';
import type { PlaintextTransportReason } from '../transports/types';
import type {
  ComputerConnectDialOutcome,
  ComputerConnectIntentDial,
  ComputerConnectIntentDialHandle,
  ComputerConnectSliRunContext,
  IDaemonClient,
} from '../types';
import type { MultiSessionStateManager } from './state/MultiSessionStateManager';
import type {
  DroidComputerConnectionOptions,
  ConnectionAttemptProgress,
  ConnectionIdentity,
  ConnectionStatus,
  DaemonConnectionManagerOptions,
  EnsureConnectionOptions,
  FactoryDaemonConfig,
  LivenessProbeState,
  MachineInfo,
  OptimisticSessionData,
  SharedSessionGrantMintOptions,
  TrustedComputerIdentity,
} from './types';

type ComputerConnectionConfiguration = Pick<
  DroidComputerConnectionOptions,
  'url' | 'isManaged' | 'providerType'
> & {
  /** Identity the controller's transport currently trusts, updated on rotation. */
  trustedIdentity: TrustedComputerIdentity | null;
  /** Latest plaintext selection reason for unpinned controllers. */
  plaintextTransportReason?: PlaintextTransportReason;
};

function connectionIdentitiesMatch(
  current: Partial<ConnectionIdentity> | undefined,
  desired: Partial<ConnectionIdentity>
): boolean {
  return (
    current?.actAsServiceAccountId === desired.actAsServiceAccountId &&
    current?.sharedSessionId === desired.sharedSessionId
  );
}

interface MachineConnectionRegistration extends ConnectionIdentity {
  daemonClient: IDaemonClient;
  computerConfiguration?: ComputerConnectionConfiguration;
  livenessProbeState: LivenessProbeState;
}

function computerConnectionConfigurationsMatch(
  current: ComputerConnectionConfiguration | undefined,
  candidate: ComputerConnectionConfiguration
): boolean {
  return (
    current?.url === candidate.url &&
    current.isManaged === candidate.isManaged &&
    current.providerType === candidate.providerType &&
    serverIdentityPinsEqual(
      current.trustedIdentity?.pin,
      candidate.trustedIdentity?.pin
    )
  );
}

interface DaemonConnectionManagerEvents {
  [ConnectionManagerEvent.SetupStateChanged]: (machineId: string) => void;
  [DroidEvent.MachineAdded]: (
    machineId: string,
    client: DaemonSessionController
  ) => void;
  [DroidEvent.MachineRemoved]: (machineId: string) => void;
  [DroidEvent.OptimisticSessionAdded]: (data: OptimisticSessionData) => void;
  [DroidEvent.OptimisticSessionRemoved]: (sessionId: string) => void;
}

interface SetupGeneration {
  promise: Promise<DaemonSessionController>;
  setup: AbortController;
  wait: AbortController;
  callbackKeys: Set<string>;
  intentDial?: ComputerConnectIntentDialHandle;
  callerSettlesIntent?: boolean;
  passiveCorrelation?: Pick<
    ComputerConnectDialOutcome,
    'startType' | 'traceContext'
  >;
}

interface MachineSetups {
  current?: SetupGeneration;
  draining: Set<SetupGeneration>;
}

/**
 * When `pollUntilConnected` exhausts its retries, the latest stored failure
 * may be either missing or classified as `Unknown` (e.g. a thrown value that
 * wasn't a `ConnectionFailureError`). Either case surfaces the unhelpful
 * "An unexpected connection error occurred." copy. Translate those into the
 * most likely actionable reason for the connection type so callers (and the
 * alert banner) get a message the user can act on.
 */
function classifyPollExhaustedFailure(
  failure: ConnectionFailureError | null,
  machineType: MachineType
): ConnectionFailureError {
  if (failure && failure.reason !== ConnectionFailureReason.Unknown) {
    return failure;
  }
  const fallbackReason =
    machineType === MachineType.Computer
      ? ConnectionFailureReason.ComputerOffline
      : ConnectionFailureReason.DaemonUnreachable;
  const message =
    fallbackReason === ConnectionFailureReason.ComputerOffline
      ? 'Computer is offline or hibernating.'
      : 'Could not reach the daemon. It may still be starting.';
  return new ConnectionFailureError(fallbackReason, {
    retryable: true,
    cause: failure?.originalError,
    message,
    inferred: true,
  });
}

/**
 * Manager for multiple daemon connections to different machines.
 * Should be instantiated once per application (e.g. via the web app's
 * DroidConnectionProvider or a CLI-side remote daemon service).
 * Each machine gets its own DaemonSessionController instance, but all share the same
 * MultiSessionStateManager for centralized session management.
 *
 * Platform-specific concerns (URL resolution, transport selection, mission
 * store wiring) are constructor-injected via {@link DaemonConnectionManagerOptions}
 * so the manager itself stays platform-agnostic.
 */
export class DaemonConnectionManager extends EventEmitter<DaemonConnectionManagerEvents> {
  private connections: Map<string, DaemonSessionController> = new Map();

  /**
   * Each removed machine's last report, so a restriction its daemon reported
   * stays known until the machine connects and reports again.
   */
  private lastMachineInfo = new Map<string, MachineInfo>();

  private connectionRegistrations = new Map<
    string,
    MachineConnectionRegistration
  >();

  /**
   * Set once destroy() runs. Blocks new connections/controllers from being
   * created after teardown so an in-flight async connect (e.g. the provider's
   * mount effect resolving after unmount) cannot re-leak a controller and its
   * preload daemon:message listener.
   */
  private destroyed = false;

  private sessionStateManager: MultiSessionStateManager;

  /**
   * Track in-progress sandbox restarts to prevent rapid restart loops
   * that can hit systemd rate limits
   */
  private pendingRestarts: Map<string, Promise<void>> = new Map();

  /** One owner for the current setup and any superseded generations still draining. */
  private readonly setups = new Map<string, MachineSetups>();

  /** Single owner of user-visible computer connect intents across direct and runtime callers. */
  private readonly connectIntents = new ComputerConnectIntentTracker({
    getSurface: () => this.getComputerConnectSurface(),
  });

  /** Machines whose retryable intent lifecycle is held open by a runtime attachment. */
  private readonly runtimeManagedIntentMachines = new Set<string>();

  /**
   * How long a Computer connection is kept warm after its last holder releases
   * it, before the idle reaper destroys it. Absorbs quick leave-and-return
   * navigations (the new-session page, MCP setup) so a rapid round-trip reuses
   * the live controller instead of paying a full reconnect.
   */
  private static readonly IDLE_GRACE_PERIOD_MS = 30_000;

  /**
   * Per-machine count of active holders (preconnection handles). A holder is
   * anything that has called `acquireConnection` and not yet `releaseConnection`
   * (e.g. a mounted new-session page or MCP setup module). When this drops to
   * zero the connection becomes a reap candidate after the idle grace period,
   * but is only destroyed if no real session is still bound to it.
   */
  private connectionRefCounts: Map<string, number> = new Map();

  /**
   * Pending idle-reap timers keyed by machineId. A timer is armed when a
   * machine's ref count reaches zero and cancelled if it is re-acquired (or the
   * machine is removed/destroyed) before the grace period elapses.
   */
  private idleReapTimers: Map<string, ReturnType<typeof setTimeout>> =
    new Map();

  /**
   * Per-machine secure-channel retry/violation trackers so the 5-minute
   * peer/record violation window and local-failure backoff survive controller
   * replacement for the same machine.
   */
  private readonly secureRetryTrackers: Map<string, SecureChannelRetryTracker> =
    new Map();

  /**
   * Reads the latest auth token for daemon authentication. This must remain a
   * function so reconnects after long idle periods do not reuse a stale token.
   * Constructor-injected (no setter) so a manager can never be observed in an
   * unwired state where auth polls fail permanently with a non-retryable
   * no_token before the real getter is installed.
   */
  private readonly accessTokenGetter: DaemonConnectionManagerOptions['accessTokenGetter'];

  /**
   * Reads the latest active organization id for relay authentication.
   * Injected by the hosting layer so it can read the live org selection.
   */
  private readonly activeOrganizationIdGetter: NonNullable<
    DaemonConnectionManagerOptions['activeOrganizationIdGetter']
  >;

  /**
   * Optional minter for an act-as delegation grant, keyed by the target
   * service account id. Injected by the hosting layer, which holds the
   * entitlement checks and minting API. Used to
   * build a Computer connection's `getActAsGrant` when the caller supplies an
   * `actAsServiceAccountId`, so the daemon-client authenticates as the service
   * account (operator token + freshly minted grant) on every (re)connect.
   * Returns `undefined` when act-as is unavailable (e.g. flag disabled).
   * Captured eagerly into each controller's config at addMachine time, so it
   * must stay immutable for the manager's lifetime.
   */
  private readonly actAsGrantMinter: DaemonConnectionManagerOptions['actAsGrantMinter'];

  /**
   * Optional minter for a shared-session member grant, keyed by session id.
   * Builds a Computer connection's `getSharedSessionGrant` when the caller
   * supplies a `sharedSessionId`. Captured into each controller's config at
   * addMachine time, so it must stay immutable for the manager's lifetime.
   */
  private readonly sharedSessionGrantMinter: DaemonConnectionManagerOptions['sharedSessionGrantMinter'];

  /**
   * Callback for authentication errors (e.g., to log or surface them).
   * Captured eagerly into each controller's config at addMachine time, so it
   * must stay immutable for the manager's lifetime.
   */
  private readonly onAuthenticationError: DaemonConnectionManagerOptions['onAuthenticationError'];

  private readonly clientType: DaemonConnectionManagerOptions['clientType'];

  private readonly getRequestAttribution: DaemonConnectionManagerOptions['getRequestAttribution'];

  private readonly admitRequest: DaemonConnectionManagerOptions['admitRequest'];

  /**
   * Resolves the WebSocket URL for Local/Ephemeral machines when
   * `connectMachine` has to register the machine itself (Computer URLs are
   * caller-provided in the connection options).
   */
  private readonly resolveMachineUrl: DaemonConnectionManagerOptions['resolveMachineUrl'];

  /**
   * Predicate for whether daemon respawn is delegated to another entity for a
   * machine (e.g. the Electron main process over IPC). Feeds a Local machine
   * config's `reconnectDelegated`.
   */
  private readonly isReconnectDelegated: DaemonConnectionManagerOptions['isReconnectDelegated'];

  private readonly getMissionStore: DaemonConnectionManagerOptions['getMissionStore'];

  private readonly getMissionStoreIfKnown: DaemonConnectionManagerOptions['getMissionStoreIfKnown'];

  private readonly defaultMessageLimit: DaemonConnectionManagerOptions['defaultMessageLimit'];

  private readonly supportsTerminalRestoreOnLoad: DaemonConnectionManagerOptions['supportsTerminalRestoreOnLoad'];

  private readonly clientCapabilities: DaemonConnectionManagerOptions['clientCapabilities'];

  private readonly getMessageSendDisabledReason: DaemonConnectionManagerOptions['getMessageSendDisabledReason'];

  constructor(
    sessionStateManager: MultiSessionStateManager,
    options: DaemonConnectionManagerOptions
  ) {
    super();
    this.sessionStateManager = sessionStateManager;
    this.accessTokenGetter = options.accessTokenGetter;
    this.activeOrganizationIdGetter =
      options.activeOrganizationIdGetter ?? (() => null);
    this.onAuthenticationError = options.onAuthenticationError;
    this.actAsGrantMinter = options.actAsGrantMinter;
    this.sharedSessionGrantMinter = options.sharedSessionGrantMinter;
    this.clientType = options.clientType;
    this.getRequestAttribution = options.getRequestAttribution;
    this.admitRequest = options.admitRequest;
    this.resolveMachineUrl = options.resolveMachineUrl;
    this.isReconnectDelegated = options.isReconnectDelegated;
    this.getMissionStore = options.getMissionStore;
    this.getMissionStoreIfKnown = options.getMissionStoreIfKnown;
    this.defaultMessageLimit = options.defaultMessageLimit;
    this.supportsTerminalRestoreOnLoad = options.supportsTerminalRestoreOnLoad;
    this.clientCapabilities = options.clientCapabilities;
    this.getMessageSendDisabledReason = options.getMessageSendDisabledReason;
    this.createDaemonClient = options.createDaemonClient;
  }

  private createDaemonClient: DaemonConnectionManagerOptions['createDaemonClient'];

  /**
   * Check if a machine connection exists
   */
  hasMachine(machineId: string): boolean {
    return this.connections.has(machineId);
  }

  /**
   * Check if connection setup is still in progress for a machine.
   */
  isSetupPending(machineId: string): boolean {
    return this.setups.has(machineId);
  }

  /**
   * The controller for a machine that is connected right now, or null.
   *
   * Strictly passive: it never registers a machine, starts or joins a setup,
   * refreshes authentication, reconnects, or wakes a hibernating computer. A
   * machine that is unknown, disconnected, mid-setup, or belongs to a
   * destroyed manager reads as null, so a caller that must not cause a
   * connection can tell "already reachable" from "would have to connect"
   * without a stale remembered registration answering for the daemon.
   */
  getConnectedMachine(machineId: string): DaemonSessionController | null {
    if (this.destroyed) {
      return null;
    }
    const client = this.connections.get(machineId);
    if (!client || !client.isFullyConnected()) {
      return null;
    }
    return client;
  }

  /**
   * Get or create a connection for a specific machine
   */
  getDaemonConnection(machineId: string): DaemonSessionController {
    const existing = this.connections.get(machineId);
    if (existing) {
      return existing;
    }

    // If connection doesn't exist and it's not local, throw error
    // (Must explicitly add non-local machines first)
    throw new MachineNotFoundError(
      'Machine not found. Use addMachine() first.',
      {
        machineId,
      }
    );
  }

  /**
   * Add a new machine connection.
   * Creates the client but does NOT establish a connection.
   * Use ensureConnection() for the full connection flow.
   */
  addMachine(
    machineId: string,
    url: string,
    machineParams:
      | {
          machineType: MachineType.Computer;
          isManaged: boolean;
          providerType: string;
          ensureRunning: () => Promise<{ wasRestarted: boolean }>;
          actAsServiceAccountId?: string;
          sharedSessionId?: string;
          computerId?: string;
          trustedIdentity: TrustedComputerIdentity | null;
          plaintextTransportReason?: PlaintextTransportReason;
        }
      | {
          machineType: MachineType.Local | MachineType.Ephemeral;
        }
  ): DaemonSessionController {
    if (this.destroyed) {
      throw new MetaError('Cannot add machine after manager was destroyed', {
        machineId,
      });
    }
    // Only Computer connections can target a service-account-owned daemon or
    // carry a member grant. A member grant never combines with act-as: the
    // daemon refuses both, and an act-as identity already reaches every
    // session the account owns.
    const { actAsServiceAccountId, sharedSessionId } =
      this.resolveConnectionIdentity(
        machineParams.machineType === MachineType.Computer
          ? {
              actAsServiceAccountId: machineParams.actAsServiceAccountId,
              sharedSessionId: machineParams.sharedSessionId,
            }
          : {}
      );
    // A member connection's secure channel binds to its Computer, so a key
    // that does not name that Computer fails the handshake opaquely.
    if (
      machineParams.machineType === MachineType.Computer &&
      sharedSessionId &&
      (!machineParams.computerId ||
        machineId !==
          DaemonConnectionManager.getSharedSessionMachineId(
            machineParams.computerId,
            sharedSessionId
          ))
    ) {
      throw new MetaError(
        'Shared-session connection is not keyed by its Computer and session',
        {
          machineId,
          computerId: machineParams.computerId,
          sessionId: sharedSessionId,
        }
      );
    }

    const { machineType } = machineParams;

    // If machine exists, return existing client
    if (this.connections.has(machineId)) {
      const client = this.connections.get(machineId)!;

      logInfo(`[Daemon] Machine already exists`, {
        machineId,
      });

      return client;
    }

    logInfo(`[Daemon] Adding machine`, {
      machineId,
      url,
      machineType,
    });

    // Build config based on machine type (discriminated union)
    const baseConfig = {
      machineId,
      url,
      clientType: this.clientType,
      getRequestAttribution: this.getRequestAttribution,
      admitRequest: this.admitRequest,
      maxReconnectAttempts:
        MACHINE_TYPE_CONFIG[machineType].maxReconnectAttempts ??
        DEFAULT_CONNECTION_CONFIG.maxReconnectAttempts,
      reconnectInterval: DEFAULT_CONNECTION_CONFIG.reconnectInitialDelayMs,
      maxReconnectDelay: DEFAULT_CONNECTION_CONFIG.reconnectMaxDelayMs,
      reconnectBackoffFactor: DEFAULT_CONNECTION_CONFIG.reconnectBackoffFactor,
      requestTimeout: DEFAULT_CONNECTION_CONFIG.requestTimeoutMs,
      connectionTimeoutMs:
        MACHINE_TYPE_CONFIG[machineType].connectionTimeoutMs ??
        DEFAULT_CONNECTION_CONFIG.connectionTimeoutMs,
      maxPollAttempts: MACHINE_TYPE_CONFIG[machineType].maxPollAttempts,
      getCredential: async () => {
        const token = await this.accessTokenGetter();
        return token ? { token } : null;
      },
      // Read lazily at (re)connect time so org switches never authenticate
      // the relay handshake with a stale sub-org scope.
      getActiveOrganizationId: () =>
        Promise.resolve(this.activeOrganizationIdGetter()),
      getMessageSendDisabledReason: () =>
        this.getMessageSendDisabledReason?.(machineType),
      ...(this.getMissionStore
        ? { getMissionStore: this.getMissionStore }
        : {}),
      ...(this.getMissionStoreIfKnown
        ? { getMissionStoreIfKnown: this.getMissionStoreIfKnown }
        : {}),
      ...(this.defaultMessageLimit !== undefined
        ? { defaultMessageLimit: this.defaultMessageLimit }
        : {}),
      ...(this.supportsTerminalRestoreOnLoad !== undefined
        ? { supportsTerminalRestoreOnLoad: this.supportsTerminalRestoreOnLoad }
        : {}),
      ...(this.clientCapabilities !== undefined
        ? { clientCapabilities: this.clientCapabilities }
        : {}),
      onAuthenticationError: this.onAuthenticationError,
    };

    // When the caller named the owning service account, mint a fresh act-as
    // grant on every (re)connect via the injected minter.
    const minter = this.actAsGrantMinter;
    const getActAsGrant =
      actAsServiceAccountId && minter
        ? () => minter(actAsServiceAccountId)
        : undefined;
    const sharedSessionMinter = this.sharedSessionGrantMinter;
    const getSharedSessionGrant =
      sharedSessionId && sharedSessionMinter
        ? (options?: SharedSessionGrantMintOptions) =>
            options
              ? sharedSessionMinter(sharedSessionId, options)
              : sharedSessionMinter(sharedSessionId)
        : undefined;

    const computerConfiguration: ComputerConnectionConfiguration | undefined =
      machineParams.machineType === MachineType.Computer
        ? {
            url,
            isManaged: machineParams.isManaged,
            providerType: machineParams.providerType,
            trustedIdentity: machineParams.trustedIdentity,
            ...(machineParams.trustedIdentity === null &&
            machineParams.plaintextTransportReason !== undefined
              ? {
                  plaintextTransportReason:
                    machineParams.plaintextTransportReason,
                }
              : {}),
          }
        : undefined;
    const config: FactoryDaemonConfig =
      machineParams.machineType === MachineType.Computer
        ? {
            ...baseConfig,
            machineType: MachineType.Computer,
            isManaged: machineParams.isManaged,
            ensureRunning: machineParams.ensureRunning,
            providerType: machineParams.providerType,
            // Key by machineId (not computerId) so primary connections and
            // shared-session member connections keep isolated violation windows
            // and connectedAt intervals while still surviving controller
            // replacement for the same machineId.
            secureRetryTracker: this.getOrCreateSecureRetryTracker(machineId),
            trustedIdentity: this.trackIdentityRotation(
              machineParams.trustedIdentity,
              computerConfiguration
            ),
            ...(machineParams.plaintextTransportReason
              ? {
                  plaintextTransportReason:
                    machineParams.plaintextTransportReason,
                }
              : {}),
            ...(machineParams.computerId
              ? { computerId: machineParams.computerId }
              : {}),
            ...(getActAsGrant ? { getActAsGrant } : {}),
            ...(getSharedSessionGrant
              ? { sharedSessionId, getSharedSessionGrant }
              : {}),
          }
        : machineParams.machineType === MachineType.Local
          ? {
              ...baseConfig,
              machineType: MachineType.Local,
              // Delegate reconnection to another owner (e.g. the Electron
              // main process) when the host says respawn is delegated.
              reconnectDelegated:
                this.isReconnectDelegated?.(MachineType.Local, url) ?? false,
            }
          : { ...baseConfig, machineType: MachineType.Ephemeral };

    const daemonClient = this.createClientForConfig(config);
    const client = new DaemonSessionController({
      sessionStateManager: this.sessionStateManager,
      config,
      daemonClient,
      // A reader starts from the pin the main transport trusts now, which a
      // rotation may have replaced since this controller was created, and
      // reports no adoption: the registration follows the main transport.
      // Give each ephemeral reader its own tracker (secureRetryTracker:
      // undefined) so reader disconnects/failures never clear connectedAt or
      // spend the main controller's violation budget.
      createReadClient: () =>
        this.createClientForConfig(
          config.machineType === MachineType.Computer && computerConfiguration
            ? {
                ...config,
                secureRetryTracker: undefined,
                trustedIdentity: computerConfiguration.trustedIdentity && {
                  pin: computerConfiguration.trustedIdentity.pin,
                  refresh: computerConfiguration.trustedIdentity.refresh,
                },
                plaintextTransportReason:
                  computerConfiguration.plaintextTransportReason,
              }
            : config
        ),
    });

    // Add to connections map
    this.connections.set(machineId, client);
    const registration: MachineConnectionRegistration = {
      daemonClient,
      actAsServiceAccountId,
      sharedSessionId,
      livenessProbeState: { usesLegacyConnectionProbe: false },
      ...(computerConfiguration ? { computerConfiguration } : {}),
    };
    this.connectionRegistrations.set(machineId, registration);
    client.on(ConnectionEvent.Connected, () => {
      registration.livenessProbeState.usesLegacyConnectionProbe = false;
    });
    client.on(ConnectionEvent.Disconnected, () => {
      this.markSessionsNotLoadedForMachine(machineId);
    });

    // Emit event to notify listeners about the new machine
    this.emit(DroidEvent.MachineAdded, machineId, client);

    return client;
  }

  /**
   * Mirrors a pin the transport adopted after a refresh into the registration,
   * so a caller that later supplies the rotated pin reuses this controller.
   * Only adoption counts: a refresh the transport abandoned must not move the
   * registration away from the pin the transport still trusts.
   */
  private trackIdentityRotation(
    trustedIdentity: TrustedComputerIdentity | null,
    configuration: ComputerConnectionConfiguration | undefined
  ): TrustedComputerIdentity | null {
    if (!trustedIdentity || !configuration) return trustedIdentity;
    const { refresh, onAdopted } = trustedIdentity;
    return {
      pin: trustedIdentity.pin,
      refresh,
      onAdopted: (pin) => {
        configuration.trustedIdentity = { pin, refresh };
        onAdopted?.(pin);
      },
    };
  }

  private getOrCreateSecureRetryTracker(
    machineId: string
  ): SecureChannelRetryTracker {
    let tracker = this.secureRetryTrackers.get(machineId);
    if (!tracker) {
      tracker = new SecureChannelRetryTracker();
      this.secureRetryTrackers.set(machineId, tracker);
    }
    return tracker;
  }

  /**
   * Resolve the DaemonClient for a controller, using the host-injected
   * transport when available and the default WebSocket transport otherwise.
   */
  private createClientForConfig(config: FactoryDaemonConfig): IDaemonClient {
    return (
      this.createDaemonClient?.(config) ??
      createWebSocketDaemonClientFromConfig(config)
    );
  }

  /**
   * Verify that the selected machine can complete a daemon RPC.
   *
   * Use before a user action when transport state may be stale. The relay
   * status RPC is constant-size and side-effect free. Older daemons fall back
   * to the session-list RPC until the next connection is established.
   *
   * Rejects with a timeout only when no frame arrived on the link during the
   * whole probe: a half-open socket shows nothing else, while a busy daemon
   * that answers late still sends other frames.
   */
  async verifyConnection(machineId: string): Promise<void> {
    const registration = this.connectionRegistrations.get(machineId);
    if (!registration) {
      throw new MachineNotFoundError('Machine not found.', { machineId });
    }
    await probeDaemonClientConnection({
      daemonClient: registration.daemonClient,
      machineId,
      sharedSessionId: registration.sharedSessionId,
      state: registration.livenessProbeState,
      timeoutMs: DEFAULT_LIVENESS_PROBE_TIMEOUT_MS,
      fallbackOnMethodNotFound: true,
    });
  }

  /**
   * Probe the selected machine and drop its controller when the link is dead.
   *
   * Only evidence of connection loss ({@link isConnectionLossError}) drops the
   * link. A daemon that answers at all, with an error or with a result the
   * client rejects, is reachable and stays: redialing cannot change what the
   * daemon says. The drop happens only while the probed controller is still
   * the registered one. An aborted `signal` rejects with its reason once the
   * probe settles and before anything is removed, so a caller that lost its
   * turn cannot drop a controller other holders use.
   *
   * @returns true when the probed link is gone (dropped here, replaced during
   * the probe, or never registered), so the caller must redial or adopt the
   * replacement; false when the probed controller is alive and still
   * registered.
   */
  async dropIfUnresponsive(
    machineId: string,
    { signal }: { signal?: AbortSignal } = {}
  ): Promise<boolean> {
    if (!this.hasMachine(machineId)) return true;
    const probed = this.getDaemonConnection(machineId);
    const [probe] = await Promise.allSettled([
      this.verifyConnection(machineId),
    ]);
    signal?.throwIfAborted();
    if (
      !this.hasMachine(machineId) ||
      this.getDaemonConnection(machineId) !== probed
    ) {
      return true;
    }
    if (probe.status === 'fulfilled' || !isConnectionLossError(probe.reason)) {
      return false;
    }
    logWarn('[Daemon] Connection probe lost the link; dropping it', {
      machineId,
      cause: probe.reason,
    });
    this.removeMachine(machineId);
    return true;
  }

  /**
   * Ensure a sandbox restart happens exactly once, even if called concurrently.
   * Multiple callers will wait for the same restart operation to complete.
   * This prevents rapid restart loops that hit systemd rate limits.
   */
  async ensureSandboxRestarted(
    machineId: string,
    restartFn: () => Promise<void>
  ): Promise<void> {
    const pending = this.pendingRestarts.get(machineId);
    if (pending) {
      logInfo('[Daemon] Restart already in progress, waiting', {
        machineId,
      });
      return pending;
    }

    const restartPromise = (async () => {
      try {
        await restartFn();
      } finally {
        this.pendingRestarts.delete(machineId);
      }
    })();

    this.pendingRestarts.set(machineId, restartPromise);
    return restartPromise;
  }

  /**
   * Check if a callback should be invoked based on deduplication key.
   * Marks the key as invoked if not already invoked.
   *
   * @returns true if callback should be invoked, false if already invoked
   */
  private shouldInvokeCallback({
    machineId,
    callbackKey,
    invokedKeys,
  }: {
    machineId: string;
    callbackKey: string | undefined;
    invokedKeys: Set<string>;
  }): boolean {
    if (!callbackKey) {
      return true; // No key = always invoke
    }

    if (invokedKeys.has(callbackKey)) {
      logInfo('[Daemon] Callback already invoked, skipping', {
        machineId,
        key: callbackKey,
      });
      return false;
    }

    // Mark as invoked
    invokedKeys.add(callbackKey);

    return true;
  }

  /**
   * Run a setup function for a machine, deduplicating concurrent calls.
   * If setup is already in progress for this machine, waits for it to complete.
   * This handles React StrictMode double-invocation and cross-context deduplication
   * (e.g., NewSession creating sandbox while ActiveSession tries to connect).
   *
   * The onComplete callback is invoked after setup finishes for ALL callers (both first
   * and subsequent). Callbacks are deduplicated by callbackKey to prevent duplicate side effects.
   *
   * @param setupFn - Function that performs the setup and returns DaemonSessionController
   * @param onComplete - Callback invoked with either client (success) or error (failure)
   * @param callbackKey - Optional key for deduplicating callback invocations
   * @returns The result of setupFn
   */
  async runSetup(
    machineId: string,
    setupFn: (
      signal: AbortSignal,
      generation: SetupGeneration
    ) => Promise<DaemonSessionController>,
    onComplete?: (
      result: { client: DaemonSessionController } | { error: Error }
    ) => Promise<void>,
    callbackKey?: string,
    forceFresh?: boolean,
    reuseConnectedAfterAbort?: boolean,
    onJoin?: (pending: SetupGeneration) => void
  ): Promise<DaemonSessionController> {
    const shouldReuseConnectedAfterAbort = reuseConnectedAfterAbort ?? true;
    const pending = this.setups.get(machineId)?.current;

    // forceFresh: cancel the in-flight setup so the user-initiated caller can
    // start a poll with its own full budget. If the pending setup happened to
    // succeed before we aborted, return its connected client so we don't
    // pointlessly tear down a working connection.
    if (pending && forceFresh) {
      logInfo('[Daemon] Aborting pending setup for a force-fresh connection', {
        machineId,
      });
      pending.setup.abort(new ConnectAttemptSupersededError());
      try {
        const drained = await pending.promise;
        if (pending.wait.signal.aborted) {
          throw new OperationCanceledError('connect machine', { machineId });
        }
        // Guard against a race where the original caller's completion
        // callback tore down the machine between resolve and our drain:
        // the drained client is no longer the one registered (or no
        // client is registered at all), so invoking onConnected against
        // it would dispatch RPCs through a destroyed transport. Route
        // the joining caller through onError so cleanupFailedSession
        // runs instead of producing a stuck Loading session.
        const currentlyRegistered = this.connections.get(machineId);
        const stillRegistered = currentlyRegistered === drained;
        if (
          shouldReuseConnectedAfterAbort &&
          drained.isFullyConnected() &&
          stillRegistered
        ) {
          if (
            this.shouldInvokeCallback({
              machineId,
              callbackKey,
              invokedKeys: pending.callbackKeys,
            }) &&
            onComplete
          ) {
            try {
              await onComplete({ client: drained });
            } catch (callbackError) {
              logWarn(
                '[Daemon] Completion callback threw exception (forceFresh drained success)',
                { machineId, key: callbackKey, cause: callbackError }
              );
            }
          }
          return drained;
        }
        if (drained.isFullyConnected() && !stillRegistered) {
          logWarn(
            '[Daemon] Drained client was removed during force-fresh drain, treating as failure',
            { machineId, key: callbackKey }
          );
          const removedError = new MetaError(
            'Connection setup completed but the client was removed before drain'
          );
          if (
            this.shouldInvokeCallback({
              machineId,
              callbackKey,
              invokedKeys: pending.callbackKeys,
            }) &&
            onComplete
          ) {
            try {
              await onComplete({ error: removedError });
            } catch (callbackError) {
              logWarn(
                '[Daemon] Completion callback threw exception (forceFresh drained removed)',
                { machineId, key: callbackKey, cause: callbackError }
              );
            }
          }
          throw removedError;
        }
      } catch (drainError) {
        // Recovery cancels the queued replacement too. Unlike cooperative
        // forceFresh, it must not start another setup after draining.
        if (pending.wait.signal.aborted) {
          const error = new OperationCanceledError('connect machine', {
            machineId,
          });
          if (
            this.shouldInvokeCallback({
              machineId,
              callbackKey,
              invokedKeys: pending.callbackKeys,
            }) &&
            onComplete
          ) {
            try {
              await onComplete({ error });
            } catch (callbackError) {
              logWarn('[Daemon] Canceled setup callback failed', {
                machineId,
                key: callbackKey,
                cause: callbackError,
              });
            }
          }
          throw error;
        }
        logWarn(
          '[Daemon] Pending setup rejected during force-fresh drain, starting fresh',
          { machineId, cause: drainError }
        );
      }
      // Fall through to first-caller path below with a fresh setupFn.
    }

    // Subsequent caller path - join existing setup
    if (pending && !forceFresh) {
      logInfo('[Daemon] Setup already in progress, waiting', {
        machineId,
      });
      onJoin?.(pending);

      try {
        const client = await pending.promise;

        // Check if this callback should be invoked (handles deduplication)
        if (
          !this.shouldInvokeCallback({
            machineId,
            callbackKey,
            invokedKeys: pending.callbackKeys,
          })
        ) {
          return client;
        }

        // Invoke this caller's post-setup callback (if provided)
        // Isolated in try/catch so callback exceptions don't affect connection result
        if (onComplete) {
          try {
            await onComplete({ client });
          } catch (callbackError) {
            logWarn(
              '[Daemon] Completion callback threw exception (joining caller success)',
              {
                machineId,
                key: callbackKey,
                cause: callbackError,
              }
            );
          }
        }

        return client;
      } catch (error) {
        // Setup failed - normalize error and handle both paths:
        // 1. Invoke onComplete to trigger user callbacks (onError)
        // 2. Re-throw to propagate error to caller's try/catch
        const normalizedError =
          error instanceof Error ? error : new Error(String(error));

        if (
          this.shouldInvokeCallback({
            machineId,
            callbackKey,
            invokedKeys: pending.callbackKeys,
          }) &&
          onComplete
        ) {
          // Isolated in try/catch so callback exceptions don't affect error propagation
          try {
            await onComplete({ error: normalizedError });
          } catch (callbackError) {
            logWarn(
              '[Daemon] Completion callback threw exception (joining caller error)',
              {
                machineId,
                key: callbackKey,
                cause: callbackError,
              }
            );
          }
        }

        // Re-throw to propagate error to this caller
        throw normalizedError;
      }
    }

    // Register the complete generation before setupFn can call back into the manager.
    this.cancelIdleReap(machineId);
    let resolve!: (client: DaemonSessionController) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<DaemonSessionController>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const generation: SetupGeneration = {
      promise,
      setup: new AbortController(),
      wait: new AbortController(),
      callbackKeys: new Set(),
    };
    const machineSetups = this.setups.get(machineId) ?? {
      draining: new Set<SetupGeneration>(),
    };
    if (machineSetups.current) {
      machineSetups.draining.add(machineSetups.current);
    }
    machineSetups.current = generation;
    this.setups.set(machineId, machineSetups);
    this.emit(ConnectionManagerEvent.SetupStateChanged, machineId);

    void (async () => {
      try {
        if (generation.wait.signal.aborted) {
          throw new OperationCanceledError('connect machine', { machineId });
        }
        const client = await this.awaitSetupUntilCallerCanceled(
          machineId,
          setupFn(generation.setup.signal, generation),
          generation.wait.signal
        );
        if (generation.wait.signal.aborted) {
          throw new OperationCanceledError('connect machine', { machineId });
        }

        if (callbackKey) generation.callbackKeys.add(callbackKey);
        if (onComplete) {
          try {
            await onComplete({ client });
          } catch (callbackError) {
            logWarn(
              '[Daemon] Completion callback threw exception (first caller success)',
              { machineId, key: callbackKey, cause: callbackError }
            );
          }
        }
        return client;
      } catch (error) {
        const normalizedError =
          error instanceof Error ? error : new Error(String(error));
        if (callbackKey) generation.callbackKeys.add(callbackKey);
        if (onComplete) {
          try {
            await onComplete({ error: normalizedError });
          } catch (callbackError) {
            logWarn(
              '[Daemon] Completion callback threw exception (first caller error)',
              { machineId, key: callbackKey, cause: callbackError }
            );
          }
        }
        throw normalizedError;
      } finally {
        machineSetups.draining.delete(generation);
        if (machineSetups.current === generation) {
          delete machineSetups.current;
        }
        if (
          !machineSetups.current &&
          machineSetups.draining.size === 0 &&
          this.setups.get(machineId) === machineSetups
        ) {
          this.setups.delete(machineId);
        }
        this.emit(ConnectionManagerEvent.SetupStateChanged, machineId);
        if (
          !this.destroyed &&
          !this.isSetupPending(machineId) &&
          (this.connectionRefCounts.get(machineId) ?? 0) === 0 &&
          !this.sessionStateManager.hasActiveSessionsForMachine(machineId)
        ) {
          this.scheduleIdleReap(machineId);
        }
      }
    })().then(resolve, reject);
    return await promise;
  }

  /**
   * Unified method to connect to any machine type.
   * Handles adding machine to registry (if needed) and establishing connection.
   *
   * Connection behavior varies by type:
   * - Local (TUI): Polls for connection (daemon may still be starting)
   * - Workspace (Remote): Polls for connection, restarts sandbox if needed
   * - Computer: Polls for connection with a shorter attempt budget
   *
   * Uses runSetup for automatic deduplication across contexts.
   * If setup is already in progress, waits for it to complete then invokes callbacks.
   *
   * @param machineId - The machine identifier
   * @param options - Connection options (discriminated by type)
   * @returns DaemonSessionController, usable for RPCs. Throws otherwise.
   */
  /**
   * Wraps a computer connect body in the shared COMPUTER_CONNECT span plus the
   * attempt-level SLI, so the already-connected fast path and the polling path
   * share one definition of surface/provider/span-attributes and cannot drift.
   */
  private traceComputerConnect(
    machineId: string,
    options: DroidComputerConnectionOptions,
    signal: AbortSignal,
    run: (
      context: ComputerConnectSliRunContext
    ) => Promise<DaemonSessionController>,
    connectIntent?: ComputerConnectIntentDial,
    generation?: SetupGeneration
  ): Promise<DaemonSessionController> {
    return OtelTracing.trace(
      SpanName.COMPUTER_CONNECT,
      async (span, traceContext) => {
        if (options.passiveCatalogDiscovery && generation) {
          generation.passiveCorrelation = { traceContext };
        }
        const effectiveIntent = connectIntent ?? options.connectIntent;
        const client = await recordComputerConnectSli(
          {
            surface: this.getComputerConnectSurface(),
            provider: options.providerType,
            computerId: options.computerId ?? machineId,
            // Passive discovery never wakes the Computer, so its offline
            // outcomes are expected whichever surface asked for it.
            attemptTrigger: options.passiveCatalogDiscovery
              ? ComputerConnectAttemptTrigger.CatalogDiscovery
              : options.connectAttemptTrigger,
            traceContext,
            span,
            signal,
            ...(effectiveIntent && {
              connectIntent: effectiveIntent,
            }),
          },
          (context) => {
            if (!options.passiveCatalogDiscovery || !generation) {
              return run(context);
            }
            const trackedContext: ComputerConnectSliRunContext = {
              ...context,
              setStartType: (startType) => {
                if (generation.passiveCorrelation) {
                  generation.passiveCorrelation = {
                    ...generation.passiveCorrelation,
                    startType,
                  };
                }
                context.setStartType(startType);
              },
            };
            return run(trackedContext);
          },
          (connectedClient) => connectedClient.isFullyConnected()
        );
        if (
          options.passiveCatalogDiscovery &&
          generation?.passiveCorrelation &&
          client.isFullyConnected()
        ) {
          this.connectIntents.updateOpenIntent(
            machineId,
            generation.passiveCorrelation
          );
        }
        return client;
      },
      {
        attributes: {
          [SpanAttribute.FACTORY_MACHINE_TYPE]: MachineType.Computer,
          ...getComputerSpanIdentity({
            computerId: options.computerId ?? machineId,
            provider: options.providerType,
          }),
        },
      }
    );
  }

  getComputerConnectSurface(): ClientUiSurface {
    return getDaemonClientSurface(this.clientType);
  }

  /** Shared tracker for user-visible computer connect intents on this manager. */
  getConnectIntentTracker(): ComputerConnectIntentTracker {
    return this.connectIntents;
  }

  /**
   * Marks whether a higher-level runtime (e.g. `ConnectionRuntime`) holds an
   * attachment on `machineId` and manages retryable intent lifetime.
   */
  setRuntimeManagedIntent(machineId: string, managed: boolean): void {
    if (managed) {
      this.runtimeManagedIntentMachines.add(machineId);
    } else {
      this.runtimeManagedIntentMachines.delete(machineId);
    }
  }

  /**
   * Trace/start-type correlation for an active passive reconnect on `machineId`,
   * so closing an already-open intent on `Ready` correlates to the passive dial
   * that succeeded rather than an earlier failed active dial.
   */
  getActivePassiveCorrelation(
    machineId: string
  ):
    | Pick<ComputerConnectDialOutcome, 'startType' | 'traceContext'>
    | undefined {
    return this.setups.get(machineId)?.current?.passiveCorrelation;
  }

  private beginConnectIntentDial(
    machineId: string,
    options: DroidComputerConnectionOptions
  ): ComputerConnectIntentDialHandle | undefined {
    try {
      return this.connectIntents.beginDial(machineId, {
        computerId: options.computerId ?? machineId,
        provider: options.providerType,
        attemptTrigger: options.connectAttemptTrigger,
      });
    } catch (error) {
      logWarn('[Daemon] Failed to open computer connect intent', {
        machineId,
        cause: error,
      });
      return undefined;
    }
  }

  /**
   * Wait for a setup until it settles or the caller is canceled.
   *
   * Caller cancellation only stops this caller waiting. The setup may be
   * shared with other consumers, so it keeps running and an unused
   * connection is reclaimed by the idle reap.
   */
  private awaitSetupUntilCallerCanceled(
    machineId: string,
    setup: Promise<DaemonSessionController>,
    signal: AbortSignal
  ): Promise<DaemonSessionController> {
    return new Promise<DaemonSessionController>((resolve, reject) => {
      const onAbort = () => {
        reject(new OperationCanceledError('connect machine', { machineId }));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      setup.then(
        (client) => {
          signal.removeEventListener('abort', onAbort);
          resolve(client);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(
            error instanceof Error
              ? error
              : new MetaError('Machine connection setup failed', {
                  machineId,
                  rejection: String(error),
                })
          );
        }
      );
      if (signal.aborted) onAbort();
    });
  }

  async connectMachine(
    machineId: string,
    options: EnsureConnectionOptions
  ): Promise<DaemonSessionController> {
    if (options.callerSignal?.aborted) {
      throw new OperationCanceledError('connect machine', { machineId });
    }
    if (this.destroyed) {
      throw new MetaError(
        'Cannot connect machine after manager was destroyed',
        {
          machineId,
        }
      );
    }

    const callbackKey = options.completionCallbacks?.callbackKey;
    const desiredIdentity = this.resolveConnectionIdentity(
      options.type === MachineType.Computer
        ? {
            actAsServiceAccountId: options.actAsServiceAccountId,
            sharedSessionId: options.sharedSessionId,
          }
        : {}
    );
    const isIdentityReplacement =
      machineId !== LOCAL_MACHINE_ID &&
      this.hasMachine(machineId) &&
      !connectionIdentitiesMatch(
        this.connectionRegistrations.get(machineId),
        desiredIdentity
      );
    const existingClient = this.connections.get(machineId);
    // A null identity never downgrades a pinned controller: the existing
    // trusted identity is kept for reuse and for any replacement controller.
    const trustedIdentity =
      options.type === MachineType.Computer
        ? (options.trustedIdentity ??
          (existingClient
            ? this.connectionRegistrations.get(machineId)?.computerConfiguration
                ?.trustedIdentity
            : undefined) ??
          null)
        : null;
    const candidateComputerConfiguration =
      options.type === MachineType.Computer
        ? {
            url: options.url,
            isManaged: options.isManaged,
            providerType: options.providerType,
            trustedIdentity,
          }
        : undefined;
    const isComputerConfigurationReplacement =
      candidateComputerConfiguration !== undefined &&
      existingClient !== undefined &&
      !computerConnectionConfigurationsMatch(
        this.connectionRegistrations.get(machineId)?.computerConfiguration,
        candidateComputerConfiguration
      );

    if (
      options.type === MachineType.Computer &&
      existingClient !== undefined &&
      !isComputerConfigurationReplacement
    ) {
      existingClient.updateComputerEnsureRunning(options.ensureRunning);
      existingClient.updateComputerPlaintextTransportReason?.(
        options.plaintextTransportReason
      );
      const existingConfig =
        this.connectionRegistrations.get(machineId)?.computerConfiguration;
      if (existingConfig && existingConfig.trustedIdentity === null) {
        existingConfig.plaintextTransportReason =
          options.plaintextTransportReason;
      }
    }

    const setup = this.runSetup(
      machineId,
      async (signal, generation) => {
        // A machine's act-as identity is baked into its controller's grant
        // minter at creation. If a reused machineId is asked to connect with a
        // different act-as target (including switching act-as on/off), tear down
        // the stale controller so it is recreated with the correct minter.
        // Otherwise a prior act-as registration stays sticky and a later
        // non-act-as connect would silently reuse the delegated identity.
        const identityChanged = !connectionIdentitiesMatch(
          this.connectionRegistrations.get(machineId),
          desiredIdentity
        );
        if (
          machineId !== LOCAL_MACHINE_ID &&
          this.hasMachine(machineId) &&
          (identityChanged || isComputerConfigurationReplacement)
        ) {
          logInfo(
            '[Daemon] Machine connection identity or configuration changed; recreating machine',
            {
              machineId,
              identityChanged,
              configurationChanged: isComputerConfigurationReplacement,
            }
          );
          this.removeMachine(machineId);
        }

        // Add machine if not already registered
        if (!this.hasMachine(machineId)) {
          const url =
            options.type === MachineType.Computer
              ? options.url
              : await this.resolveMachineUrl(machineId);
          const machineParams =
            options.type === MachineType.Computer
              ? {
                  machineType: options.type,
                  isManaged: options.isManaged,
                  providerType: options.providerType,
                  trustedIdentity,
                  ...(options.plaintextTransportReason
                    ? {
                        plaintextTransportReason:
                          options.plaintextTransportReason,
                      }
                    : {}),
                  ensureRunning: options.ensureRunning,
                  ...(options.actAsServiceAccountId
                    ? { actAsServiceAccountId: options.actAsServiceAccountId }
                    : {}),
                  ...(desiredIdentity.sharedSessionId
                    ? { sharedSessionId: desiredIdentity.sharedSessionId }
                    : {}),
                  ...(options.computerId
                    ? { computerId: options.computerId }
                    : {}),
                }
              : { machineType: options.type };
          this.addMachine(machineId, url, machineParams);
        }

        const daemonConnection = this.getDaemonConnection(machineId);

        // If already connected, return immediately
        if (daemonConnection.isFullyConnected()) {
          if (options.type === MachineType.Computer) {
            const dial =
              !options.passiveCatalogDiscovery &&
              this.connectIntents.hasOpenIntent(machineId)
                ? this.beginConnectIntentDial(machineId, options)
                : undefined;
            if (dial) {
              generation.intentDial = dial;
              if (options.onConnectIntentDial) {
                generation.callerSettlesIntent = true;
                options.onConnectIntentDial(dial);
              }
            }
            const client = await this.traceComputerConnect(
              machineId,
              options,
              signal,
              async (context) => {
                // The computer was already running before this episode, so
                // classify it warm without re-running `ensureRunning`.
                context.setStartType(ComputerConnectStartType.Warm);
                return daemonConnection;
              },
              dial,
              generation
            );
            if (dial && !generation.callerSettlesIntent) {
              if (signal.reason instanceof ConnectAttemptSupersededError) {
                dial.settle({ kind: 'superseded' });
              } else {
                dial.settle(
                  client.isFullyConnected()
                    ? { kind: 'ready' }
                    : {
                        kind: 'failed',
                        blocked:
                          !this.runtimeManagedIntentMachines.has(machineId),
                      }
                );
              }
            }
            return client;
          }
          return daemonConnection;
        }

        // Handle connection based on type
        // Pass lifecycle callbacks to connectWithPolling (onBeforeConnect, onBeforeRestart)
        if (options.type === MachineType.Local) {
          return await this.connectWithPolling(machineId, daemonConnection, {
            machineType: options.type,
            maxPollAttempts: MACHINE_TYPE_CONFIG[options.type].maxPollAttempts,
            onBeforeConnect: options.lifecycleCallbacks?.onBeforeConnect,
            onConnectionAttempt:
              options.lifecycleCallbacks?.onConnectionAttempt,
            signal,
          });
        }

        if (options.type === MachineType.Computer) {
          // Reset the machine's secure failure tracker only when an explicit
          // retry is actually about to dial (after identity/config checks and
          // after any warm-reuse early return), never on routine warm reuse.
          if (options.resetSecureFailureState) {
            this.secureRetryTrackers.get(machineId)?.resetForExplicitRetry();
          }
          const dial = !options.passiveCatalogDiscovery
            ? this.beginConnectIntentDial(machineId, options)
            : undefined;
          if (dial) {
            generation.intentDial = dial;
            if (options.onConnectIntentDial) {
              generation.callerSettlesIntent = true;
              options.onConnectIntentDial(dial);
            }
          }
          try {
            const client = await this.traceComputerConnect(
              machineId,
              options,
              signal,
              async (context) =>
                await daemonConnection.withConnectAttemptContext(
                  context,
                  async () =>
                    await this.connectWithPolling(machineId, daemonConnection, {
                      machineType: options.type,
                      maxPollAttempts: options.passiveCatalogDiscovery
                        ? PASSIVE_CATALOG_DISCOVERY_MAX_POLL_ATTEMPTS
                        : MACHINE_TYPE_CONFIG[options.type].maxPollAttempts,
                      ...(options.passiveCatalogDiscovery
                        ? {
                            stopOnRetryableErrors:
                              PASSIVE_CATALOG_DISCOVERY_STOP_ON_RETRYABLE_ERRORS,
                          }
                        : {}),
                      onBeforeConnect:
                        options.lifecycleCallbacks?.onBeforeConnect,
                      onConnectionAttempt:
                        options.lifecycleCallbacks?.onConnectionAttempt,
                      signal,
                    })
                ),
              dial,
              generation
            );
            if (dial && !generation.callerSettlesIntent) {
              if (signal.reason instanceof ConnectAttemptSupersededError) {
                dial.settle({ kind: 'superseded' });
              } else {
                dial.settle(
                  client.isFullyConnected()
                    ? { kind: 'ready' }
                    : {
                        kind: 'failed',
                        blocked:
                          !this.runtimeManagedIntentMachines.has(machineId),
                      }
                );
              }
            }
            return client;
          } catch (error) {
            if (dial && !generation.callerSettlesIntent) {
              if (signal.reason instanceof ConnectAttemptSupersededError) {
                dial.settle({ kind: 'superseded' });
              } else {
                dial.settle({
                  kind: 'failed',
                  blocked: !this.runtimeManagedIntentMachines.has(machineId),
                });
              }
            }
            throw error;
          }
        }

        // Ephemeral (workspace): Poll for connection, restart sandbox if needed
        return await this.connectWithPolling(machineId, daemonConnection, {
          machineType: options.type,
          maxPollAttempts: MACHINE_TYPE_CONFIG[options.type].maxPollAttempts,
          restartAndWait: options.restartAndWait,
          onBeforeConnect: options.lifecycleCallbacks?.onBeforeConnect,
          onConnectionAttempt: options.lifecycleCallbacks?.onConnectionAttempt,
          onBeforeRestart: options.lifecycleCallbacks?.onBeforeRestart,
          signal,
        });
      },
      // Completion callback for all callers (invoked after setup completes)
      async (result) => {
        if ('error' in result) {
          // Setup failed
          await options.completionCallbacks?.onError?.(result.error);
        } else if (result.client.isFullyConnected()) {
          // Setup succeeded and client is connected. Route onConnected
          // exceptions to onError so callers that registered cleanup
          // (e.g. NewSession.submit's cleanupFailedSession) actually run
          // when post-connect work like initializeSession fails — without
          // this the error gets swallowed by runSetup's outer try/catch.
          try {
            await options.completionCallbacks?.onConnected?.(result.client);
          } catch (onConnectedError) {
            const normalized =
              onConnectedError instanceof Error
                ? onConnectedError
                : new Error(String(onConnectedError));
            logWarn('[Daemon] onConnected callback threw; routing to onError', {
              cause: normalized,
            });
            await options.completionCallbacks?.onError?.(normalized);
            return;
          }
          if (!result.client.isFullyConnected()) {
            await options.completionCallbacks?.onError?.(
              createConnectionFailure(ConnectionFailureReason.ConnectionLost)
            );
          }
        } else {
          await options.completionCallbacks?.onError?.(
            createConnectionFailure(ConnectionFailureReason.ConnectionLost)
          );
        }
      },
      callbackKey,
      options.forceFresh ||
        isIdentityReplacement ||
        isComputerConfigurationReplacement,
      !isIdentityReplacement && !isComputerConfigurationReplacement,
      (joined) => {
        if (options.type !== MachineType.Computer) return;
        if (options.onConnectIntentDial && joined.intentDial) {
          joined.callerSettlesIntent = true;
          options.onConnectIntentDial(joined.intentDial);
        }
      }
    );

    const client = options.callerSignal
      ? await this.awaitSetupUntilCallerCanceled(
          machineId,
          setup,
          options.callerSignal
        )
      : await setup;

    // An operation whose lifetime ended while the connection was being
    // established must not go on to use it; the connection stays for others.
    if (options.callerSignal?.aborted) {
      throw new OperationCanceledError('connect machine', { machineId });
    }

    if (!client.isFullyConnected()) {
      throw createConnectionFailure(ConnectionFailureReason.ConnectionLost);
    }

    return client;
  }

  /**
   * Unified polling connection for Local and Workspace types.
   * Polls until connected, optionally restarting the sandbox on failure (Workspace only).
   *
   * Lifecycle callbacks (onBeforeConnect, onBeforeRestart) are invoked during setup.
   * Success/failure callbacks (onConnected, onError) are handled by runSetup after completion.
   */
  private async connectWithPolling(
    machineId: string,
    client: DaemonSessionController,
    options: {
      machineType: MachineType;
      maxPollAttempts: number;
      restartAndWait?: () => Promise<void>;
      onBeforeConnect?: () => void | Promise<void>;
      onConnectionAttempt?: (progress: ConnectionAttemptProgress) => void;
      onBeforeRestart?: () => void | Promise<void>;
      signal?: AbortSignal;
      stopOnRetryableErrors?: readonly ConnectionFailureReason[];
    }
  ): Promise<DaemonSessionController> {
    await options.onBeforeConnect?.();

    if (options.restartAndWait) {
      // Try once, restart if needed, then poll
      let initialConnected = false;
      try {
        await client.attemptInitialConnection();
        initialConnected = true;
      } catch (err) {
        logWarn('[Daemon] Initial daemon connection failed, will try restart', {
          cause: err,
        });
      }

      if (initialConnected) {
        return client;
      }

      await options.onBeforeRestart?.();
      await this.ensureSandboxRestarted(machineId, options.restartAndWait);
      await options.onBeforeConnect?.();
    }

    const connected = await client.pollUntilConnected({
      maxAttempts: options.maxPollAttempts,
      signal: options.signal,
      preConnectionAttempt: options.onConnectionAttempt,
      stopOnRetryableErrors: options.stopOnRetryableErrors,
    });
    if (!connected) {
      throw classifyPollExhaustedFailure(
        client.getConnectionStatus?.().lastConnectionFailure ?? null,
        options.machineType
      );
    }

    return client;
  }

  /**
   * Register a holder of the given machine's connection. Increments the ref
   * count and cancels any pending idle reap so a warm connection scheduled for
   * teardown is rescued the moment a new holder (re)acquires it. Callers must
   * pair every acquire with exactly one {@link releaseConnection}.
   */
  acquireConnection(machineId: string): void {
    const next = (this.connectionRefCounts.get(machineId) ?? 0) + 1;
    this.connectionRefCounts.set(machineId, next);
    this.cancelIdleReap(machineId);
  }

  /**
   * Drop a holder of the given machine's connection. When the last holder
   * releases (ref count hits zero) the connection is left warm and an idle-reap
   * timer is armed; the connection is only destroyed once the grace period
   * elapses AND no real session is still bound to it (see {@link reapIfIdle}).
   * Never destroys synchronously, so a leave-and-return round-trip inside the
   * grace window reuses the live controller.
   */
  releaseConnection(machineId: string): void {
    const current = this.connectionRefCounts.get(machineId) ?? 0;
    if (current <= 0) {
      this.connectionRefCounts.delete(machineId);
      return;
    }
    const next = current - 1;
    if (next > 0) {
      this.connectionRefCounts.set(machineId, next);
      return;
    }
    this.connectionRefCounts.delete(machineId);
    this.scheduleIdleReap(machineId);
  }

  /**
   * Cancel an abandoned setup and remove its controller as soon as the setup
   * settles. Active holders or bound sessions always win a release race.
   */
  cancelSetupIfIdle(machineId: string): void {
    if (
      (this.connectionRefCounts.get(machineId) ?? 0) > 0 ||
      this.sessionStateManager.hasActiveSessionsForMachine(machineId)
    ) {
      return;
    }

    const setups = this.setups.get(machineId);
    if (!setups) {
      this.removeMachine(machineId);
      return;
    }
    const generations = [
      ...(setups.current ? [setups.current] : []),
      ...setups.draining,
    ];
    for (const generation of generations) generation.setup.abort();
    void Promise.allSettled(
      generations.map((generation) => generation.promise)
    ).finally(() => {
      if (
        (this.connectionRefCounts.get(machineId) ?? 0) > 0 ||
        this.isSetupPending(machineId) ||
        this.sessionStateManager.hasActiveSessionsForMachine(machineId)
      ) {
        return;
      }
      this.removeMachine(machineId);
    });
  }

  /** Recovery cancels every live generation and disconnects its controller. */
  cancelSetupAndDisconnect(machineId: string): void {
    const setups = this.setups.get(machineId);
    if (setups) {
      for (const generation of [
        ...(setups.current ? [setups.current] : []),
        ...setups.draining,
      ]) {
        generation.setup.abort();
        generation.wait.abort();
      }
    }
    this.removeMachine(machineId);
  }

  /**
   * Arm the idle-reap timer for a machine, replacing any existing timer. The
   * local connection is never reaped (removeMachine refuses it), so skip it.
   */
  private scheduleIdleReap(machineId: string): void {
    if (machineId === LOCAL_MACHINE_ID) {
      return;
    }
    this.cancelIdleReap(machineId);
    const timer = setTimeout(() => {
      this.idleReapTimers.delete(machineId);
      this.reapIfIdle(machineId);
    }, DaemonConnectionManager.IDLE_GRACE_PERIOD_MS);
    this.idleReapTimers.set(machineId, timer);
  }

  /**
   * Cancel a pending idle-reap timer for a machine, if any.
   */
  private cancelIdleReap(machineId: string): void {
    const timer = this.idleReapTimers.get(machineId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.idleReapTimers.delete(machineId);
    }
  }

  /**
   * Destroy a machine's connection only if it is truly idle: no holder has
   * re-acquired it (ref count still zero), no connection setup is in flight,
   * and no real session is still bound to it. Throwaway pre-init sessions are
   * ignored by hasActiveSessionsForMachine, so a connection whose only user was
   * an abandoned pre-init is reaped, while one with a live/backgrounded session
   * is left warm. In-flight setup is honored because some callers (e.g.
   * useCreateAutomationV2) connect before marking their session loading, so the
   * refcount/session checks alone would let an already-armed reaper destroy the
   * controller mid-setup.
   */
  private reapIfIdle(machineId: string): void {
    if ((this.connectionRefCounts.get(machineId) ?? 0) > 0) {
      return;
    }
    if (this.isSetupPending(machineId)) {
      return;
    }
    if (this.sessionStateManager.hasActiveSessionsForMachine(machineId)) {
      return;
    }
    this.removeMachine(machineId);
  }

  /**
   * Roll back session load state after a machine-wide disconnect.
   */
  markSessionsNotLoadedForMachine(machineId: string): void {
    this.sessionStateManager.markSessionsNotLoadedForMachine(machineId);
  }

  /**
   * Remove a machine connection.
   *
   * Only the connection is torn down: the machine's session state (managers,
   * pending prompts) stays in the shared MultiSessionStateManager because
   * machine removal is connection churn that recreates the machine (act-as
   * target change, computer switching) while its daemon still holds the
   * sessions. Session state is instead cleared per-session on close
   * ({@link MultiSessionStateManager.removeSession}).
   *
   * Holder ref counts survive removal for the same reason: holders are scoped
   * to their own lifetimes, not to one controller, and each still owes its
   * {@link releaseConnection}. Dropping the count here would let a newer
   * holder's release arm the idle reaper against a replacement controller
   * that earlier holders still use.
   */
  removeMachine(machineId: string): boolean {
    if (machineId === LOCAL_MACHINE_ID) {
      logWarn('[Daemon] Cannot remove local connection');
      return false;
    }

    const client = this.connections.get(machineId);
    if (client) {
      const machineInfo = client.getMachineInfo();
      if (machineInfo) this.lastMachineInfo.set(machineId, machineInfo);
      // Destroying the controller severs every open session bound to it. Roll
      // those sessions back to NotLoaded first so the reconnect/remount path
      // drives a fresh loadSession instead of trusting a stale Loaded state and
      // leaving them hung "as if disconnected" while the machine is still up.
      this.markSessionsNotLoadedForMachine(machineId);
      client.destroy(); // Destroy client to clean up timers and event listeners
      this.connections.delete(machineId);

      // Clean up per-machine state
      this.connectionRegistrations.delete(machineId);
      this.pendingRestarts.delete(machineId);
      this.cancelIdleReap(machineId);

      // Emitted after the controller is destroyed and deregistered so
      // listeners (e.g. a ControllerEventAggregator attachment) observe the
      // machine as already gone.
      this.emit(DroidEvent.MachineRemoved, machineId);

      logInfo('[Daemon] Removed machine', {
        machineId,
      });
      return true;
    }

    return false;
  }

  /**
   * Tear down the entire manager: destroy every controller (including the
   * local connection that removeMachine() refuses to drop), abort in-flight
   * setups, clear all per-machine bookkeeping, and drop event listeners.
   *
   * Called when the hosting surface tears the manager down (e.g. the web
   * DroidConnectionProvider unmounts on a key-driven remount for onboarding
   * flip or org switch). Without this, the old controller and its
   * preload daemon:message listener leak, so each daemon message fans out to
   * every leaked controller and the ones lacking the session log
   * "Auto-cancelling permission request for unknown session". Idempotent.
   */
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;

    for (const setups of this.setups.values()) {
      for (const aborter of [
        ...(setups.current ? [setups.current] : []),
        ...setups.draining,
      ]) {
        aborter.setup.abort();
        aborter.wait.abort();
      }
    }

    for (const timer of this.idleReapTimers.values()) {
      clearTimeout(timer);
    }
    this.idleReapTimers.clear();
    this.connectionRefCounts.clear();

    // Deregister the whole fleet before destroying and announcing, so
    // MachineRemoved listeners observe the same "already gone" ordering
    // removeMachine() guarantees.
    const connections = [...this.connections.entries()];
    this.connections.clear();
    for (const [machineId, client] of connections) {
      try {
        client.destroy();
      } catch (error) {
        logWarn('[Daemon] Failed to destroy client during teardown', {
          machineId,
          cause: error,
        });
      }
      this.emit(DroidEvent.MachineRemoved, machineId);
    }
    this.setups.clear();
    this.connectIntents.destroy();
    this.runtimeManagedIntentMachines.clear();
    this.pendingRestarts.clear();
    this.connectionRegistrations.clear();
    this.lastMachineInfo.clear();
    this.secureRetryTrackers.clear();

    this.removeAllListeners();

    logInfo('[Daemon] Connection manager destroyed');
  }

  /**
   * Whether {@link destroy} has run. Callers that kicked off an async connect
   * before awaiting an unrelated promise (e.g. token minting) should re-check
   * this before invoking {@link connectMachine}, since the manager can be torn
   * down mid-await during a boot-time mount/remount.
   */
  isDestroyed(): boolean {
    return this.destroyed;
  }

  /**
   * Disconnect a specific machine
   */
  disconnectMachine(machineId: string): void {
    const client = this.getDaemonConnection(machineId);
    client.disconnect();
    logInfo(`[Daemon] Disconnected machine`, { machineId });
  }

  async logoutLocalDaemon(): Promise<void> {
    const client = this.connections.get(LOCAL_MACHINE_ID);
    if (!client?.isFullyConnected()) {
      return;
    }

    await client.logout();
  }

  /**
   * Get all active connections
   */
  getConnections(): Map<string, DaemonSessionController> {
    return new Map(this.connections);
  }

  /** Explicit menu-close refresh, scoped to the identity whose connectors changed. */
  async refreshConnectorToolCatalog({
    serviceAccountId,
  }: {
    serviceAccountId?: string;
  } = {}): Promise<void> {
    await Promise.all(
      [...this.connections].map(async ([machineId, client]) => {
        if (
          !client.isFullyConnected() ||
          this.connectionRegistrations.get(machineId)?.actAsServiceAccountId !==
            serviceAccountId
        ) {
          return;
        }
        try {
          await client.refreshConnectorToolCatalog();
        } catch (error) {
          // A disconnected or older daemon must not prevent the other sends.
          logWarn('[Daemon] Failed to refresh connector tool catalogs', {
            machineId,
            cause: error,
          });
        }
      })
    );
  }

  subscribeToSessionTagSnapshotUpdates = (
    onStoreChange: () => void
  ): (() => void) => {
    const events = [
      DroidEvent.SessionSettingsUpdated,
      DroidEvent.SessionTitleUpdated,
      DroidEvent.SessionLoaded,
    ] as const;
    const aggregator = new ControllerEventAggregator();
    for (const event of events) {
      aggregator.on(event, onStoreChange);
    }
    const detach = aggregator.attachManager(this, events);
    this.on(DroidEvent.MachineAdded, onStoreChange);
    this.on(DroidEvent.MachineRemoved, onStoreChange);
    return () => {
      this.off(DroidEvent.MachineAdded, onStoreChange);
      this.off(DroidEvent.MachineRemoved, onStoreChange);
      detach();
      aggregator.removeAllListeners();
    };
  };

  getMachineType(machineId: string): MachineType | undefined {
    return this.connections.get(machineId)?.getMachineType();
  }

  /**
   * Service account this machine's connection authenticates as through an
   * act-as grant, or undefined when the connection runs as the user or the
   * machine is unknown. The daemon on such a machine serves every session it
   * owns, so callers use this to tell the service account's sessions apart
   * from the user's own.
   */
  getActAsServiceAccountId(machineId: string): string | undefined {
    return this.connectionRegistrations.get(machineId)?.actAsServiceAccountId;
  }

  /**
   * The one shared session this machine's connection is limited to through a
   * member grant, or undefined for every other connection. The daemon serves
   * only that session and chat methods on such a connection.
   */
  getSharedSessionId(machineId: string): string | undefined {
    return this.connectionRegistrations.get(machineId)?.sharedSessionId;
  }

  /**
   * Whether this machine's registered controller authenticates as the given
   * identity, so a caller can reuse it instead of connecting. False for an
   * unknown machine. A mismatch means `connectMachine` replaces the controller.
   */
  matchesConnectionIdentity(
    machineId: string,
    identity: Partial<ConnectionIdentity>
  ): boolean {
    const registration = this.connectionRegistrations.get(machineId);
    return (
      registration !== undefined &&
      connectionIdentitiesMatch(
        registration,
        this.resolveConnectionIdentity(identity)
      )
    );
  }

  /**
   * Machine id for a member's connection to one shared session on a Computer.
   * A member grant reaches only its own session, so each shared session gets
   * its own controller rather than replacing another session's controller on
   * the same Computer. Connect under this id with the Computer as
   * `computerId`. Neither id may contain `/`, which separates them.
   */
  static getSharedSessionMachineId(
    computerId: string,
    sessionId: string
  ): string {
    return `${computerId}/${sessionId}`;
  }

  /**
   * The Computer a Computer connection's machine id reaches: the id itself,
   * or the Computer of a member connection keyed by
   * {@link getSharedSessionMachineId}. Computer-wide state such as recovery
   * is kept under this id.
   */
  static getMachineComputerId(machineId: string): string {
    return (
      DaemonConnectionManager.parseSharedSessionMachineId(machineId)
        ?.computerId ?? machineId
    );
  }

  /**
   * The Computer and session a member connection id built by
   * {@link getSharedSessionMachineId} names, or undefined for any other
   * machine id. This reads the id alone: unlike the instance
   * {@link getSharedSessionId}, it does not say a connection is registered
   * or granted.
   */
  static parseSharedSessionMachineId(
    machineId: string
  ): { computerId: string; sessionId: string } | undefined {
    const separator = machineId.indexOf('/');
    return separator === -1
      ? undefined
      : {
          computerId: machineId.slice(0, separator),
          sessionId: machineId.slice(separator + 1),
        };
  }

  /** Whether the machine id keys a member connection. */
  static isSharedSessionMachineId(machineId: string): boolean {
    return (
      DaemonConnectionManager.parseSharedSessionMachineId(machineId) !==
      undefined
    );
  }

  /**
   * Compares two requested identities as given, without the manager's
   * normalization. Use {@link matchesConnectionIdentity} to compare against a
   * registered controller.
   */
  static connectionIdentitiesMatch(
    current: Partial<ConnectionIdentity> | undefined,
    desired: Partial<ConnectionIdentity>
  ): boolean {
    return connectionIdentitiesMatch(current, desired);
  }

  /**
   * The identity a controller created for this request would register: act-as
   * wins over a member grant, and a member grant needs a minter.
   */
  private resolveConnectionIdentity(
    identity: Partial<ConnectionIdentity>
  ): ConnectionIdentity {
    const { actAsServiceAccountId } = identity;
    return {
      actAsServiceAccountId,
      sharedSessionId:
        !actAsServiceAccountId && this.sharedSessionGrantMinter
          ? identity.sharedSessionId
          : undefined,
    };
  }

  /**
   * Get list of all machine IDs
   */
  getMachineIds(): string[] {
    return Array.from(this.connections.keys());
  }

  /**
   * Get the shared session state manager
   */
  getMultiSessionStateManager(): MultiSessionStateManager {
    return this.sessionStateManager;
  }

  /**
   * Get machine information for a specific machine
   * Returns null if machine not found or if connection status not yet received
   */
  getMachineInfo(machineId: string): MachineInfo | null {
    const client = this.connections.get(machineId);
    if (!client) {
      return null;
    }
    return client.getMachineInfo();
  }

  /**
   * The machine's live report, or the last one it sent before its connection
   * was removed. Null for a machine that has never reported.
   */
  getLastKnownMachineInfo(machineId: string): MachineInfo | null {
    return (
      this.getMachineInfo(machineId) ??
      this.lastMachineInfo.get(machineId) ??
      null
    );
  }

  getConnectionStatus(machineId: string): ConnectionStatus {
    const client = this.connections.get(machineId);
    if (!client) {
      throw new MachineNotFoundError(
        'Machine not found. Use addMachine() first.',
        {
          machineId,
        }
      );
    }

    return client.getConnectionStatus();
  }

  /**
   * Add an optimistic session to the sidebar before the daemon confirms it.
   * Emits event for useDaemonSessionSync to add to openedSessions state.
   */
  addOptimisticSession(data: OptimisticSessionData): void {
    this.emit(DroidEvent.OptimisticSessionAdded, data);
  }

  /**
   * Remove an optimistic session from the sidebar.
   * Emits event for useDaemonSessionSync to remove from openedSessions state.
   */
  removeOptimisticSession(sessionId: string): void {
    this.emit(DroidEvent.OptimisticSessionRemoved, sessionId);
  }
}
