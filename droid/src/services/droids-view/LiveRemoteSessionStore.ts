import { DroidEvent } from '@factory/daemon-sdk';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidWorkingState,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import {
  hasMissionV2SessionTag,
  rollUpChildWorkingState,
} from '@factory/utils/session';

import { getRemoteComputerDaemonService } from '@/services/daemon/RemoteComputerDaemonService';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  LIVE_REMOTE_RELIST_CONNECTED_MS,
  LIVE_REMOTE_RELIST_PAUSED_MS,
  LIVE_REMOTE_RELIST_UNCONNECTED_MS,
} from '@/services/droids-view/constants';
import {
  getListedPromptKind,
  getRemoteCallMachineKind,
  getRemoteDaemonMachineId,
  logRemoteCall,
  scopedToOwner,
} from '@/services/droids-view/droidState';
import {
  DroidPromptKind,
  LiveSessionsCallReason,
  RemoteCallSource,
  RemoteCallTarget,
} from '@/services/droids-view/enums';
import { getRemoteSessionWarmer } from '@/services/droids-view/RemoteSessionWarmer';
import type { RemoteSessionWarmerHold } from '@/services/droids-view/RemoteSessionWarmerHold';
import type {
  CatalogSessionNotification,
  DaemonListing,
  LiveDroidState,
  LiveRemoteMachineWatch,
  LiveRemoteSession,
  LiveRemoteSessionStoreDeps,
  LiveRemoteSessionWatch,
  LiveRemoteWorkingStateChange,
  WarmCandidate,
} from '@/services/droids-view/types';
import { MachineKind, MachineState } from '@/services/machines/enums';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import type { MachineEntry } from '@/services/machines/types';
import { getRoutableMachines } from '@/services/machines/utils';
import { createChangeSignal } from '@/utils/changeSignal';

import type { DaemonOpenedSessionInfo } from '@factory/droid-sdk-core/protocol/daemon';

/**
 * How long a view that lists sessions on these machines waits before
 * listing them again, so it notices what changed where no daemon pushes it:
 * soon while a machine is starting, not listed yet, or unconnected with an
 * active session on it; less often while one is paused; rarely otherwise.
 * An unconnected machine whose sessions are all idle has nothing to notice
 * until one starts, which a later listing shows.
 *
 * `activeByMachine` maps each machine to whether it runs an active session.
 */
export function getRelistIntervalMs(
  activeByMachine: ReadonlyMap<string, boolean>,
  machines: readonly MachineEntry[]
): number {
  const byId = new Map(machines.map((machine) => [machine.id, machine]));
  let interval = LIVE_REMOTE_RELIST_CONNECTED_MS;
  for (const [machineId, active] of activeByMachine) {
    if (!getRemoteDaemonMachineId(machineId)) continue;
    const state = byId.get(machineId)?.state;
    if (state === undefined || state === MachineState.Provisioning) {
      return LIVE_REMOTE_RELIST_UNCONNECTED_MS;
    }
    if (state === MachineState.Connected) continue;
    if (state === MachineState.Paused) {
      interval = LIVE_REMOTE_RELIST_PAUSED_MS;
    } else if (active) {
      return LIVE_REMOTE_RELIST_UNCONNECTED_MS;
    }
  }
  return interval;
}

/** A machine's listing in flight. */
interface ListingInFlight {
  /** Why to list the machine once more after it; null not to. */
  again: LiveSessionsCallReason | null;
  done: Promise<void>;
}

interface MachineListing extends DaemonListing {
  /** The notification count when the listing started; it reflects those before. */
  startedAfter: number;
}

/** What a session's notifications reported since its machine was listed. */
interface NotifiedState {
  machineId: string;
  /** The latest working state that changed what the store shows. */
  workingState?: DroidWorkingState;
  title?: string;
  /** Orders notifications against listings; see {@link LiveRemoteSessionStore.sequence}. */
  sequence: number;
  /** The latest working state reported, repeats included. */
  heard?: { workingState: DroidWorkingState; sequence: number };
  titleSequence?: number;
  /**
   * When the latest working state other than Idle arrived, in epoch
   * milliseconds.
   */
  at?: number;
}

/**
 * What the daemons of connected machines report about the sessions they
 * run, whether or not this TUI loaded them, for the sessions views watch.
 * It loads nothing, and keeps every rule that lets an idle computer pause:
 * - It dials watched machines without waking them, and again, even after a
 *   failed dial, when a watch reports a session there newly active, or a
 *   wake names the machine.
 * - Once a machine connects, it lists the machine's opened sessions only
 *   when this machine or a BYOM machine runs it, a watched session there is
 *   active, or a wake dialed it. A computer whose watched sessions are all
 *   idle gets no call otherwise.
 * - After that, the daemon's pushed working-state and title notifications
 *   keep it current. It lists the machine again only on a notification: for
 *   a session it doesn't know, or that its listing doesn't name as opened,
 *   such as one just started, or one that waits on the user, so the listing
 *   names the prompt.
 * It never lists a machine on a timer.
 * A machine watch, such as the Droids view's, follows machines whatever
 * their sessions, and may have them listed as they connect; the relists
 * notifications cause stay limited to the machines of watched sessions.
 */
export class LiveRemoteSessionStore {
  private readonly deps: LiveRemoteSessionStoreDeps;

  private readonly changes = createChangeSignal('LiveRemoteSessionStore');

  private readonly workingStateListeners = new Set<
    (change: LiveRemoteWorkingStateChange) => void
  >();

  private readonly watches = new Map<
    LiveRemoteSessionWatch,
    readonly WarmCandidate[]
  >();

  private readonly machineWatches = new Map<
    LiveRemoteMachineWatch,
    { machineIds: readonly string[]; listOnConnect: boolean }
  >();

  /** Every watch's sessions, by session id. */
  private watched = new Map<string, WarmCandidate>();

  /** The machines of watched sessions. */
  private watchedMachines = new Set<string>();

  /** The machines machine watches follow. */
  private followedMachines = new Set<string>();

  /** Followed machines listed once they connect. */
  private listOnConnectMachines = new Set<string>();

  /** Watched machines a wake dialed, listed once they connect. */
  private woken = new Set<string>();

  private connected = new Set<string>();

  /** What each connected machine's daemon listed since it connected. */
  private readonly listings = new Map<string, MachineListing>();

  /** Machines being listed, and whether to list them again after. */
  private readonly listingsInFlight = new Map<string, ListingInFlight>();

  /**
   * Counts each machine's connections, so a listing that answers after its
   * machine dropped is dropped.
   */
  private readonly connections = new Map<string, number>();

  /** Notified state newer than each session's listing. */
  private readonly notified = new Map<string, NotifiedState>();

  /**
   * Counts notifications, so a listing drops the ones that arrived before
   * it started, which it already reflects.
   */
  private sequence = 0;

  private warmHold: RemoteSessionWarmerHold | undefined;

  private unsubscribers: Array<() => void> = [];

  constructor(deps: LiveRemoteSessionStoreDeps) {
    this.deps = deps;
  }

  readonly subscribe = this.changes.subscribe;

  /**
   * Hears each working state a connected machine's daemon reports for one
   * of its own sessions, as it arrives; a state that repeats is reported
   * again, as each step a session saves is.
   */
  readonly subscribeWorkingStates = (
    listener: (change: LiveRemoteWorkingStateChange) => void
  ): (() => void) => {
    this.workingStateListeners.add(listener);
    return () => {
      this.workingStateListeners.delete(listener);
    };
  };

  /** Follows sessions until the watch is released. */
  hold(): LiveRemoteSessionWatch {
    const watch: LiveRemoteSessionWatch = {
      watch: (sessions) => {
        if (!this.watches.has(watch)) return;
        this.watches.set(watch, sessions);
        this.sync();
      },
      release: () => {
        if (!this.watches.delete(watch)) return;
        if (this.watches.size === 0) {
          this.warmHold?.release();
          this.warmHold = undefined;
        }
        this.released();
      },
    };
    if (this.holders === 0) this.start();
    // Only session watches dial, and each time one opens after none, it
    // dials their machines afresh.
    if (this.watches.size === 0) this.warmHold = this.deps.warmer.hold();
    this.watches.set(watch, []);
    return watch;
  }

  /** Follows machines, whatever their sessions, until the watch is released. */
  holdMachines(): LiveRemoteMachineWatch {
    const watch: LiveRemoteMachineWatch = {
      watch: (machineIds, { listOnConnect }) => {
        if (!this.machineWatches.has(watch)) return;
        this.machineWatches.set(watch, { machineIds, listOnConnect });
        this.sync();
      },
      release: () => {
        if (!this.machineWatches.delete(watch)) return;
        this.released();
      },
    };
    if (this.holders === 0) this.start();
    this.machineWatches.set(watch, { machineIds: [], listOnConnect: false });
    return watch;
  }

  /** The machine's listing, while it is connected and was listed. */
  getListing(machineId: string): DaemonListing | undefined {
    return this.connected.has(machineId)
      ? this.listings.get(machineId)
      : undefined;
  }

  /**
   * What each session's notifications reported since its machine was last
   * listed: the latest working state, even one that repeats, and the latest
   * title.
   */
  getHeardStates(): ReadonlyMap<string, LiveDroidState> {
    const states = new Map<string, LiveDroidState>();
    for (const [sessionId, state] of this.notified) {
      const listedAfter =
        this.listings.get(state.machineId)?.startedAfter ?? -1;
      const title =
        (state.titleSequence ?? -1) > listedAfter ? state.title : undefined;
      if (state.heard === undefined && title === undefined) continue;
      states.set(sessionId, {
        machineId: state.machineId,
        workingState: state.heard?.workingState,
        title,
        at: state.at,
      });
    }
    return states;
  }

  /**
   * Lists a connected machine, or joins its listing in flight. Resolves once
   * that listing settles.
   */
  list(machineId: string): Promise<void> {
    if (!this.connected.has(machineId)) return Promise.resolve();
    return (
      this.listingsInFlight.get(machineId)?.done ??
      this.listMachine(machineId, LiveSessionsCallReason.Baseline)
    );
  }

  /**
   * The machines of watched sessions may have woken, as a message sent to
   * one of their sessions wakes it: dials them now, past a recent failure as
   * often as the warmer allows, and lists each once as it connects, whatever
   * its sessions, so its notifications take over. A connected one not listed
   * yet is listed now.
   */
  wake(machineIds: readonly string[]): void {
    const woken = machineIds.filter(
      (machineId) =>
        this.watchedMachines.has(machineId) &&
        getRemoteDaemonMachineId(machineId) !== undefined
    );
    const dials = new Set<string>();
    for (const machineId of woken) {
      if (!this.connected.has(machineId)) {
        this.woken.add(machineId);
        dials.add(machineId);
      } else if (
        !this.listings.has(machineId) &&
        !this.listingsInFlight.has(machineId)
      ) {
        void this.listMachine(machineId, LiveSessionsCallReason.Baseline);
      }
    }
    if (dials.size > 0) this.warm(dials);
  }

  /**
   * What the session's daemon reports, or undefined when it reported
   * nothing yet: its machine isn't connected, or wasn't listed and the
   * session sent no notification since. A Task subagent's state rolls into
   * the session that started it.
   */
  getSession(sessionId: string): LiveRemoteSession | undefined {
    const machineId =
      this.watched.get(sessionId)?.machineId ??
      this.findListedMachine(sessionId);
    if (machineId === undefined || !this.connected.has(machineId)) {
      return undefined;
    }
    const listing = this.listings.get(machineId);
    const notified = this.notified.get(sessionId);
    const fromMachine =
      notified?.machineId === machineId ? notified : undefined;
    if (!listing && fromMachine?.workingState === undefined) return undefined;
    const opened = listing?.opened.get(sessionId);
    // A connected daemon that doesn't hold the session open runs no turn.
    const ownState =
      fromMachine?.workingState ??
      opened?.workingState ??
      DroidWorkingState.Idle;
    // The counts come from a listing older than a notified state, so they
    // may name a prompt that was answered.
    const counted = fromMachine?.workingState === undefined;
    const childStates = listing
      ? [...listing.opened.values()]
          // A lead's mission agents name it as their caller but report
          // their own state; only Task subagents roll up.
          .filter(
            (child) =>
              child.callingSessionId === sessionId &&
              !hasMissionV2SessionTag(child.tags)
          )
          .map(
            (child) =>
              this.readState(machineId, child.sessionId) ?? child.workingState
          )
      : [];
    const ownPrompt = getListedPromptKind({
      pendingPermissions: counted
        ? opened?.pendingPermissionRequestCount
        : undefined,
      pendingQuestions: counted
        ? opened?.pendingAskUserRequestCount
        : undefined,
      workingState: ownState,
    });
    // A subagent's permission wait outranks the session's own question.
    const promptKind = childStates.includes(
      DroidWorkingState.WaitingForToolConfirmation
    )
      ? DroidPromptKind.Permission
      : ownPrompt;
    return {
      sessionId,
      machineId,
      workingState: rollUpChildWorkingState(ownState, childStates) ?? ownState,
      promptKind,
      title: fromMachine?.title ?? null,
      tags: opened?.tags,
    };
  }

  /**
   * The sessions the watched machines' daemons listed as opened, watched or
   * not, so a view can find sessions that started since it listed its own.
   */
  getOpenedSessions(): LiveRemoteSession[] {
    return [...this.listings.keys()].flatMap((machineId) =>
      [...(this.getListing(machineId)?.opened.keys() ?? [])].flatMap(
        (sessionId) => {
          const session = this.getSession(sessionId);
          return session ? [session] : [];
        }
      )
    );
  }

  /** Whether the connected machine's daemon listed the session as opened. */
  isOpened(sessionId: string, machineId: string): boolean {
    return this.getListing(machineId)?.opened.has(sessionId) === true;
  }

  /** {@link getRelistIntervalMs} for these machines. */
  getRelistIntervalMs(activeByMachine: ReadonlyMap<string, boolean>): number {
    return getRelistIntervalMs(activeByMachine, this.deps.getMachines());
  }

  /** Stops following every watch, as when the daemon adapter is replaced. */
  dispose(): void {
    this.watches.clear();
    this.machineWatches.clear();
    this.stop();
  }

  private get holders(): number {
    return this.watches.size + this.machineWatches.size;
  }

  private released(): void {
    if (this.holders === 0) this.stop();
    else this.sync();
  }

  private start(): void {
    this.connected = new Set();
    this.unsubscribers = [
      this.deps.subscribeSessionNotifications((machineId, params) => {
        try {
          this.handleNotification(machineId, params);
        } catch (error) {
          logWarn('[LiveRemoteSessions] Could not apply a notification', {
            machineId,
            cause: error,
          });
        }
      }),
      this.deps.subscribeMachines(() => this.sync()),
    ];
  }

  /** Nothing keeps the store current once no watch holds it. */
  private stop(): void {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
    this.warmHold?.release();
    this.warmHold = undefined;
    this.watched = new Map();
    this.watchedMachines = new Set();
    this.followedMachines = new Set();
    this.listOnConnectMachines = new Set();
    this.woken = new Set();
    for (const machineId of this.connected) this.dropMachine(machineId);
    this.connected = new Set();
    this.changes.notify();
  }

  /**
   * Applies a change of what is watched or of which machines are connected:
   * forgets machines that dropped, lists those that joined where the rules
   * allow, and dials the rest.
   */
  private sync(): void {
    if (this.holders === 0) return;
    const watched = new Map<string, WarmCandidate>();
    for (const sessions of this.watches.values()) {
      for (const session of sessions) watched.set(session.sessionId, session);
    }
    this.watched = watched;
    this.watchedMachines = new Set(
      [...watched.values()].map(({ machineId }) => machineId)
    );
    const followed = [...this.machineWatches.values()];
    this.followedMachines = new Set(
      followed.flatMap(({ machineIds }) => machineIds)
    );
    this.listOnConnectMachines = new Set(
      followed.flatMap(({ machineIds, listOnConnect }) =>
        listOnConnect ? machineIds : []
      )
    );
    this.woken = new Set(
      [...this.woken].filter((machineId) => this.watchedMachines.has(machineId))
    );
    const connected = new Set(
      [...this.watchedMachines, ...this.followedMachines].filter((machineId) =>
        this.deps.isMachineConnected(machineId)
      )
    );
    let changed = false;
    for (const machineId of this.connected) {
      if (connected.has(machineId)) continue;
      this.dropMachine(machineId);
      changed = true;
    }
    const joined = new Set(
      [...connected].filter((machineId) => !this.connected.has(machineId))
    );
    if (joined.size > 0) changed = true;
    this.connected = connected;
    for (const machineId of connected) {
      if (
        !this.listings.has(machineId) &&
        !this.listingsInFlight.has(machineId) &&
        (joined.has(machineId)
          ? this.mayListOnConnect(machineId)
          : this.mayListWatchedMachine(machineId))
      ) {
        void this.listMachine(machineId, LiveSessionsCallReason.Baseline);
      }
    }
    this.warm();
    if (changed) this.changes.notify();
  }

  /**
   * Dials the unconnected machines of watched sessions the inventory lists;
   * `changed` ones past a recent failure, as the warmer allows.
   */
  private warm(changed?: ReadonlySet<string>): void {
    this.warmHold?.warm(
      [...this.watched.values()].flatMap((session) =>
        getRemoteDaemonMachineId(session.machineId) &&
        this.isListedInInventory(session.machineId)
          ? [session]
          : []
      ),
      { isConnected: (machineId) => this.connected.has(machineId), changed }
    );
  }

  /** A machine watch may list any machine it follows as it connects. */
  private mayListOnConnect(machineId: string): boolean {
    return (
      this.listOnConnectMachines.has(machineId) ||
      this.woken.has(machineId) ||
      this.mayListWatchedMachine(machineId)
    );
  }

  /** This machine and BYOM machines never pause, so listing them is free. */
  private mayListWatchedMachine(machineId: string): boolean {
    if (!this.watchedMachines.has(machineId)) return false;
    const kind = getRemoteCallMachineKind(machineId, this.deps.getMachines());
    if (kind !== MachineKind.DroidComputer) return true;
    return [...this.watched.values()].some(
      (session) => session.machineId === machineId && session.active
    );
  }

  private isListedInInventory(machineId: string): boolean {
    return this.deps.getMachines().some((machine) => machine.id === machineId);
  }

  private dropMachine(machineId: string): void {
    this.listings.delete(machineId);
    this.connections.set(machineId, (this.connections.get(machineId) ?? 0) + 1);
    for (const [sessionId, state] of this.notified) {
      if (state.machineId === machineId) this.notified.delete(sessionId);
    }
  }

  private handleNotification(
    machineId: string,
    { sessionId, notification }: CatalogSessionNotification
  ): void {
    // A followed machine's notifications count even before the inventory
    // has it connected.
    if (
      !this.connected.has(machineId) &&
      !this.followedMachines.has(machineId)
    ) {
      return;
    }
    const listing = this.listings.get(machineId);
    const listedOpened = listing?.opened.has(sessionId) === true;
    const known =
      this.watched.get(sessionId)?.machineId === machineId || listedOpened;
    // A listed machine's listing must name a session that just started there,
    // watched or not; an unlisted one is called only for a session nobody
    // watches, so an idle computer can still pause. Only the machines of
    // watched sessions are listed again for a notification.
    const relists =
      this.watchedMachines.has(machineId) && this.connected.has(machineId);
    const unlisted = listing ? !listedOpened : !known;
    if (
      notification.type === SessionNotificationType.DROID_WORKING_STATE_CHANGED
    ) {
      // Each step a session saves, and a reconnect, repeat the state; the
      // store already shows it, and a listing already named its prompt.
      const repeat =
        known && this.readState(machineId, sessionId) === notification.newState;
      const previous = this.notified.get(sessionId);
      const kept = previous?.machineId === machineId ? previous : undefined;
      const sequence = ++this.sequence;
      this.notified.set(sessionId, {
        ...previous,
        machineId,
        // A repeat leaves what the store shows as it was.
        workingState: repeat ? kept?.workingState : notification.newState,
        sequence: repeat ? (kept?.sequence ?? sequence) : sequence,
        heard: { workingState: notification.newState, sequence },
        // As in Desktop's session list, only a working state other than Idle
        // is activity: a closing worker or a reconnect also sends Idle, and
        // the daemon's own `updatedAt` moves only on new messages and
        // completed turns.
        at:
          notification.newState === DroidWorkingState.Idle
            ? kept?.at
            : this.deps.now(),
      });
      if (!repeat && relists) {
        if (unlisted) {
          void this.listMachine(
            machineId,
            LiveSessionsCallReason.UnknownSession
          );
        } else if (
          notification.newState === DroidWorkingState.WaitingForToolConfirmation
        ) {
          void this.listMachine(machineId, LiveSessionsCallReason.Waiting);
        }
      }
      this.reportWorkingState({
        sessionId,
        machineId,
        workingState: notification.newState,
        storeChanged: !repeat,
      });
      if (!repeat) this.changes.notify();
    } else if (
      notification.type === SessionNotificationType.SESSION_TITLE_UPDATED
    ) {
      const notified = this.notified.get(sessionId);
      if (
        notified?.machineId === machineId &&
        notified.title === notification.title
      ) {
        return;
      }
      const titleSequence = ++this.sequence;
      this.notified.set(sessionId, {
        ...notified,
        machineId,
        title: notification.title,
        titleSequence,
        sequence: notified?.sequence ?? titleSequence,
      });
      this.changes.notify();
    }
  }

  /**
   * Lists the opened sessions of a connected machine's daemon. A call during
   * the machine's listing lists it once more after it.
   */
  private listMachine(
    machineId: string,
    reason: LiveSessionsCallReason
  ): Promise<void> {
    const inFlight = this.listingsInFlight.get(machineId);
    if (inFlight) {
      inFlight.again = reason;
      return inFlight.done;
    }
    const entry: ListingInFlight = { again: null, done: Promise.resolve() };
    this.listingsInFlight.set(machineId, entry);
    entry.done = this.runListMachine(machineId, reason, entry);
    return entry.done;
  }

  private async runListMachine(
    machineId: string,
    reason: LiveSessionsCallReason,
    entry: ListingInFlight
  ): Promise<void> {
    const connection = this.connections.get(machineId) ?? 0;
    const startedAfter = this.sequence;
    logRemoteCall({
      source: RemoteCallSource.LiveSessions,
      target: RemoteCallTarget.Daemon,
      method: 'list_opened_sessions',
      machine: { id: machineId, machines: this.deps.getMachines() },
      reason,
    });
    let opened: readonly DaemonOpenedSessionInfo[] | null = null;
    try {
      opened = await this.deps.listOpenedSessions(machineId);
    } catch (error) {
      logWarn("[LiveRemoteSessions] Could not list a machine's sessions", {
        machineId,
        cause: error,
      });
    } finally {
      this.listingsInFlight.delete(machineId);
    }
    const current =
      this.connected.has(machineId) &&
      (this.connections.get(machineId) ?? 0) === connection;
    if (opened && current) {
      this.woken.delete(machineId);
      this.listings.set(machineId, {
        opened: new Map(opened.map((session) => [session.sessionId, session])),
        startedAfter,
      });
      // The listing's working states are fresher than those notified
      // before it; it carries no titles.
      for (const [sessionId, state] of this.notified) {
        if (state.machineId !== machineId) continue;
        const next = {
          ...state,
          workingState:
            state.sequence > startedAfter ? state.workingState : undefined,
          heard:
            state.heard && state.heard.sequence > startedAfter
              ? state.heard
              : undefined,
        };
        if (
          next.workingState === undefined &&
          next.title === undefined &&
          next.heard === undefined
        ) {
          this.notified.delete(sessionId);
        } else {
          this.notified.set(sessionId, next);
        }
      }
      this.changes.notify();
    }
    if (current) {
      if (entry.again) void this.listMachine(machineId, entry.again);
    } else if (
      // The machine dropped and connected again during the listing, so the
      // sync that saw it connect skipped it for the listing in flight.
      this.connected.has(machineId) &&
      !this.listings.has(machineId) &&
      !this.listingsInFlight.has(machineId) &&
      (entry.again !== null || this.mayListOnConnect(machineId))
    ) {
      void this.listMachine(
        machineId,
        entry.again ?? LiveSessionsCallReason.Baseline
      );
    }
  }

  /**
   * The working state of a session on `machineId` as last notified, or as
   * listed; undefined when neither reported it.
   */
  private readState(
    machineId: string,
    sessionId: string
  ): DroidWorkingState | undefined {
    const notified = this.notified.get(sessionId);
    return notified?.machineId === machineId &&
      notified.workingState !== undefined
      ? notified.workingState
      : this.listings.get(machineId)?.opened.get(sessionId)?.workingState;
  }

  private findListedMachine(sessionId: string): string | undefined {
    for (const [machineId, listing] of this.listings) {
      if (listing.opened.has(sessionId)) return machineId;
    }
    return undefined;
  }

  private reportWorkingState(change: LiveRemoteWorkingStateChange): void {
    for (const listener of this.workingStateListeners) {
      try {
        listener(change);
      } catch (error) {
        logWarn('[LiveRemoteSessions] A working-state listener failed', {
          cause: error,
        });
      }
    }
  }
}

/** The daemon adapter's store, which listens to that adapter's events. */
const getAdapterStore = scopedToOwner(
  () => getTuiDaemonAdapter(),
  (adapter) => {
    const inventory = getMachineInventory();
    const events = adapter.getControllerEvents();
    return new LiveRemoteSessionStore({
      subscribeSessionNotifications: (listener) => {
        events.on(DroidEvent.SessionNotification, listener);
        return () => {
          events.off(DroidEvent.SessionNotification, listener);
        };
      },
      getMachines: () => getRoutableMachines(inventory.getState()),
      subscribeMachines: (listener) => inventory.subscribe(listener),
      isMachineConnected: (machineId) => adapter.isMachineConnected(machineId),
      listOpenedSessions: async (machineId) => {
        if (machineId === LOCAL_MACHINE_ID) {
          return await adapter.listOpenedSessions();
        }
        const daemon =
          getRemoteComputerDaemonService().getConnectedControllerForMachineId(
            machineId
          );
        return daemon ? await daemon.listOpenedSessions() : null;
      },
      warmer: getRemoteSessionWarmer(),
      now: Date.now,
    });
  }
);

export function getLiveRemoteSessionStore(): LiveRemoteSessionStore {
  return getAdapterStore();
}
