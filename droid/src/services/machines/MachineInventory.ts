import { isDeepStrictEqual } from 'node:util';

import { chunk } from 'lodash-es';

import { MAX_COMPUTER_LIST_HOST_IDS } from '@factory/common/api/v0/computers';
import { RelayConnectionError } from '@factory/daemon-sdk';
import {
  ConnectionFailureError,
  ConnectionFailureReason,
} from '@factory/daemon-sdk/session';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import { WorktreeLifecycle } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { MetaError, HttpStatusCode } from '@factory/logging/errors';
import { getAuthedUser } from '@factory/runtime/auth';
import { toError } from '@factory/utils/errors';
import { isTimeoutError, withTimeout } from '@factory/utils/function/timeout';
import { promisePool } from '@factory/utils/promise';

import {
  getComputerById,
  isComputerListAvailable,
  listAvailableComputerProviders,
  listComputers,
  listComputersOnHosts,
  recordComputerActivity,
} from '@/api/computer';
import { getRuntimeAuthConfig, isAirgapEnabled } from '@/environment';
import { getI18n } from '@/i18n';
import { rebootComputer } from '@/services/computer/ensureComputerRunning';
import {
  ComputerConnectIntent,
  ComputerConnectionPhase,
} from '@/services/daemon/enums';
import { getRemoteComputerDaemonService } from '@/services/daemon/RemoteComputerDaemonService';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import type { ComputerConnectionStatus } from '@/services/daemon/types';
import {
  MACHINE_REBOOT_CONNECT_WAIT_MS,
  MACHINE_RECENT_FOLDER_LIMIT,
} from '@/services/machines/constants';
import {
  ForceRebootOutcome,
  MachineKind,
  MachineReadinessFailureReason,
  MachineState,
} from '@/services/machines/enums';
import { MachineReadinessError } from '@/services/machines/errors';
import type {
  ComputerAdmission,
  ComputerRebootResult,
  ComputerReference,
  ForceRebootResult,
  MachineEntry,
  MachineFolderList,
  MachineInventoryDeps,
  MachineInventoryState,
  MachineModelDefaults,
} from '@/services/machines/types';
import {
  classifyComputer,
  describeFailure,
  computerMachineState,
  getLocalMachineIdentity,
  getLocalMachineName,
  getRoutableMachines,
  isComputerAllowed,
  isDiscoverable,
  isKnownStopped,
  isMachineFailed,
  isPausedDialFailure,
  isSameMachineList,
  isThisMachine,
  isTransientDialFailure,
  listDisconnectedMachineFolders,
  mergeMachineFolders,
  planComputerReads,
  selectUnplacedReferences,
} from '@/services/machines/utils';
import { createChangeSignal } from '@/utils/changeSignal';

import type { Computer } from '@factory/common/api/v0/computers';
import type { DaemonSessionController } from '@factory/daemon-sdk';

const DISCOVERY_CONCURRENCY = 3;

/** Sessions read to find recent folders. */
const RECENT_SESSION_SCAN = 50;

/** Connections a discovery dial may start from. */
const IDLE_CONNECTION_PHASES: ReadonlySet<ComputerConnectionPhase> = new Set([
  ComputerConnectionPhase.None,
  ComputerConnectionPhase.Failed,
]);

/** How long a failed connect answers calls that couldn't do better. */
const REDIAL_COOLDOWN_MS = 5_000;

/**
 * How long a failed connect keeps discovery from dialing the machine again.
 * Every view opening discovers, and an offline machine stays offline for
 * minutes. A retry, or a call such as opening a droid, dials sooner. A
 * transient failure, such as the relay's own, holds only
 * {@link REDIAL_COOLDOWN_MS}.
 */
const DISCOVERY_REDIAL_COOLDOWN_MS = 5 * 60_000;

/**
 * Delays before each discovery redial of a connection that dropped while the
 * view watched it. The relay closes clients when the computer's daemon
 * reconnects or the relay restarts, and the daemon is usually back within a
 * second or two.
 */
const DROPPED_CONNECTION_REDIAL_DELAYS_MS = [0, 1_000, 3_000, 10_000, 30_000];

interface DroppedConnectionRedial {
  timer: ReturnType<typeof setTimeout> | undefined;
}

interface ConnectAttempt {
  intent: ComputerConnectIntent;
  passive: boolean;
  phase: ComputerConnectionPhase.Connecting | ComputerConnectionPhase.Waking;
  promise: Promise<DaemonSessionController>;
}

interface ConnectFailure {
  error: Error;
  intent: ComputerConnectIntent;
  at: number;
}

/** What a read of computers answered: them, or the failure it ended in. */
type ComputerRead = Computer[] | { failure: unknown };

/** A call with `intent` can do no better than an earlier one with `earlier`. */
function isCoveredBy(
  intent: ComputerConnectIntent,
  earlier: ComputerConnectIntent
): boolean {
  return (
    intent === ComputerConnectIntent.Discover ||
    earlier === ComputerConnectIntent.Wake
  );
}

/** A computer the inventory lists as a remote machine: not this host, and allowed. */
function isRemoteMachine({
  computer,
  localIdentity,
  providers,
  callerPrincipal,
}: ComputerAdmission & { computer: Computer }): boolean {
  return (
    !isThisMachine(computer, localIdentity) &&
    isComputerAllowed({ computer, providers, callerPrincipal })
  );
}

function getSecureRetryDelayMs(error: unknown): number | undefined {
  if (
    error instanceof ConnectionFailureError &&
    (error.reason === ConnectionFailureReason.SecureLocalFailure ||
      error.reason === ConnectionFailureReason.SecureHandshakeFailed) &&
    error.originalError instanceof RelayConnectionError
  ) {
    return error.originalError.retryDelayMs;
  }
  return undefined;
}

function isPassiveDroppedRedialEligible(error: unknown): boolean {
  if (!(error instanceof ConnectionFailureError)) {
    return true;
  }
  if (!error.retryable) {
    return false;
  }
  // For secure-channel failures, defer to the SDK secure retry tracker's
  // remaining automatic retry budget (indicated by a defined retryDelayMs).
  // Once the cap is exhausted (retryDelayMs === undefined), stop passive
  // redials while keeping explicit user retry enabled via error.retryable.
  if (
    error.reason === ConnectionFailureReason.SecureLocalFailure ||
    error.reason === ConnectionFailureReason.SecureHandshakeFailed
  ) {
    return getSecureRetryDelayMs(error) !== undefined;
  }
  return true;
}

/**
 * The machines the Droids view knows: this machine, plus the caller's
 * listed computers the organization allows, and the unlisted ones, such as
 * template computers, that this TUI created or looked up. A computer
 * registered for this host is shown as this machine, and dialed only by
 * name, for the sessions its Remote Control daemon runs. Remote
 * computers are dialed without waking to learn their state, unless their
 * provider reports them stopped; only {@link connect} with
 * {@link ComputerConnectIntent.Wake} wakes one.
 */
export class MachineInventory {
  private readonly deps: MachineInventoryDeps;

  private readonly changes = createChangeSignal('MachineInventory', () =>
    this.watchConnections()
  );

  private thisMachine: Computer | undefined;

  private remoteComputers: Computer[] = [];

  /**
   * Template computers this TUI created, kept across loads so a load that
   * predates one doesn't drop it. They are dialed like listed computers.
   */
  private readonly sessionComputers = new Map<string, Computer>();

  /**
   * Computers the backend no longer has, found when a dial failed, with their
   * last record. They stay listed across loads but are never dialed, so their
   * droids can still be archived.
   */
  private readonly deleted = new Map<string, Computer>();

  /** Computers being looked up after a failed dial; forgetting one drops it. */
  private readonly deletionLookups = new Set<string>();

  /**
   * Computers this TUI stopped listing because the backend no longer has
   * them. No id comes back, so a list read before one was deleted does not
   * take it out.
   */
  private readonly forgotten = new Set<string>();

  /**
   * The read that asked the backend about each host, else computer id, since
   * the last load began. A lookup sends no second read for one, whatever the
   * first answered, and joins it. A load forgets them all, so only a lookup
   * that names one again asks again.
   */
  private readonly asked = new Map<string, Promise<ComputerRead>>();

  /**
   * What the last load that listed admitted computers by; nothing else reads
   * it from the backend. A lookup and a user action's read admit by it too,
   * as the list they add to was, and read nothing before a load has it.
   */
  private admission: ComputerAdmission | undefined;

  private holdsConnections = false;

  retainSessionComputer(computer: Computer): void {
    this.sessionComputers.set(computer.id, computer);
    this.remoteComputers = this.remoteComputers.filter(
      ({ id }) => id !== computer.id
    );
    this.remoteComputers.push(computer);
    this.syncHeldConnections();
    this.emit();
  }

  /** Stops listing a computer that is gone, such as one this TUI deleted. */
  forgetComputer(computerId: string): void {
    this.forgotten.add(computerId);
    const retained = this.sessionComputers.delete(computerId);
    this.deletionLookups.delete(computerId);
    this.deleted.delete(computerId);
    if (
      !retained &&
      !this.remoteComputers.some(({ id }) => id === computerId)
    ) {
      return;
    }
    this.remoteComputers = this.remoteComputers.filter(
      ({ id }) => id !== computerId
    );
    this.modelDefaults.delete(computerId);
    this.failures.delete(computerId);
    this.connected.delete(computerId);
    this.cancelDroppedRedial(computerId);
    this.syncHeldConnections();
    this.emit();
  }

  private loadInFlight: Promise<void> | undefined;

  /** A load of the computer list finished, whether or not it succeeded. */
  private loaded = false;

  private state: MachineInventoryState | undefined;

  private stale = true;

  private unsubscribeConnections: (() => void) | undefined;

  private readonly modelDefaults = new Map<string, MachineModelDefaults>();

  private readonly modelDefaultsLoads = new Map<
    string,
    Promise<MachineModelDefaults>
  >();

  /** The connect in flight per machine; a superseded one is no longer here. */
  private readonly connects = new Map<string, ConnectAttempt>();

  private readonly failures = new Map<string, ConnectFailure>();

  /** Force reboots in progress, from the confirmation until the backend answers. */
  private readonly reboots = new Map<string, Promise<ForceRebootResult>>();

  /** Machines whose reboot request is out, shown as Waking. */
  private readonly rebooting = new Set<string>();

  /**
   * Machines whose reboot outlived the backend's deadline (503). The
   * recovery keeps going, so they show as Waking until they connect or the
   * next refresh.
   */
  private readonly recovering = new Set<string>();

  /** Machines whose connection was last seen connected while the view watched. */
  private readonly connected = new Set<string>();

  /**
   * Dropped connections being redialed. They show as reconnecting until a
   * redial connects or the last one fails, so a relay drop of a working
   * computer doesn't read as paused.
   */
  private readonly droppedRedials = new Map<string, DroppedConnectionRedial>();

  constructor(deps: MachineInventoryDeps) {
    this.deps = deps;
  }

  readonly subscribe = this.changes.subscribe;

  /** Keeps the same state object while the machines look the same, so views skip re-rendering. */
  readonly getState = (): MachineInventoryState => {
    if (this.stale || !this.state) {
      const next = this.buildState();
      if (
        !this.state ||
        !isSameMachineList(
          getRoutableMachines(this.state),
          getRoutableMachines(next)
        )
      ) {
        this.state = next;
      }
      this.stale = false;
    }
    return this.state;
  };

  /**
   * Reload the computer list. A slow recovery's machine then shows as its
   * connection sees it.
   */
  async refresh(): Promise<void> {
    this.modelDefaults.clear();
    this.modelDefaultsLoads.clear();
    await this.reloadComputers();
    if (this.recovering.size === 0) return;
    this.recovering.clear();
    this.emit();
  }

  /**
   * Reload the computer list, so each computer's provider state is current,
   * keeping what was read from the machines themselves. A computer that
   * reads the same keeps its object, so views skip re-rendering.
   */
  reloadComputers(): Promise<void> {
    this.loadInFlight ??= this.load().finally(() => {
      this.loadInFlight = undefined;
    });
    return this.loadInFlight;
  }

  /**
   * Resolves once the computer list has loaded at least once, starting the
   * first load if none ran. Never rejects: a failed load counts as loaded.
   */
  async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.reloadComputers();
  }

  /** The computer list has loaded at least once. */
  readonly isLoaded = (): boolean => this.loaded;

  /**
   * Tries to read the computers these references name on another machine
   * that the list can't place a session on, such as the template computer a
   * droid or mission agent runs on, and holds the unlisted ones it would
   * list, each as its own read answers. Between two loads each is read at
   * most once, whoever asks and whatever the answer: a caller asks as often
   * as it draws. After a load, the next lookup reads again one that holds
   * no computer. Reads nothing until a load has listed: it admits by what
   * that load read. Settles once the reads have, whether or not they read
   * the computers. Never rejects.
   */
  async lookUpComputers(
    references: readonly ComputerReference[]
  ): Promise<void> {
    await this.ensureLoaded();
    if (!this.admission) return;
    await this.readComputers(
      this.selectUnplaced(references, this.admission),
      // A read joined may have answered before its computer was forgotten.
      (read) => this.take(read.filter(({ id }) => !this.forgotten.has(id)))
    );
  }

  /**
   * Whether the inventory holds no live computer for one of these references
   * to another machine, or no load has listed yet. It stays true for a
   * computer the organization does not admit, since a read of one holds
   * nothing. One that names only a computer the backend no longer has is not
   * counted, and none is where no computer list is served.
   */
  readonly lacksComputers = (
    references: readonly ComputerReference[]
  ): boolean =>
    isComputerListAvailable() &&
    (!this.admission ||
      this.selectUnplaced(references, this.admission).length > 0);

  private selectUnplaced(
    references: readonly ComputerReference[],
    { localIdentity }: ComputerAdmission
  ): ComputerReference[] {
    return selectUnplacedReferences({
      references,
      localIdentity,
      // A deleted computer places nothing: another may be registered on its
      // host since.
      live: this.dialableComputers().filter(({ id }) => !this.deleted.has(id)),
    }).filter(
      ({ hostId, computerId }) =>
        hostId || !computerId || !this.forgotten.has(computerId)
    );
  }

  /**
   * Holds those of these computers that are unlisted, that it would list
   * and doesn't hold yet: a listed one is the list's to name, and one the
   * list leaves out, such as a service account's, is not the caller's to
   * target. They are admitted by what the latest load read, which may be a
   * load that ended since their read went out.
   */
  private take(computers: readonly Computer[]): void {
    const { admission } = this;
    if (!admission) return;
    const taken = computers.filter(
      (computer) =>
        computer.isListed === false &&
        !this.findDialable(computer.id) &&
        isRemoteMachine({ computer, ...admission })
    );
    if (taken.length === 0) return;
    this.remoteComputers = [...this.remoteComputers, ...taken].sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    this.syncHeldConnections();
    this.emit();
  }

  /**
   * Dial remote computers that aren't connected, without waking them. Dials
   * are shared, and a failure, or a provider state that says the computer
   * isn't running, holds off discovery unless `retry`. Unlisted computers,
   * such as every template, automation or review computer the caller owns,
   * are dialed only when named in `machineIds` or created by this TUI.
   */
  discover(
    machineIds?: ReadonlySet<string>,
    { retry = false }: { retry?: boolean } = {}
  ): void {
    this.dialQuietly(
      () =>
        this.remoteComputers.filter(
          (computer) =>
            this.isListedHere(computer) || machineIds?.has(computer.id) === true
        ),
      () => retry
    );
  }

  /**
   * Dial only these remote computers, in this order, if they aren't
   * connected, without waking them. With `retry`, a computer whose last dial
   * failed recently, or whose provider reports it stopped, is dialed too; a
   * set of ids retries only those. A computer already listed is dialed even
   * while the list reloads; the others once the reload answers.
   */
  discoverMachines(
    machineIds: readonly string[],
    { retry = false }: { retry?: boolean | ReadonlySet<string> } = {}
  ): void {
    const listed = machineIds.flatMap(
      (machineId) => this.findDialable(machineId) ?? []
    );
    this.dialNow(listed, (machineId) =>
      typeof retry === 'boolean' ? retry : retry.has(machineId)
    );
    const unlisted = machineIds.filter(
      (machineId) => !listed.some(({ id }) => id === machineId)
    );
    if (unlisted.length > 0 && this.loadInFlight) {
      void this.loadInFlight.then(() =>
        this.discoverMachines(unlisted, { retry })
      );
    }
  }

  /**
   * Records activity on this computer, which keeps the backend from idling
   * it. Skipped are this machine once a loaded list has named it, a BYOM
   * computer the list holds, which never pauses, and one the backend no
   * longer has, whether still listed as deleted or forgotten.
   * Nothing waits for that list, which a customer deployment does not
   * serve. The backend decides the rest on every request, so a computer
   * whose report was refused, whatever the status, is asked about again on
   * the next call. The activity clock never wakes a paused one, so how this
   * TUI is connected to the computer doesn't matter.
   */
  recordActivity(computerId: string): void {
    const computer = this.findDialable(computerId);
    if (
      computerId === this.thisMachine?.id ||
      this.deleted.has(computerId) ||
      this.forgotten.has(computerId) ||
      (computer !== undefined &&
        classifyComputer(computer) === MachineKind.Byom)
    ) {
      return;
    }
    this.deps
      .recordComputerActivity(computerId, this.deps.now())
      .catch((error) => {
        logWarn('[MachineInventory] Cannot record computer activity', {
          computerId,
          ...describeFailure(error),
        });
      });
  }

  /** A remote computer, or the one this host is registered as. */
  private findDialable(machineId: string): Computer | undefined {
    return (
      this.remoteComputers.find(({ id }) => id === machineId) ??
      (this.thisMachine?.id === machineId ? this.thisMachine : undefined)
    );
  }

  private dialableComputers(): readonly Computer[] {
    return this.thisMachine
      ? [...this.remoteComputers, this.thisMachine]
      : this.remoteComputers;
  }

  /**
   * Picks the computers once a computer list read in flight answers: a
   * discovery started while the list loads would otherwise dial nothing.
   */
  private dialQuietly(
    pickComputers: () => readonly Computer[],
    retries: (machineId: string) => boolean
  ): void {
    if (this.loadInFlight) {
      void this.loadInFlight.then(() =>
        this.dialQuietly(pickComputers, retries)
      );
      return;
    }
    this.dialNow(pickComputers(), retries);
  }

  private dialNow(
    computers: readonly Computer[],
    retries: (machineId: string) => boolean
  ): void {
    const requestedAt = this.deps.now();
    const tasks = computers
      .filter(
        (computer) =>
          isDiscoverable(computer) &&
          !this.deleted.has(computer.id) &&
          !this.connects.has(computer.id) &&
          !this.rebooting.has(computer.id) &&
          // A retry keeps the failure, so the row shows it, not Connecting,
          // while the dial runs. A computer its provider reports stopped
          // can't answer; a retry says it may have started since the list
          // loaded.
          (retries(computer.id) ||
            (!this.holdsOffDiscovery(computer.id) &&
              !isKnownStopped(computer))) &&
          IDLE_CONNECTION_PHASES.has(this.connectionStatus(computer.id).phase)
      )
      .map((computer) => async () => {
        // A dial that failed while this one queued answers it; a retry only
        // overrides failures from before it was asked for.
        const failure = this.failures.get(computer.id);
        if (failure && failure.at > requestedAt) return;
        await this.connectQuietly(computer, { retry: retries(computer.id) });
      });
    if (tasks.length === 0) return;
    void promisePool(tasks, DISCOVERY_CONCURRENCY, { throwErrors: false });
  }

  /**
   * Keep the listed computers' connections open from now on, so reopening
   * the view doesn't redial them, and every other computer's until the
   * returned release runs.
   */
  holdConnections(): () => void {
    this.holdsConnections = true;
    this.syncHeldConnections();
    return this.deps.connections.holdOpenViewConnections();
  }

  private syncHeldConnections(): void {
    if (!this.holdsConnections) return;
    this.deps.connections.holdViewConnections(
      this.remoteComputers
        .filter(
          (computer) =>
            this.isListedHere(computer) && !this.deleted.has(computer.id)
        )
        .map(({ id }) => id)
    );
  }

  /** Listed, or a template computer this TUI created. */
  private isListedHere(computer: Computer): boolean {
    return (
      computer.isListed !== false || this.sessionComputers.has(computer.id)
    );
  }

  /** A controller for the machine. A remote one is dialed if needed, never woken. */
  getController(machineId: string): Promise<DaemonSessionController> {
    return machineId === LOCAL_MACHINE_ID
      ? this.deps.getLocalController()
      : this.connect(machineId, ComputerConnectIntent.Discover);
  }

  /** User actions discover first, then wake only managed computers that are paused. */
  async ensureReady(machineId: string): Promise<void> {
    if (machineId === LOCAL_MACHINE_ID) return;
    await this.ensureLoaded();
    // Tasks can discover computers after this inventory's first list attempt.
    // Use the same provider and principal filters on the fresh snapshot. A
    // computer last reported stopped may have started since, which decides
    // between a dial and a wake.
    const cachedComputer = this.findDialable(machineId);
    if (
      !cachedComputer ||
      !isDiscoverable(cachedComputer) ||
      (isKnownStopped(cachedComputer) &&
        this.connectionStatus(machineId).phase !==
          ComputerConnectionPhase.Connected)
    ) {
      await this.reloadComputers();
    }
    // The list names no unlisted computer, such as a template's, so one it
    // still lacks is read by id, in the read a lookup of it shares.
    if (
      !this.findDialable(machineId) &&
      this.admission &&
      isComputerListAvailable()
    ) {
      const read = await this.readById(machineId);
      // A read that fails says nothing about whether the computer exists.
      if (!Array.isArray(read)) {
        throw new MachineReadinessError(
          MachineReadinessFailureReason.Offline,
          machineId,
          undefined,
          read.failure
        );
      }
      this.take(read);
    }
    const computer = this.findDialable(machineId);
    const machine = computer ? this.buildComputerEntry(computer) : undefined;
    if (!machine) {
      throw new MachineReadinessError(
        MachineReadinessFailureReason.Missing,
        machineId
      );
    }
    if (machine.state === MachineState.Connected) return;
    if (machine.state === MachineState.Deleted) {
      throw new MachineReadinessError(
        MachineReadinessFailureReason.Deleted,
        machineId,
        machine
      );
    }
    const status = this.connectionStatus(machineId);
    const canRecheckAdmission =
      machine.error !== undefined &&
      status.phase === ComputerConnectionPhase.Failed &&
      status.error instanceof ConnectionFailureError &&
      (status.error.reason ===
        ConnectionFailureReason.ComputerSessionLimitExceeded ||
        status.error.reason === ConnectionFailureReason.AuthRejected ||
        status.error.reason === ConnectionFailureReason.NoToken);
    if (
      machine.state === MachineState.Provisioning ||
      (machine.state === MachineState.Unavailable &&
        !isMachineFailed(machine) &&
        !canRecheckAdmission)
    ) {
      throw new MachineReadinessError(
        machine.state === MachineState.Provisioning
          ? MachineReadinessFailureReason.Provisioning
          : MachineReadinessFailureReason.Unavailable,
        machineId,
        machine,
        status.phase === ComputerConnectionPhase.Failed
          ? status.error
          : undefined
      );
    }
    // Only the owner can bring a BYOM daemon online.
    if (machine.kind === MachineKind.Byom) {
      try {
        await this.connect(machineId, ComputerConnectIntent.Discover, {
          retry: true,
        });
      } catch (error) {
        throw new MachineReadinessError(
          MachineReadinessFailureReason.Offline,
          machineId,
          machine,
          error
        );
      }
      return;
    }
    if (
      machine.state !== MachineState.Paused &&
      machine.state !== MachineState.Waking
    ) {
      try {
        await this.connect(machineId, ComputerConnectIntent.Discover, {
          retry: true,
        });
        return;
      } catch (error) {
        const currentComputer = this.findDialable(machineId);
        const dialed = currentComputer
          ? this.buildComputerEntry(currentComputer)
          : undefined;
        // Reconnecting spans background redials, so inspect this dial's failure.
        const pausedWhileReconnecting =
          dialed?.state === MachineState.Reconnecting &&
          isPausedDialFailure(error);
        // A wake elsewhere can replace this discovery; join it below.
        if (
          !pausedWhileReconnecting &&
          dialed?.state !== MachineState.Paused &&
          dialed?.state !== MachineState.Waking &&
          dialed?.state !== MachineState.Connecting
        ) {
          throw new MachineReadinessError(
            MachineReadinessFailureReason.Offline,
            machineId,
            dialed ?? machine,
            error
          );
        }
      }
    }
    try {
      await this.connect(machineId, ComputerConnectIntent.Wake);
    } catch (error) {
      throw new MachineReadinessError(
        MachineReadinessFailureReason.Offline,
        machineId,
        machine,
        error
      );
    }
  }

  /**
   * Folders to start droids in. A machine that isn't connected isn't dialed:
   * its list holds only what its record knows.
   */
  async listFolders(machineId: string): Promise<MachineFolderList> {
    const entry = this.getState().machines.find(({ id }) => id === machineId);
    if (entry?.state !== MachineState.Connected) {
      return {
        folders: listDisconnectedMachineFolders(entry?.computer),
        complete: false,
      };
    }
    const controller = await this.getController(machineId);
    let complete = true;
    const [sessions, worktrees] = await Promise.all([
      controller
        .listAvailableSessions({ limit: RECENT_SESSION_SCAN })
        .then((result) => result.sessions)
        .catch((error: unknown) => {
          logWarn('[MachineInventory] Cannot list recent folders', {
            machineId,
            cause: error,
          });
          complete = false;
          return [];
        }),
      controller
        .listManagedWorktrees()
        .then((result) => result.worktrees)
        .catch((error: unknown) => {
          logWarn('[MachineInventory] Cannot list worktrees', {
            machineId,
            cause: error,
          });
          complete = false;
          return [];
        }),
    ]);
    // Sessions in a worktree Factory created stay out of the recents: the
    // persistent ones come from the managed list, and ephemeral ones belong
    // to a single droid. An adopted checkout records no lifecycle and the
    // managed list omits it, so it stays a recent folder.
    const recent = [
      ...new Set(
        sessions
          .filter(({ worktree }) => !worktree?.lifecycle)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .flatMap(({ cwd }) => (cwd ? [cwd] : []))
      ),
    ].slice(0, MACHINE_RECENT_FOLDER_LIMIT);
    const homedir = controller.getMachineInfo()?.homedir;
    return {
      folders: mergeMachineFolders({
        recent,
        worktrees: worktrees
          .filter(({ lifecycle }) => lifecycle === WorktreeLifecycle.Persistent)
          .map(({ path }) => path),
        clonedRepos: entry.computer?.clonedRepoDirectories ?? [],
      }),
      complete,
      ...(homedir !== undefined && { homedir }),
    };
  }

  /** The machine's model settings once {@link loadModelDefaults} has read them. */
  peekModelDefaults(machineId: string): MachineModelDefaults | undefined {
    return this.modelDefaults.get(machineId);
  }

  /**
   * Reads a machine's model settings, once per {@link refresh}. Concurrent
   * calls share a read.
   */
  loadModelDefaults(machineId: string): Promise<MachineModelDefaults> {
    const known = this.modelDefaults.get(machineId);
    if (known) return Promise.resolve(known);
    const pending = this.modelDefaultsLoads.get(machineId);
    if (pending) return pending;
    const load = this.readModelDefaults(machineId)
      .then((defaults) => {
        if (this.modelDefaultsLoads.get(machineId) === load) {
          this.modelDefaults.set(machineId, defaults);
          this.emit();
        }
        return defaults;
      })
      .finally(() => {
        if (this.modelDefaultsLoads.get(machineId) === load) {
          this.modelDefaultsLoads.delete(machineId);
        }
      });
    this.modelDefaultsLoads.set(machineId, load);
    return load;
  }

  private async readModelDefaults(
    machineId: string
  ): Promise<MachineModelDefaults> {
    const controller = await this.getController(machineId);
    const settings = await controller.getDefaultSettings();
    return {
      models: new Map(
        (settings.availableModels ?? [])
          .filter((model) => !model.disabled)
          .map((model) => [model.id, model.displayName])
      ),
      modelId: settings.modelId,
      reasoningEffort: settings.reasoningEffort,
    };
  }

  /**
   * Connect to a remote machine the inventory lists. Discover dials without
   * waking a paused computer; Wake, for user actions and droids a view
   * expects the user to open next, sends one deduped restart. Concurrent
   * calls share a connect, and a Wake replaces an in-flight Discover. For 5
   * seconds after a failure, calls that could not
   * do better than the failed one get its error without dialing, unless
   * `retry`. A `passive` dial never wakes, even a computer a Task connection
   * would wake.
   */
  connect(
    machineId: string,
    intent: ComputerConnectIntent,
    {
      passive = false,
      retry = false,
    }: { passive?: boolean; retry?: boolean } = {}
  ): Promise<DaemonSessionController> {
    const computer = this.findDialable(machineId);
    if (!computer) {
      return Promise.reject(
        new MetaError('Machine is not a listed remote machine', { machineId })
      );
    }
    if (this.deleted.has(machineId)) {
      return Promise.reject(
        new MetaError(getI18n().t('common:droidsView.computerDeleted'), {
          machineId,
        })
      );
    }
    const inFlight = this.connects.get(machineId);
    if (inFlight && isCoveredBy(intent, inFlight.intent)) {
      return inFlight.promise;
    }
    const held = retry ? undefined : this.heldFailure(machineId, intent);
    if (held) return Promise.reject(held.error);
    // Registered before dialing: the dial can report waking synchronously.
    const settled = Promise.withResolvers<DaemonSessionController>();
    const attempt: ConnectAttempt = {
      intent,
      passive,
      phase: ComputerConnectionPhase.Connecting,
      promise: settled.promise,
    };
    this.connects.set(machineId, attempt);
    if (!this.showsFailureDuring(attempt, machineId)) this.emit();
    this.runConnect(computer, attempt, inFlight !== undefined).then(
      settled.resolve,
      settled.reject
    );
    return settled.promise;
  }

  private async runConnect(
    computer: Computer,
    attempt: ConnectAttempt,
    replacesInFlight: boolean
  ): Promise<DaemonSessionController> {
    const isCurrent = () => this.connects.get(computer.id) === attempt;
    try {
      const controller = await this.deps.connections.connectComputerForView(
        computer,
        {
          wake: attempt.intent === ComputerConnectIntent.Wake,
          passive: attempt.passive,
          forceFresh: replacesInFlight,
          onWaking: (waking) => {
            attempt.phase = waking
              ? ComputerConnectionPhase.Waking
              : ComputerConnectionPhase.Connecting;
            this.emit();
          },
        }
      );
      if (isCurrent()) this.failures.delete(computer.id);
      return controller;
    } catch (error) {
      if (isCurrent()) {
        this.failures.set(computer.id, {
          error: toError(error),
          intent: attempt.intent,
          at: this.deps.now(),
        });
        // A deleted computer fails its dial for good, and its wake with a
        // retryable error.
        if (
          attempt.intent === ComputerConnectIntent.Wake ||
          (error instanceof ConnectionFailureError && !error.retryable)
        ) {
          void this.noteIfDeleted(computer);
        }
      }
      throw error;
    } finally {
      if (isCurrent()) {
        this.connects.delete(computer.id);
        this.emit();
      }
    }
  }

  /** Marks the computer deleted when the backend no longer has it. */
  private async noteIfDeleted(computer: Computer): Promise<void> {
    if (
      this.deleted.has(computer.id) ||
      this.deletionLookups.has(computer.id)
    ) {
      return;
    }
    this.deletionLookups.add(computer.id);
    let found = true;
    try {
      found = (await this.deps.getComputer(computer.id)) !== null;
    } catch (error) {
      logWarn('[MachineInventory] Cannot look up a computer that failed', {
        computerId: computer.id,
        cause: error,
      });
    }
    if (!this.deletionLookups.delete(computer.id) || found) return;
    this.deleted.set(computer.id, computer);
    // A load during the lookup drops a computer the backend no longer lists,
    // but a droid joined on it still needs its record to be archived.
    if (!this.remoteComputers.some(({ id }) => id === computer.id)) {
      this.remoteComputers = [...this.remoteComputers, computer].sort((a, b) =>
        a.name.localeCompare(b.name)
      );
    }
    this.connected.delete(computer.id);
    this.cancelDroppedRedial(computer.id);
    this.syncHeldConnections();
    this.emit();
  }

  /**
   * Force reboots an E2B computer, as Desktop's Force reboot does. A connect
   * to it still running is waited for first, up to
   * {@link MACHINE_REBOOT_CONNECT_WAIT_MS}: the backend's recovery doesn't
   * wait for a wake's lifecycle lease, so the two would race. If the connect
   * is still running then, nothing is sent, and a connect that settles later
   * never sends a delayed reboot. `onSending` runs when the request goes
   * out. A second call while one runs gets the first one's result.
   */
  forceReboot(
    machineId: string,
    { onSending }: { onSending?: () => void } = {}
  ): Promise<ForceRebootResult> {
    const inFlight = this.reboots.get(machineId);
    if (inFlight) return inFlight;
    const reboot = this.runForceReboot(machineId, onSending).finally(() => {
      this.reboots.delete(machineId);
    });
    this.reboots.set(machineId, reboot);
    return reboot;
  }

  private async runForceReboot(
    machineId: string,
    onSending: (() => void) | undefined
  ): Promise<ForceRebootResult> {
    const computer = this.remoteComputers.find(({ id }) => id === machineId);
    if (!computer) return { outcome: ForceRebootOutcome.Unlisted };
    if (!(await this.waitForConnect(machineId))) {
      return { outcome: ForceRebootOutcome.ConnectPending };
    }
    onSending?.();
    this.recovering.delete(machineId);
    this.rebooting.add(machineId);
    this.emit();
    let result: ComputerRebootResult;
    try {
      result = await this.deps.rebootComputer(machineId);
    } finally {
      this.rebooting.delete(machineId);
    }
    if (result.ok) {
      // The reboot ended whatever the last connect saw; dial it afresh.
      this.failures.delete(machineId);
      this.emit();
      void this.connectQuietly(computer);
      return { outcome: ForceRebootOutcome.Sent };
    }
    if (result.status === HttpStatusCode.ServiceUnavailable) {
      this.recovering.add(machineId);
    }
    this.emit();
    return { outcome: ForceRebootOutcome.Failed, message: result.message };
  }

  /** False when a connect to the machine was still running after the wait. */
  private async waitForConnect(machineId: string): Promise<boolean> {
    const settled = async () => {
      // A Wake can replace a Discover in flight, so wait for whichever is current.
      for (
        let attempt = this.connects.get(machineId);
        attempt;
        attempt = this.connects.get(machineId)
      ) {
        await attempt.promise.catch(() => undefined);
      }
    };
    try {
      await withTimeout(settled(), MACHINE_REBOOT_CONNECT_WAIT_MS);
      return true;
    } catch (error) {
      if (isTimeoutError(error)) return false;
      throw error;
    }
  }

  private async connectQuietly(
    computer: Computer,
    { retry = false }: { retry?: boolean } = {}
  ): Promise<void> {
    try {
      await this.connect(computer.id, ComputerConnectIntent.Discover, {
        retry,
      });
    } catch {
      // The failure is part of the machine's state.
    }
  }

  /** A failure recent enough to answer a call with `intent` without dialing. */
  private heldFailure(
    machineId: string,
    intent: ComputerConnectIntent
  ): ConnectFailure | undefined {
    const failure = this.failures.get(machineId);
    return failure &&
      this.deps.now() - failure.at < REDIAL_COOLDOWN_MS &&
      isCoveredBy(intent, failure.intent)
      ? failure
      : undefined;
  }

  /** A failure recent enough that discovery doesn't dial the machine again. */
  private holdsOffDiscovery(machineId: string): boolean {
    const failure = this.failures.get(machineId);
    if (!failure) return false;
    const cooldown = isTransientDialFailure(failure.error)
      ? REDIAL_COOLDOWN_MS
      : DISCOVERY_REDIAL_COOLDOWN_MS;
    return this.deps.now() - failure.at < cooldown;
  }

  /**
   * A discovery redial of a failed machine keeps showing the failure, so a
   * paused or offline row doesn't flicker to Connecting on a keypress.
   */
  private showsFailureDuring(
    attempt: ConnectAttempt,
    machineId: string
  ): boolean {
    return (
      attempt.intent === ComputerConnectIntent.Discover &&
      this.failures.has(machineId)
    );
  }

  /**
   * The connection's status, with this inventory's connects and failures.
   * Read-only: it neither dials nor starts tracking the connection.
   */
  connectionStatus(computerId: string): ComputerConnectionStatus {
    const status =
      this.deps.connections.getComputerConnectionStatus(computerId);
    if (status.phase === ComputerConnectionPhase.Connected) return status;
    const attempt = this.connects.get(computerId);
    // A dropped connection reads as reconnecting across its redials and the
    // waits between them, unless the user wakes the machine.
    if (
      this.droppedRedials.has(computerId) &&
      attempt?.phase !== ComputerConnectionPhase.Waking
    ) {
      return { phase: ComputerConnectionPhase.Reconnecting };
    }
    if (attempt && !this.showsFailureDuring(attempt, computerId)) {
      return { phase: attempt.phase };
    }
    const failure = this.failures.get(computerId);
    return failure
      ? {
          phase: ComputerConnectionPhase.Failed,
          error: failure.error,
          intent: failure.intent,
        }
      : status;
  }

  /**
   * Notes which watched connections are up, and starts redialing one that
   * dropped: computer connections don't redial by themselves. Only a failed
   * connection counts as dropped; one that is gone was released on purpose.
   */
  private trackConnections(): void {
    for (const computer of this.dialableComputers()) {
      if (this.deleted.has(computer.id)) continue;
      const status = this.deps.connections.getComputerConnectionStatus(
        computer.id
      );
      if (status.phase === ComputerConnectionPhase.Connected) {
        this.connected.add(computer.id);
        this.cancelDroppedRedial(computer.id);
      } else if (status.phase === ComputerConnectionPhase.None) {
        this.connected.delete(computer.id);
      } else if (
        status.phase === ComputerConnectionPhase.Failed &&
        this.connected.delete(computer.id) &&
        !this.rebooting.has(computer.id) &&
        !this.recovering.has(computer.id) &&
        isPassiveDroppedRedialEligible(status.error)
      ) {
        this.droppedRedials.set(computer.id, { timer: undefined });
        this.scheduleDroppedRedial(
          computer,
          0,
          getSecureRetryDelayMs(status.error) ?? 0
        );
      }
    }
  }

  private scheduleDroppedRedial(
    computer: Computer,
    attempt: number,
    minDelayMs = 0
  ): void {
    const redial = this.droppedRedials.get(computer.id);
    if (!redial) return;
    const delay = DROPPED_CONNECTION_REDIAL_DELAYS_MS[attempt];
    if (delay === undefined) {
      // The last redial's failure now says what the machine is.
      this.droppedRedials.delete(computer.id);
      this.emit();
      return;
    }
    redial.timer = setTimeout(
      () => {
        void this.redialDropped(computer, redial, attempt);
      },
      Math.max(delay, minDelayMs)
    );
  }

  private async redialDropped(
    computer: Computer,
    redial: DroppedConnectionRedial,
    attempt: number
  ): Promise<void> {
    const isCurrent = () => this.droppedRedials.get(computer.id) === redial;
    if (!isCurrent()) return;
    if (!this.findDialable(computer.id)) {
      this.cancelDroppedRedial(computer.id);
      return;
    }
    // An earlier redial's failure would answer this one without dialing.
    this.failures.delete(computer.id);
    try {
      await this.connect(computer.id, ComputerConnectIntent.Discover, {
        passive: true,
      });
    } catch (error) {
      if (!isCurrent()) return;
      if (isPassiveDroppedRedialEligible(error)) {
        this.scheduleDroppedRedial(
          computer,
          attempt + 1,
          getSecureRetryDelayMs(error) ?? 0
        );
      } else {
        this.cancelDroppedRedial(computer.id);
        this.emit();
      }
      return;
    }
    if (isCurrent()) {
      this.cancelDroppedRedial(computer.id);
      this.emit();
    }
  }

  private cancelDroppedRedial(machineId: string): void {
    const redial = this.droppedRedials.get(machineId);
    if (!redial) return;
    clearTimeout(redial.timer);
    this.droppedRedials.delete(machineId);
  }

  /**
   * Lists the listed computers, and reads again the unlisted ones it holds
   * and the one this host is: the backend lists an unlisted computer only by
   * its host or id. Reads nothing for what a lookup asked about that holds
   * no computer, whether that read failed or found none.
   */
  private async load(): Promise<void> {
    // The local machine is already in buildState(); there is no computer
    // service to query in Airgap.
    if (isAirgapEnabled()) {
      if (!this.loaded) {
        this.loaded = true;
        this.emit();
      }
      return;
    }
    const deletedBefore = new Set(this.deleted.keys());
    // A read in flight still answers the lookups that joined it.
    this.asked.clear();
    const held = this.dialableComputers().flatMap(({ id, hostId, isListed }) =>
      isListed === false ? [{ hostId, computerId: id }] : []
    );
    const identity = this.deps.getLocalIdentity();
    try {
      const [directory, referenced, localIdentity, providers, callerPrincipal] =
        await Promise.all([
          this.deps.listComputers(),
          identity.then((local) => this.readComputers([...held, local])),
          identity,
          this.deps.listAvailableProviders(),
          this.deps.getCallerPrincipal(),
        ]);
      const admission = { localIdentity, providers, callerPrincipal };
      this.admission = admission;
      // The listed copy of a computer both reads hold wins.
      const computers = [...referenced, ...directory];
      const previous = new Map(
        this.dialableComputers().map((computer) => [computer.id, computer])
      );
      const same = (computer: Computer): Computer => {
        const kept = previous.get(computer.id);
        return kept && isDeepStrictEqual(kept, computer) ? kept : computer;
      };
      // No list names every unlisted computer, so the ones held stay until
      // a read by id finds the backend has none. Held now, not when the reads
      // went out: one forgotten meanwhile stays out, one looked up stays in.
      const unlisted = this.dialableComputers().filter(
        ({ id, isListed }) => isListed === false && !this.forgotten.has(id)
      );
      this.thisMachine = [...computers, ...unlisted].find((computer) =>
        isThisMachine(computer, admission.localIdentity)
      );
      if (this.thisMachine) this.thisMachine = same(this.thisMachine);
      const computersById = new Map([
        ...this.sessionComputers,
        ...this.deleted,
        ...unlisted.map((computer) => [computer.id, computer] as const),
      ]);
      for (const computer of computers) {
        // A deletion found while the list was in flight is newer than it.
        if (this.deleted.has(computer.id) && !deletedBefore.has(computer.id)) {
          continue;
        }
        computersById.set(computer.id, same(computer));
        this.deleted.delete(computer.id);
      }
      this.remoteComputers = [...computersById.values()]
        .filter((computer) => isRemoteMachine({ computer, ...admission }))
        .sort((a, b) => a.name.localeCompare(b.name));
      // A computer listed again later must not count as dropped.
      const listed = new Set(this.remoteComputers.map(({ id }) => id));
      for (const id of this.connected) {
        if (!listed.has(id)) this.connected.delete(id);
      }
      this.syncHeldConnections();
    } catch (error) {
      logWarn('[MachineInventory] Cannot list computers', { cause: error });
    }
    this.loaded = true;
    this.emit();
  }

  /**
   * Reads the computers these references name. Each reference waits for its
   * own reads alone: the list of every computer on its host,
   * `MAX_COMPUTER_LIST_HOST_IDS` hosts to a request, and, where that list
   * answered without its computer, the computer by id, as a session can
   * record a host its computer's record doesn't name; one named without a
   * host is read by id. Nothing follows a list that failed. Sends no read
   * for what {@link asked} holds and joins the one that asked. A computer
   * the backend no longer has is forgotten, and answers as gone from then
   * on without a request. Hands `hold` what each read answers, once, as it
   * answers, a read it joined included. Reads nothing where no computer
   * list is served, as on a customer deployment, which has no remote
   * computers to hold.
   */
  private async readComputers(
    references: readonly ComputerReference[],
    hold?: (read: Computer[]) => void
  ): Promise<Computer[]> {
    if (references.length === 0 || !isComputerListAvailable()) return [];
    const plan = planComputerReads(references);
    const unlisted = plan.hostIds.filter((hostId) => !this.asked.has(hostId));
    for (const batch of chunk(unlisted, MAX_COMPUTER_LIST_HOST_IDS)) {
      const listed = this.settleRead(() =>
        this.deps.listComputersOnHosts(batch)
      );
      for (const hostId of batch) this.asked.set(hostId, listed);
    }
    const answered = new Set<Promise<ComputerRead>>();
    const found: Computer[] = [];
    // A read answers many references: a batch lists every host sent with it.
    const answer = async (read: Promise<ComputerRead>) => {
      const first = !answered.has(read);
      answered.add(read);
      const computers = await read;
      if (first && Array.isArray(computers)) {
        hold?.(computers);
        found.push(...computers);
      }
      return computers;
    };
    const onHosts = new Map(
      plan.hostIds.flatMap((hostId) => {
        const listed = this.asked.get(hostId);
        return listed ? [[hostId, answer(listed)] as const] : [];
      })
    );
    await Promise.all([
      ...plan.computerIds.map((computerId) =>
        answer(this.readById(computerId))
      ),
      ...references.map(async ({ hostId, computerId }) => {
        const onHost = hostId ? await onHosts.get(hostId) : undefined;
        if (
          computerId &&
          Array.isArray(onHost) &&
          !onHost.some(({ id }) => id === computerId)
        ) {
          await answer(this.readById(computerId));
        }
      }),
    ]);
    return found;
  }

  /** Reads one computer by id, in the read {@link asked} holds for it. */
  private readById(computerId: string): Promise<ComputerRead> {
    const asked = this.asked.get(computerId);
    if (asked) return asked;
    const read = this.settleRead(async () => {
      if (this.forgotten.has(computerId)) return [];
      const computer = await this.deps.getComputer(computerId);
      if (computer) return [computer];
      this.forgotten.add(computerId);
      return [];
    });
    this.asked.set(computerId, read);
    return read;
  }

  /**
   * Runs one read. A failure, whatever it is, holds nothing: the next
   * lookup after a load asks again.
   */
  private async settleRead(
    read: () => Promise<Computer[]>
  ): Promise<ComputerRead> {
    try {
      return await read();
    } catch (error) {
      logWarn(
        '[MachineInventory] Cannot read computers',
        describeFailure(error)
      );
      return { failure: error };
    }
  }

  private buildState(): MachineInventoryState {
    const local: MachineEntry = {
      id: LOCAL_MACHINE_ID,
      name: this.thisMachine?.name ?? this.deps.getLocalName(),
      kind: MachineKind.ThisMachine,
      state: MachineState.Connected,
      ...(this.thisMachine ? { computer: this.thisMachine } : {}),
    };
    const remote = this.remoteComputers.map((computer) =>
      this.buildComputerEntry(computer)
    );
    return {
      machines: [local, ...remote],
      ...(this.thisMachine
        ? { hostComputer: this.buildComputerEntry(this.thisMachine) }
        : {}),
    };
  }

  private buildComputerEntry(computer: Computer): MachineEntry {
    if (this.deleted.has(computer.id)) {
      return {
        id: computer.id,
        name: computer.name,
        kind: classifyComputer(computer),
        computer,
        state: MachineState.Deleted,
      };
    }
    const state = computerMachineState(
      computer,
      this.connectionStatus(computer.id)
    );
    const daemonVersion = this.deps.connections.getDaemonVersion(computer.id);
    return {
      id: computer.id,
      name: computer.name,
      kind: classifyComputer(computer),
      computer,
      ...(this.rebooting.has(computer.id) || this.recovering.has(computer.id)
        ? { state: MachineState.Waking }
        : state),
      ...(daemonVersion ? { daemonVersion } : {}),
    };
  }

  /** Follows the machines' connections while anyone subscribes; returns the stop. */
  private watchConnections(): () => void {
    this.unsubscribeConnections =
      this.deps.connections.subscribeComputerConnections(() => this.emit());
    this.trackConnections();
    return () => {
      this.unsubscribeConnections?.();
      this.unsubscribeConnections = undefined;
      this.connected.clear();
      for (const machineId of [...this.droppedRedials.keys()]) {
        this.cancelDroppedRedial(machineId);
      }
    };
  }

  private emit(): void {
    for (const machineId of this.recovering) {
      if (
        this.deps.connections.getComputerConnectionStatus(machineId).phase ===
        ComputerConnectionPhase.Connected
      ) {
        this.recovering.delete(machineId);
      }
    }
    if (this.unsubscribeConnections) this.trackConnections();
    this.stale = true;
    this.changes.notify();
  }
}

async function listAllowedProviders() {
  try {
    return await listAvailableComputerProviders();
  } catch (error) {
    logWarn('[MachineInventory] Cannot read computer policy', {
      cause: error,
    });
    return null;
  }
}

let inventory: MachineInventory | null = null;

export function getMachineInventory(): MachineInventory {
  inventory ??= new MachineInventory({
    listComputers: async () => (await listComputers()).computers,
    listComputersOnHosts: async (hostIds) =>
      (await listComputersOnHosts(hostIds)).computers,
    getComputer: getComputerById,
    rebootComputer,
    recordComputerActivity,
    listAvailableProviders: listAllowedProviders,
    getCallerPrincipal: async () => {
      const user = await getAuthedUser(getRuntimeAuthConfig());
      return user
        ? { kind: user.principalKind ?? 'human', id: user.userId }
        : undefined;
    },
    getLocalIdentity: getLocalMachineIdentity,
    getLocalName: getLocalMachineName,
    getLocalController: () =>
      getTuiDaemonAdapter().ensureConnectedAndGetController(),
    connections: {
      connectComputerForView: (computer, options) =>
        getRemoteComputerDaemonService().connectComputerForView(
          computer,
          options
        ),
      getComputerConnectionStatus: (computerId) =>
        getRemoteComputerDaemonService().getComputerConnectionStatus(
          computerId
        ),
      subscribeComputerConnections: (listener) =>
        getRemoteComputerDaemonService().subscribeComputerConnections(listener),
      getDaemonVersion: (computerId) =>
        getRemoteComputerDaemonService().getDaemonVersion(computerId),
      holdViewConnections: (machineIds) =>
        getRemoteComputerDaemonService().holdViewConnections(machineIds),
      holdOpenViewConnections: () =>
        getRemoteComputerDaemonService().holdOpenViewConnections(),
    },
    now: Date.now,
  });
  getTuiDaemonAdapter().setMachineInventory(inventory);
  return inventory;
}
