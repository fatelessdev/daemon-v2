import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  ComputerConnectAttemptTrigger,
  DroidEvent,
  OperationCanceledError,
  type DaemonSessionController,
} from '@factory/daemon-sdk';
import {
  ConnectionEvent,
  DaemonConnectionManager,
  MultiSessionStateManager,
  trustedIdentityFromComputerResponse,
} from '@factory/daemon-sdk/session';
import {
  MachineType,
  type DaemonSessionNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  SessionNotificationType,
  type AgentTurnCompletionReason,
} from '@factory/droid-sdk-core/protocol/droid';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getAuthToken } from '@factory/runtime/auth';
import { getFlag } from '@factory/runtime/feature-flags';
import { getComputerConnectionInfo } from '@factory/utils/computers';
import { summarizeSessionToolUsage } from '@factory/utils/session';

import {
  getComputerById,
  getComputerByName,
  listComputers,
} from '@/api/computer';
import { getRelayActiveOrganizationId } from '@/entrypoints/computer/connection';
import { getRuntimeAuthConfig } from '@/environment';
import {
  bindAgentRuntimeScope,
  getAgentRuntimeScope,
  getAgentScopedService,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import {
  ensureComputerRunning,
  forgetCompletedComputerWake,
  wakeComputer,
} from '@/services/computer/ensureComputerRunning';
import {
  ComputerConnectIntent,
  ComputerConnectionPhase,
} from '@/services/daemon/enums';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import type {
  ComputerConnectionStatus,
  ComputerViewDialOptions,
  RemoteLinkHealth,
} from '@/services/daemon/types';
import { getSessionService } from '@/services/SessionService';
import {
  getTaskInvocationByChildSessionId,
  getTaskInvocationForChildTurn,
  updateTaskInvocationResultById,
} from '@/services/task-invocations/taskInvocationStore';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import {
  readSessionFinalTextFromState,
  readSessionTurnFinalTextFromMessages,
} from '@/utils/sessionStateProgress';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

import type { Computer } from '@factory/common/api/v0/computers';

const REMOTE_SERVICE_SHUTDOWN_HOOK_TIMEOUT_MS = 3_000;

type EnsureRunning = (computerId: string) => Promise<{ wasRestarted: boolean }>;

const skipWake: EnsureRunning = async () => ({ wasRestarted: false });

/**
 * Controller events every remote computer's controller feeds into the TUI
 * adapter's ControllerEventAggregator. Unlike the local controller's list
 * (LOCAL_CONTROLLER_AGGREGATED_EVENTS in TuiDaemonAdapter), this one
 * includes PermissionRequested: external permissions are invisible to the
 * local controller's own fan-out and need the adapter's replay record.
 */
const REMOTE_CONTROLLER_AGGREGATED_EVENTS = [
  DroidEvent.SessionNotification,
  DroidEvent.PermissionRequested,
  DroidEvent.PermissionResolved,
  DroidEvent.AskUserRequested,
  DroidEvent.AskUserResolved,
  DroidEvent.PickOptionsRequested,
  DroidEvent.PickOptionsResolved,
  DroidEvent.SessionArchiveStateChanged,
  DroidEvent.WorktreeBranchChanged,
  DroidEvent.McpStatusChanged,
  DroidEvent.McpAuthCompleted,
  DroidEvent.CronStateChanged,
] as const;

/**
 * Connects delegated sessions to remote computers' daemons over the relay.
 *
 * Owns a CLI-side {@link DaemonConnectionManager} whose controllers share the
 * TUI adapter's MultiSessionStateManager, so remote subagent sessions are
 * observable through the same state surface as local ones. Remote controller
 * events flow through the TUI adapter's ControllerEventAggregator (attached
 * to this service's connection manager), and responses plus session-id-only
 * lifecycle calls are routed back to the owning computer's controller by the
 * TUI adapter, which reads session ownership from the shared state manager
 * and resolves controllers through this service's shared connection manager.
 *
 * The Droids view dials computers through the same manager; when to dial,
 * sharing, and failure cooldowns are MachineInventory's policy.
 */
export class RemoteComputerDaemonService {
  private readonly ownerScope = getAgentRuntimeScope();

  private readonly getAdapter = bindAgentRuntimeScope(getTuiDaemonAdapter);

  private manager: DaemonConnectionManager | null = null;

  private readonly dispatchManagers = new Set<DaemonConnectionManager>();

  private detachControllerEvents: (() => void) | null = null;

  private unsubscribeTurnStats: (() => void) | null = null;

  private unregisterDelegatedConnectionManager: (() => void) | null = null;

  private detachConnectionStatus: (() => void) | null = null;

  /**
   * What the shared manager's controllers call before dialing a managed
   * computer, per machine. Controllers keep calling it on reconnect, so a
   * Droids view discovery must not replace a policy that wakes.
   */
  private readonly ensureRunningByMachine = new Map<string, EnsureRunning>();

  /** The latest Droids view dial per machine, until it settles. */
  private readonly viewDials = new Map<
    string,
    Pick<ComputerViewDialOptions, 'wake' | 'passive' | 'onWaking'>
  >();

  private readonly connectionListeners = new Set<() => void>();

  /**
   * The computers the Droids view lists, set once it opens and until
   * {@link destroy}; only these are held.
   */
  private viewMachineIds: ReadonlySet<string> | null = null;

  /** Open Droids views, which hold every computer's connection. */
  private openViewHolders = 0;

  /** The computers of the mission the roster follows. */
  private missionMachineIds: ReadonlySet<string> = new Set();

  /**
   * Machines whose connection is kept from the idle reap for the Droids view
   * or the mission roster.
   */
  private readonly heldConnections = new Set<string>();

  /**
   * Resolve a Task `machine_name` argument to a computer: exact backend name
   * lookup first, then a case-insensitive name or id match over the org's
   * computer list. The list includes unlisted computers, such as those
   * created from a template, so their delegated sessions stay reachable.
   */
  async resolveComputer(name: string): Promise<Computer | null> {
    const exact = await getComputerByName(name);
    if (exact) {
      return exact;
    }
    const { computers } = await listComputers({ includeUnlisted: true });
    const target = name.toLowerCase();
    return (
      computers.find(
        (computer) =>
          computer.id === name || computer.name.toLowerCase() === target
      ) ?? null
    );
  }

  /**
   * Connect to a computer's daemon (waking it if needed) and return the
   * controller bound to it.
   */
  async getControllerForComputer(
    computer: Computer,
    options?: { signal?: AbortSignal }
  ): Promise<DaemonSessionController> {
    this.ensureRunningByMachine.set(computer.id, ensureComputerRunning);
    const viewDial = this.viewDials.get(computer.id);
    // A passive dial still in the map would keep this connect from waking.
    if (viewDial?.passive) this.viewDials.delete(computer.id);
    return this.connectComputer(computer, {
      // A discovery dial gives up on a paused computer; this caller needs the
      // wake, so it must not join that dial.
      forceFresh: viewDial?.wake === false,
      signal: options?.signal,
    });
  }

  /**
   * The controller for a computer that is already connected, or null.
   *
   * Strictly passive: no manager creation, computer lookup, authentication,
   * connect, or wake. A caller that must not cause remote work uses this to
   * find out whether a reachable connection happens to exist; null means
   * "not reachable without connecting", never "the computer is gone".
   */
  getConnectedControllerForMachineId(
    machineId: string
  ): DaemonSessionController | null {
    return this.manager?.getConnectedMachine(machineId) ?? null;
  }

  /**
   * Dial a computer for the Droids view. Without `wake`, a paused computer
   * isn't woken, and a machine with no wake policy of its own keeps not
   * waking on later redials. A wake doesn't leave a wake policy behind.
   */
  async connectComputerForView(
    computer: Computer,
    { wake, passive, forceFresh, onWaking }: ComputerViewDialOptions
  ): Promise<DaemonSessionController> {
    const manager = this.getManager();
    if (wake) {
      this.ensureRunningByMachine.set(computer.id, wakeComputer);
    } else if (
      !this.ensureRunningByMachine.has(computer.id) ||
      !(manager.hasMachine(computer.id) || manager.isSetupPending(computer.id))
    ) {
      this.ensureRunningByMachine.set(computer.id, skipWake);
    }
    const dial = { wake, passive, onWaking };
    this.viewDials.set(computer.id, dial);
    const isCurrent = () => this.viewDials.get(computer.id) === dial;
    try {
      return await this.connectComputer(computer, {
        discover: !wake,
        forceFresh,
      });
    } finally {
      if (isCurrent()) {
        this.viewDials.delete(computer.id);
        if (
          wake &&
          this.ensureRunningByMachine.get(computer.id) === wakeComputer
        ) {
          // The machine stays registered once dialed, so without this a later
          // discovery dial would wake it again.
          this.ensureRunningByMachine.set(computer.id, skipWake);
        }
      }
    }
  }

  /** What this process's connection knows. Never connects or wakes the computer. */
  getComputerConnectionStatus(computerId: string): ComputerConnectionStatus {
    if (!this.manager?.hasMachine(computerId)) {
      return { phase: ComputerConnectionPhase.None };
    }
    const controller = this.manager.getDaemonConnection(computerId);
    if (controller.isFullyConnected()) {
      return { phase: ComputerConnectionPhase.Connected };
    }
    const { lastConnectionFailure, recovery } =
      controller.getConnectionStatus();
    if (recovery?.isReconnecting) {
      return { phase: ComputerConnectionPhase.Reconnecting };
    }
    // A computer connection doesn't redial by itself, so a dropped one stays
    // down until the view dials it again.
    if (lastConnectionFailure) {
      return {
        phase: ComputerConnectionPhase.Failed,
        error: lastConnectionFailure,
        intent: ComputerConnectIntent.Discover,
      };
    }
    return { phase: ComputerConnectionPhase.None };
  }

  /**
   * The link health of this process's connection to a computer. Passive like
   * {@link getComputerConnectionStatus}: never connects or wakes the computer.
   */
  getLinkHealth(computerId: string): RemoteLinkHealth | undefined {
    if (!this.manager?.hasMachine(computerId)) return undefined;
    const controller = this.manager.getDaemonConnection(computerId);
    return {
      ...controller.getLinkHealth(),
      version: controller.getMachineInfo()?.droidCLIVersion,
    };
  }

  /**
   * Keep the connections of the computers the Droids view lists from the
   * manager's idle reap until {@link destroy}, so the view doesn't redial
   * every machine each time it opens. Closing an idle connection saves
   * nothing: a computer idles out on the daemon's own activity, which an
   * open connection doesn't add to, while each reconnect does. Computers
   * missing from a later call are released to the idle reap once no view
   * is open.
   */
  holdViewConnections(machineIds: readonly string[]): void {
    this.viewMachineIds = new Set(machineIds);
    this.releaseUnheldConnections();
    this.holdConnectedMachines();
  }

  /**
   * Keep every computer's connection, listed or not, from the idle reap
   * until the returned release runs, so a computer the open view shows
   * (such as an unlisted one with a droid on it) doesn't drop while nothing
   * else uses it.
   */
  holdOpenViewConnections(): () => void {
    this.openViewHolders += 1;
    this.holdConnectedMachines();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.openViewHolders -= 1;
      this.releaseUnheldConnections();
    };
  }

  /**
   * Keep the connections of a mission's participants' computers from the
   * idle reap until a later call leaves them out, so following the mission
   * doesn't redial a computer each time its agent goes quiet. A computer
   * still pauses on its own idle, which an open connection doesn't delay.
   */
  holdMissionConnections(machineIds: readonly string[]): void {
    this.missionMachineIds = new Set(machineIds);
    this.releaseUnheldConnections();
    this.holdConnectedMachines();
  }

  /** Called whenever any computer's connection status may have changed. */
  subscribeComputerConnections(listener: () => void): () => void {
    this.connectionListeners.add(listener);
    return () => {
      this.connectionListeners.delete(listener);
    };
  }

  /**
   * Reconnect to the daemon that owns a persisted delegated session when only
   * its machine id is available (for example, after the CLI process restarts).
   */
  async getControllerForMachineId(
    machineId: string,
    options?: { signal?: AbortSignal }
  ): Promise<DaemonSessionController> {
    if (options?.signal?.aborted) {
      throw new OperationCanceledError('resolve remote controller', {
        machineId,
      });
    }
    const computer = await this.resolveComputer(machineId);
    if (options?.signal?.aborted) {
      throw new OperationCanceledError('resolve remote controller', {
        machineId,
      });
    }
    if (!computer) {
      throw new MetaError(
        'Cloud computer owning the remote subagent session was not found',
        { machineId }
      );
    }
    return this.getControllerForComputer(computer, options);
  }

  /**
   * A one-shot connection has its own manager and state. Releasing it cannot
   * disconnect a Task controller retained by this service for the same machine.
   * Turn completion for this path must be observed outside the CLI connection.
   */
  async openDispatchConnection(
    target: Computer | string
  ): Promise<{ controller: DaemonSessionController; release: () => void }> {
    const computer =
      typeof target === 'string' ? await this.resolveComputer(target) : target;
    if (!computer) {
      throw new MetaError(
        'Cloud computer owning the remote subagent session was not found',
        { machineId: typeof target === 'string' ? target : target.id }
      );
    }
    if (this.ownerScope && !this.ownerScope.isActive) {
      throw new MetaError('Remote computer connection owner is disposed');
    }
    const manager = this.createManager(new MultiSessionStateManager());
    this.dispatchManagers.add(manager);
    const release = () => {
      if (this.dispatchManagers.delete(manager)) manager.destroy();
    };
    try {
      const controller = await this.connectComputer(computer, { manager });
      return { controller, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Tear down all remote connections and delegated-session routing. */
  destroy(): void {
    for (const manager of this.dispatchManagers) manager.destroy();
    this.dispatchManagers.clear();
    this.unregisterDelegatedConnectionManager?.();
    this.unregisterDelegatedConnectionManager = null;
    this.unsubscribeTurnStats?.();
    this.unsubscribeTurnStats = null;
    this.detachControllerEvents?.();
    this.detachControllerEvents = null;
    this.detachConnectionStatus?.();
    this.detachConnectionStatus = null;
    this.manager?.destroy();
    this.manager = null;
    this.ensureRunningByMachine.clear();
    this.viewDials.clear();
    this.viewMachineIds = null;
    this.openViewHolders = 0;
    this.missionMachineIds = new Set();
    this.heldConnections.clear();
    this.connectionListeners.clear();
  }

  private getManager(): DaemonConnectionManager {
    if (this.ownerScope && !this.ownerScope.isActive) {
      throw new MetaError('Remote computer connection owner is disposed');
    }
    if (!this.manager) {
      this.manager = this.createManager(
        this.getAdapter().getSessionStateManager()
      );
      this.unregisterDelegatedConnectionManager =
        this.getAdapter().setDelegatedConnectionManager(this.manager);
      // Every controller this manager owns (now and later) feeds the TUI
      // adapter's fan-in, so remote notifications and permission/AskUser
      // traffic surface exactly like local ones — TaskOutput blocking,
      // foreground waits, the permission queue, and the AskUser store all
      // converge without per-controller bridge wiring.
      this.detachControllerEvents = this.getAdapter()
        .getControllerEvents()
        .attachManager(this.manager, REMOTE_CONTROLLER_AGGREGATED_EVENTS);
      this.unsubscribeTurnStats = this.subscribeRemoteTurnStats();
      this.detachConnectionStatus = this.watchConnectionStatus(this.manager);
    }
    return this.manager;
  }

  private watchConnectionStatus(manager: DaemonConnectionManager): () => void {
    const emit = () => {
      this.getAdapter().handleRemoteConnectionsChanged();
      this.emitConnectionChange();
    };
    const controllers = new Map<string, DaemonSessionController>();
    const unwatch = (machineId: string) => {
      controllers.get(machineId)?.off(ConnectionEvent.StatusChanged, emit);
      controllers.delete(machineId);
    };
    const onMachineAdded = (
      machineId: string,
      controller: DaemonSessionController
    ) => {
      unwatch(machineId);
      controllers.set(machineId, controller);
      controller.on(ConnectionEvent.StatusChanged, emit);
      this.holdConnectedMachines();
      emit();
    };
    const onMachineRemoved = (machineId: string) => {
      unwatch(machineId);
      this.heldConnections.delete(machineId);
      emit();
    };
    manager.on(DroidEvent.MachineAdded, onMachineAdded);
    manager.on(DroidEvent.MachineRemoved, onMachineRemoved);
    return () => {
      manager.off(DroidEvent.MachineAdded, onMachineAdded);
      manager.off(DroidEvent.MachineRemoved, onMachineRemoved);
      for (const machineId of [...controllers.keys()]) unwatch(machineId);
    };
  }

  private holdsConnection(machineId: string): boolean {
    return (
      this.openViewHolders > 0 ||
      this.viewMachineIds?.has(machineId) === true ||
      this.missionMachineIds.has(machineId)
    );
  }

  private holdConnectedMachines(): void {
    if (!this.manager) return;
    for (const machineId of this.manager.getMachineIds()) {
      if (
        !this.holdsConnection(machineId) ||
        this.heldConnections.has(machineId)
      ) {
        continue;
      }
      this.manager.acquireConnection(machineId);
      this.heldConnections.add(machineId);
    }
  }

  private releaseUnheldConnections(): void {
    for (const machineId of this.heldConnections) {
      if (this.holdsConnection(machineId)) continue;
      this.manager?.releaseConnection(machineId);
      this.heldConnections.delete(machineId);
    }
  }

  private emitConnectionChange(): void {
    for (const listener of this.connectionListeners) listener();
  }

  private async ensureRunning(
    computerId: string
  ): Promise<{ wasRestarted: boolean }> {
    const ensure =
      this.ensureRunningByMachine.get(computerId) ?? ensureComputerRunning;
    const dial = this.viewDials.get(computerId);
    if (ensure === skipWake || dial?.passive) return skipWake(computerId);
    dial?.onWaking?.(true);
    try {
      return await ensure(computerId);
    } finally {
      dial?.onWaking?.(false);
    }
  }

  private createManager(
    state: ConstructorParameters<typeof DaemonConnectionManager>[0]
  ): DaemonConnectionManager {
    return new DaemonConnectionManager(state, {
      accessTokenGetter: () => getAuthToken(getRuntimeAuthConfig()),
      activeOrganizationIdGetter: getRelayActiveOrganizationId,
      onAuthenticationError: (error) => {
        logWarn('[RemoteComputerDaemonService] Daemon authentication error', {
          cause: error,
        });
      },
      clientType: 'cli',
      // The TUI shows no terminal panes, and listing terminals on load also
      // hands this client every terminal a disconnected client left behind.
      supportsTerminalRestoreOnLoad: false,
      resolveMachineUrl: (machineId) =>
        Promise.reject(
          new MetaError(
            'Remote subagent connections only support computer machines',
            { machineId }
          )
        ),
    });
  }

  /**
   * Record remote children's turn completions from the aggregated stream.
   * The child's usage lives on the remote machine, so the notification's
   * cumulative usage is the local source for parent aggregation; scoped to
   * machines this service's manager owns (local sessions persist their own
   * stats daemon-side).
   */
  private readonly subscribeRemoteTurnStats = bindAgentRuntimeScope(
    (): (() => void) => {
      const aggregator = this.getAdapter().getControllerEvents();
      const handler = bindAgentRuntimeScope(
        (machineId: string, params: DaemonSessionNotificationParams): void => {
          if (this.ownerScope && !this.ownerScope.isActive) return;
          if (!this.manager?.hasMachine(machineId)) {
            return;
          }
          if (
            params.notification.type !==
            SessionNotificationType.AGENT_TURN_COMPLETED
          ) {
            return;
          }
          if (params.notification.cumulativeTokenUsage) {
            getSessionService().recordRemoteChildInclusiveTokenUsage(
              params.sessionId,
              params.notification.cumulativeTokenUsage
            );
          }
          void this.persistRemoteSubagentTurnStats(
            params.sessionId,
            params.notification.turnId,
            params.notification.reason
          );
        }
      );
      aggregator.on(DroidEvent.SessionNotification, handler);
      return () => {
        aggregator.off(DroidEvent.SessionNotification, handler);
      };
    }
  );

  private async connectComputer(
    computer: Computer,
    {
      manager,
      discover = false,
      forceFresh = false,
      signal,
    }: {
      /** A one-shot dispatch manager; the shared manager otherwise. */
      manager?: DaemonConnectionManager;
      discover?: boolean;
      forceFresh?: boolean;
      signal?: AbortSignal;
    } = {}
  ): Promise<DaemonSessionController> {
    const { url, isManaged } = getComputerConnectionInfo(computer);
    const isShared = manager === undefined;
    const target = manager ?? this.getManager();
    const controller = await target.connectMachine(computer.id, {
      type: MachineType.Computer,
      url,
      isManaged,
      providerType: computer.providerType,
      // The manager stores this wake for the shared setup and later reconnects,
      // so it must not inherit this caller's cancellation.
      ensureRunning: isShared
        ? () => this.ensureRunning(computer.id)
        : () => ensureComputerRunning(computer.id),
      connectAttemptTrigger: ComputerConnectAttemptTrigger.DelegatedSession,
      callerSignal: signal,
      ...(discover ? { passiveCatalogDiscovery: true } : {}),
      ...(forceFresh ? { forceFresh: true } : {}),
      trustedIdentity: trustedIdentityFromComputerResponse(
        computer,
        () => getComputerById(computer.id),
        {
          encryptedRelayTransportEnabled: getFlag(
            FactoryFeatureFlags.EncryptedRelayTransport
          ),
        }
      ),
    });
    if (this.ownerScope && !this.ownerScope.isActive) {
      target.destroy();
      throw new MetaError('Remote computer connection owner is disposed');
    }

    // A successful dial ends this recovery episode. Failed dials keep the
    // recent wake so retries do not repeat an already successful restart.
    forgetCompletedComputerWake(computer.id);
    logInfo('[RemoteComputerDaemonService] Connected to computer daemon', {
      machineId: computer.id,
    });

    return controller;
  }

  /**
   * Persist a remote child's tool-use count/duration and final output to the
   * local invocation store when its turn completes. The child-side durable
   * writer (persistSubagentTurnStats) runs on the remote machine and writes
   * to that machine's store — a no-op there, since the invocation record was
   * created locally at launch — so without this the local record never
   * receives stats and reloads render remote subagents with no tool-use
   * count. The final output is captured here because the child's transcript
   * lives on the remote machine: once the session closes and its client-side
   * state is removed, this record is the only local source a later
   * TaskOutput can read. Best-effort: a no-op for sessions without a local
   * invocation record, and failures must never disrupt notification dispatch.
   */
  private async persistRemoteSubagentTurnStats(
    sessionId: string,
    promptMessageId: string | undefined,
    completionReason: AgentTurnCompletionReason
  ): Promise<void> {
    try {
      const invocation = promptMessageId
        ? getTaskInvocationForChildTurn({
            childSessionId: sessionId,
            promptMessageId,
          })
        : getTaskInvocationByChildSessionId(sessionId);
      if (!invocation) {
        return;
      }
      const sessionStateManager = this.getAdapter().getSessionStateManager();
      const messages = sessionStateManager
        .getSessionManager(sessionId)
        ?.getMessages();
      if (!messages || messages.length === 0) {
        return;
      }
      const summary = summarizeSessionToolUsage(messages);
      const finalOutput = promptMessageId
        ? readSessionTurnFinalTextFromMessages(messages, promptMessageId)
        : readSessionFinalTextFromState({
            sessionId,
            sessionStateManager,
          });
      await updateTaskInvocationResultById({
        taskInvocationId: invocation.taskInvocationId,
        completionReason,
        toolUseCount: summary.toolUseCount,
        durationMs: summary.durationMs,
        ...(finalOutput ? { finalOutput } : {}),
      });
    } catch (error) {
      logWarn(
        '[RemoteComputerDaemonService] Failed to persist remote subagent turn stats',
        { sessionId, cause: error }
      );
    }
  }
}

let singletonInstance: RemoteComputerDaemonService | null = null;
let shutdownHookRegistered = false;

const remoteComputerDaemonDescriptor = createAgentServiceDescriptor({
  name: 'RemoteComputerDaemonService',
  lifecycle: 'agent',
  create: () => new RemoteComputerDaemonService(),
  dispose: (service: RemoteComputerDaemonService) => service.destroy(),
});

export function getRemoteComputerDaemonService(): RemoteComputerDaemonService {
  const scoped = getAgentScopedService(remoteComputerDaemonDescriptor);
  if (scoped) return scoped;
  if (!singletonInstance) {
    singletonInstance = new RemoteComputerDaemonService();
    if (!shutdownHookRegistered) {
      shutdownHookRegistered = true;
      getShutdownCoordinator().registerHook(
        'remote-computer-daemon-disconnect',
        async () => {
          singletonInstance?.destroy();
        },
        {
          priority: SHUTDOWN_HOOK_PRIORITY.Default,
          timeoutMs: REMOTE_SERVICE_SHUTDOWN_HOOK_TIMEOUT_MS,
        }
      );
    }
  }
  return singletonInstance;
}

/** Reset the singleton. Only intended for tests. */
export function _resetRemoteComputerDaemonServiceForTesting(): void {
  singletonInstance?.destroy();
  singletonInstance = null;
  shutdownHookRegistered = false;
}
