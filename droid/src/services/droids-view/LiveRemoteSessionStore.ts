import { DroidEvent } from '@factory/daemon-sdk';
import { ActivitySource } from '@factory/daemon-sdk/activity';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import {
  decodeWorkingState,
  DroidWorkingState,
  SessionNotificationType,
  toTurnState,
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
  HeardTitle,
  LiveRemoteMachineWatch,
  LiveRemoteSession,
  LiveRemoteSessionStoreDeps,
  LiveRemoteSessionWatch,
  WarmCandidate,
} from '@/services/droids-view/types';
import { MachineKind, MachineState } from '@/services/machines/enums';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import type { MachineEntry } from '@/services/machines/types';
import { getRoutableMachines } from '@/services/machines/utils';
import { createChangeSignal } from '@/utils/changeSignal';

import type { ActivitySnapshot } from '@factory/daemon-sdk/activity';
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
  /** The answer is stale for good: the machine dropped while it was in flight. */
  stale: boolean;
  done: Promise<void>;
}

interface MachineListing extends DaemonListing {
  opened: Map<string, DaemonOpenedSessionInfo>;
  /** The notification count when the listing started; it reflects those before. */
  startedAfter: number;
}

/** The latest title a session's notifications reported. */
interface NotifiedTitle extends HeardTitle {
  /** Orders the title against listings; see {@link LiveRemoteSessionStore.sequence}. */
  sequence: number;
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
 * - After that, the activity store, which hears the daemon's pushed working
 *   states, and the daemon's title notifications keep it current. It lists
 *   the machine again only on a working state: for a session it doesn't
 *   know, or that its listing doesn't name as opened, such as one just
 *   started, one that waits on the user, or a workstream turn that ended,
 *   so the listing names its prompts. Resolving an idle question on a
 *   watched machine refreshes the count even if the prior read is in flight.
 * It never lists a machine on a timer.
 * A machine watch, such as the Droids view's, follows machines whatever
 * their sessions, and may have them listed as they connect; the relists
 * notifications cause stay limited to the machines of watched sessions.
 */
export class LiveRemoteSessionStore {
  private readonly deps: LiveRemoteSessionStoreDeps;

  private readonly changes = createChangeSignal('LiveRemoteSessionStore');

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

  /** Each session's latest title, while its machine stays connected. */
  private readonly titles = new Map<string, NotifiedTitle>();

  /**
   * Counts title notifications, so a listing marks the ones that arrived
   * before it started as older than it.
   */
  private sequence = 0;

  private warmHold: RemoteSessionWarmerHold | undefined;

  private unsubscribers: Array<() => void> = [];

  constructor(deps: LiveRemoteSessionStoreDeps) {
    this.deps = deps;
  }

  readonly subscribe = this.changes.subscribe;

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
   * The latest title each session's notifications reported since its
   * machine was last listed.
   */
  getHeardTitles(): ReadonlyMap<string, HeardTitle> {
    const titles = new Map<string, HeardTitle>();
    for (const [sessionId, { machineId, title, sequence }] of this.titles) {
      const listedAfter = this.listings.get(machineId)?.startedAfter ?? -1;
      if (sequence > listedAfter) titles.set(sessionId, { machineId, title });
    }
    return titles;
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
    const reported = this.readState(sessionId, machineId);
    if (!listing && !reported) return undefined;
    const opened = listing?.opened.get(sessionId);
    // A connected daemon that doesn't hold the session open runs no turn.
    const ownState = reported?.state ?? DroidWorkingState.Idle;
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
              this.readState(child.sessionId, machineId)?.state ??
              DroidWorkingState.Idle
          )
      : [];
    const ownPrompt = getListedPromptKind({
      pendingPermissions: opened?.pendingPermissionRequestCount,
      pendingQuestions: opened?.pendingAskUserRequestCount,
      workingState: ownState,
    });
    // A subagent's permission wait outranks the session's own question.
    const promptKind = childStates.includes(
      DroidWorkingState.WaitingForToolConfirmation
    )
      ? DroidPromptKind.Permission
      : ownPrompt;
    const titled = this.titles.get(sessionId);
    return {
      sessionId,
      machineId,
      workingState: rollUpChildWorkingState(ownState, childStates) ?? ownState,
      promptKind,
      title: titled?.machineId === machineId ? titled.title : null,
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
      this.deps.activity.subscribe((machineId, changed, source) => {
        try {
          this.handleActivity(machineId, changed, source);
        } catch (error) {
          logWarn('[LiveRemoteSessions] Could not apply a working state', {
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
    const inFlight = this.listingsInFlight.get(machineId);
    if (inFlight) inFlight.stale = true;
    for (const [sessionId, { machineId: titled }] of this.titles) {
      if (titled === machineId) this.titles.delete(sessionId);
    }
  }

  /**
   * Keeps each session's latest title and refreshes an idle session's
   * questions when one is answered without another turn.
   */
  private handleNotification(
    machineId: string,
    { sessionId, notification }: CatalogSessionNotification
  ): void {
    if (notification.type === SessionNotificationType.ASK_USER_RESOLVED) {
      if (
        !this.watchedMachines.has(machineId) ||
        !this.connected.has(machineId)
      )
        return;
      const opened = this.getListing(machineId)?.opened.get(sessionId);
      // A resolution can overtake the first listing carrying the question.
      // Its previous row may still say running or have no counts yet.
      const state =
        this.readState(sessionId, machineId)?.state ?? opened?.workingState;
      if (
        (state === undefined ||
          toTurnState(state) === DroidWorkingState.Idle) &&
        ((opened?.pendingAskUserRequestCount ?? 0) > 0 ||
          (this.listingsInFlight.has(machineId) &&
            (opened !== undefined ||
              this.watched.get(sessionId)?.machineId === machineId)))
      ) {
        void this.listMachine(machineId, LiveSessionsCallReason.Waiting);
      }
      return;
    }
    if (
      notification.type !== SessionNotificationType.SESSION_TITLE_UPDATED ||
      (!this.connected.has(machineId) && !this.followedMachines.has(machineId))
    ) {
      return;
    }
    const titled = this.titles.get(sessionId);
    if (
      titled?.machineId === machineId &&
      titled.title === notification.title
    ) {
      return;
    }
    this.titles.set(sessionId, {
      machineId,
      title: notification.title,
      sequence: ++this.sequence,
    });
    this.changes.notify();
  }

  /**
   * Applies what the activity store heard from a connected or followed
   * machine; a followed machine's reports count before the inventory has it
   * connected. A report that changes what {@link getSession} reads is told
   * to subscribers. A repeat, as each step a session saves sends, changes
   * nothing for a known session, one a watch names on that machine or its
   * listing names; an unknown session's report never repeats. A connected
   * watched machine is listed again for a session its listing doesn't name,
   * and when a session starts waiting or a workstream turn ends, so the listing
   * names the prompt. Only a current report that `source`, the writer, did
   * not take from a listing requests a listing: the snapshot a session shows
   * can be its loaded row while a listing is what changed it.
   */
  private handleActivity(
    machineId: string,
    changed: ReadonlyMap<string, ActivitySnapshot | undefined>,
    source: ActivitySource
  ): void {
    if (
      !this.connected.has(machineId) &&
      !this.followedMachines.has(machineId)
    ) {
      return;
    }
    const listing = this.listings.get(machineId);
    const relists =
      this.watchedMachines.has(machineId) && this.connected.has(machineId);
    let shown = false;
    for (const [sessionId, previous] of changed) {
      const next = this.readState(sessionId, machineId);
      const before = previous?.current ? previous : undefined;
      const listed = listing?.opened.has(sessionId) === true;
      const known =
        this.watched.get(sessionId)?.machineId === machineId || listed;
      // Each step a session saves, and a reconnect, repeat the state; the
      // view already shows it.
      const repeat =
        known && before !== undefined && before.state === next?.state;
      // Waiting and plain Idle are one turn state: moving between them
      // answers no prompt, so the listing still names it.
      if (
        listing &&
        next !== undefined &&
        (before === undefined ||
          toTurnState(before.state) !== toTurnState(next.state))
      ) {
        this.voidListedPrompts(listing, sessionId);
      }
      if (known && (before === next || repeat)) continue;
      shown = true;
      if (!relists || next === undefined || source === ActivitySource.Listing)
        continue;
      // A listed machine's listing must name a session that just started
      // there, watched or not; an unlisted one is called only for a session
      // nobody watches, so an idle computer can still pause.
      if (listing ? !listed : !known) {
        void this.listMachine(machineId, LiveSessionsCallReason.UnknownSession);
      } else if (
        next.state === DroidWorkingState.WaitingForToolConfirmation ||
        // The daemon starts counting queued workstream questions when the
        // participant finishes its turn, without a tool-confirmation wait.
        (toTurnState(next.state) === DroidWorkingState.Idle &&
          (before === undefined ||
            toTurnState(before.state) !== DroidWorkingState.Idle) &&
          hasMissionV2SessionTag(listing?.opened.get(sessionId)?.tags))
      ) {
        void this.listMachine(machineId, LiveSessionsCallReason.Waiting);
      }
    }
    if (shown) this.changes.notify();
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
    const entry: ListingInFlight = {
      again: null,
      stale: false,
      done: Promise.resolve(),
    };
    this.listingsInFlight.set(machineId, entry);
    entry.done = this.runListMachine(machineId, reason, entry);
    return entry.done;
  }

  private async runListMachine(
    machineId: string,
    reason: LiveSessionsCallReason,
    entry: ListingInFlight
  ): Promise<void> {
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
    const current = this.connected.has(machineId) && !entry.stale;
    if (opened && current) {
      this.woken.delete(machineId);
      const listing: MachineListing = {
        opened: new Map(opened.map((session) => [session.sessionId, session])),
        startedAfter,
      };
      this.listings.set(machineId, listing);
      // The controller applied this listing to the store before answering,
      // unless a newer listing had already voided it. A row in another turn
      // state is a report or a listing that overtook it, and its counts no
      // longer stand; one that reports the listed turn state leaves them.
      for (const [sessionId, session] of listing.opened) {
        const state = this.readState(sessionId, machineId);
        if (
          state !== undefined &&
          toTurnState(state.state) !==
            decodeWorkingState(session.workingState, session.activity)
        ) {
          this.voidListedPrompts(listing, sessionId);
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
   * The prompt counts a listing carried are void once a current report
   * changes the turn state the store shows: the prompt may be answered.
   * Repeats, a change of display state within one turn state, and
   * connection loss leave the counts until the next listing or until the
   * listing leaves with its machine.
   */
  private voidListedPrompts(listing: MachineListing, sessionId: string): void {
    const session = listing.opened.get(sessionId);
    if (
      session?.pendingPermissionRequestCount === undefined &&
      session?.pendingAskUserRequestCount === undefined
    ) {
      return;
    }
    const {
      pendingPermissionRequestCount: _permissions,
      pendingAskUserRequestCount: _questions,
      ...uncounted
    } = session;
    listing.opened.set(sessionId, uncounted);
  }

  /**
   * What the store shows for the session on `machineId`, while that stands:
   * a report from before the machine dropped is no report.
   */
  private readState(
    sessionId: string,
    machineId: string
  ): ActivitySnapshot | undefined {
    const snapshot = this.deps.activity.get(sessionId, machineId);
    return snapshot?.current ? snapshot : undefined;
  }

  private findListedMachine(sessionId: string): string | undefined {
    for (const [machineId, listing] of this.listings) {
      if (listing.opened.has(sessionId)) return machineId;
    }
    return undefined;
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
      activity: adapter.getActivityStore(),
      warmer: getRemoteSessionWarmer(),
    });
  }
);

export function getLiveRemoteSessionStore(): LiveRemoteSessionStore {
  return getAdapterStore();
}
