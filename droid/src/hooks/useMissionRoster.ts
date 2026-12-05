import { useEffect, useMemo, useRef, useState } from 'react';

import { SessionStateEvent } from '@factory/daemon-sdk/session';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import { getMissionV2SessionTagMetadata } from '@factory/utils/session';

import { isCliHostedActionAvailable } from '@/commands/deploymentAvailability';
import { safeDroidText } from '@/components/droids-view/utils';
import { getRuntimeAuthConfig } from '@/environment';
import type { HeldMissionAgents, MissionRosterModel } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  sameDroid,
  sameItems,
  scopedToOwner,
} from '@/services/droids-view/droidState';
import { getLiveRemoteSessionStore } from '@/services/droids-view/LiveRemoteSessionStore';
import { getPullRequestStatusStore } from '@/services/droids-view/PullRequestStatusStore';
import type { Droid } from '@/services/droids-view/types';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import type { MachineInventoryState } from '@/services/machines/types';
import { getRoutableMachines } from '@/services/machines/utils';
import { isMissionsV2TuiEnabled } from '@/services/mission/missionV2Access';
import { MissionRosterCallReason } from '@/services/mission-v2/enums';
import {
  buildMissionAgentDroids,
  buildMissionRoster,
  getMissionRosterCounts,
  listTaskSubagents,
  readMissionLiveSession,
  readMissionParticipants,
  readRosterToolResults,
} from '@/services/mission-v2/roster';
import {
  getMissionRosterStore,
  getMissionRosterStores,
} from '@/services/mission-v2/rosterStores';
import { resolveMissionV2Identity } from '@/services/mission-v2/session';
import type { RosterToolResultCursor } from '@/services/mission-v2/types';
import {
  createChangeSignal,
  onNextRedraw,
  usePacedStore,
} from '@/utils/changeSignal';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/**
 * Waits before each inventory reload for a computer of the mission that the
 * inventory still lacks once asked for it. The read can fail, and the
 * inventory reads a computer again only after a reload, so a few follow at
 * growing gaps.
 */
const UNKNOWN_MACHINE_RELOAD_DELAYS_MS = [2_000, 10_000, 30_000];

/** Changes to a loaded session that show on its roster row. */
const LIVE_SESSION_EVENTS = [
  SessionStateEvent.LoadStateChanged,
  SessionStateEvent.WorkingStateChanged,
  SessionStateEvent.SessionMetadataUpdated,
  // Artifacts, which name the agent's pull request, arrive as settings.
  SessionStateEvent.SettingsUpdated,
  SessionStateEvent.MessageThreadUpdated,
] as const;

const NO_MACHINES: MachineInventoryState = { machines: [] };
const noopSubscribe = () => () => {};
const getNoMachines = () => NO_MACHINES;
const getNoSnapshot = () => null;
const NO_DROIDS: readonly Droid[] = [];
const NO_HELD_MISSION_AGENTS: HeldMissionAgents = {
  missionIds: [],
  agents: NO_DROIDS,
};
const getNoHeldMissionAgents = () => NO_HELD_MISSION_AGENTS;

/**
 * The roster of the Missions 2.0 mission on screen: null outside a mission,
 * and while `missions_v2_tui` is off. Holding it lists the agents whenever the
 * lead spawns, messages or interrupts one, and as the roster store's own
 * relists decide. The participants' daemons report their state without
 * this TUI loading them. `taskRoster`, the session on screen's Task
 * subagents as `useSessionRoster` follows them, nests under its row.
 */
export function useMissionRoster(
  sessionId: string | null,
  tags: readonly SessionTag[] | null | undefined,
  taskRoster: MissionRosterModel | null
): MissionRosterModel | null {
  const inventory = getMachineInventory();
  const enabled = isMissionsV2TuiEnabled();
  const identity = useMemo(
    () =>
      enabled && sessionId
        ? (resolveMissionV2Identity(tags ?? undefined, sessionId) ?? null)
        : null,
    [enabled, sessionId, tags]
  );
  const missionId = identity?.missionId ?? null;
  const store = missionId ? getMissionRosterStore(missionId) : null;
  // A bare tag gets its identity at the session's first init; holding the
  // mission again then relists with it rather than on the next poll.
  const bareTag =
    identity !== null &&
    getMissionV2SessionTagMetadata(tags ?? undefined) === undefined;
  const identityRef = useRef(identity);
  identityRef.current = identity;

  // A remote session's machine is known once it is loaded and never changes.
  const sessionMachineId =
    (sessionId && getTuiDaemonAdapter().findRemoteMachineId(sessionId)) ||
    LOCAL_MACHINE_ID;
  const sessionMachineIdRef = useRef(sessionMachineId);
  sessionMachineIdRef.current = sessionMachineId;
  useEffect(() => {
    const held = identityRef.current;
    if (!held || !store) return undefined;
    void inventory.refresh();
    return store.hold(held, sessionMachineIdRef.current);
  }, [bareTag, inventory, store]);
  // Moving between the mission's lead and agents keeps the hold.
  useEffect(() => {
    if (identity) store?.place(identity, sessionMachineId);
  }, [identity, sessionMachineId, store]);

  const [liveTick, setLiveTick] = useState(0);
  // The Task roster's previews are held while a roster panel is open, so a
  // panel opened before the first Task subagent holds them once it starts.
  const [previewHolds, setPreviewHolds] = useState(0);
  const holdsPreviews = previewHolds > 0;
  const holdTaskPreviews = taskRoster?.holdPreviews;
  useEffect(
    () => (holdsPreviews ? holdTaskPreviews?.() : undefined),
    [holdsPreviews, holdTaskPreviews]
  );
  // Where the lead's transcript was read, kept while the screen moves
  // between the mission's sessions.
  const toolResultCursorRef = useRef<{
    missionId: string;
    cursor: RosterToolResultCursor | undefined;
  } | null>(null);
  useEffect(() => {
    if (!missionId || !sessionId || !store) return undefined;
    const ssm = getTuiDaemonAdapter().getSessionStateManager();
    // The lead's results change the roster whichever session is on screen,
    // once this TUI loaded the lead.
    const readLeadToolResults = () => {
      const read = readRosterToolResults(
        ssm
          .getSessionManager(missionId)
          ?.getStore()
          .iterateMessagesNewestFirst() ?? [],
        toolResultCursorRef.current?.cursor
      );
      toolResultCursorRef.current = { missionId, cursor: read.cursor };
      return read.results;
    };
    // The hold lists the mission already; only a result that arrives after
    // it relists.
    if (toolResultCursorRef.current?.missionId !== missionId) {
      toolResultCursorRef.current = null;
      readLeadToolResults();
    }
    // An agent's Task children change its row too.
    const showsOnRoster = (id: string) => {
      const ids = store.getParticipantSessionIds();
      if (ids.includes(id)) return true;
      const parentId = ssm
        .getSessionManager(id)
        ?.getStore()
        .getCallingSessionId();
      return !!parentId && parentId !== missionId && ids.includes(parentId);
    };
    const liveSessions = getLiveRemoteSessionStore();
    // What the roster's rows read from loaded sessions and their daemons;
    // a change elsewhere, or a repeat, leaves the roster as drawn. Previews
    // show only in a roster panel, so a reply streaming in while none is
    // open leaves it as drawn too.
    const readShown = () => {
      const showsPreviews = store.showsPreviews();
      return JSON.stringify(
        store.getParticipantSessionIds().map((id) => {
          const live = readMissionLiveSession(ssm, id, id !== missionId);
          if (live && !showsPreviews) {
            return { ...live, preview: null, lastActivityAt: null };
          }
          return live ?? liveSessions.getSession(id) ?? null;
        })
      );
    };
    let shown: string | undefined;
    // A read scheduled on the redraw clock can come due after this effect
    // ended.
    let active = true;
    const update = () => {
      if (!active) return;
      const next = readShown();
      if (next !== shown) {
        shown = next;
        setLiveTick((tick) => tick + 1);
      }
      store.applyLeadToolResults(readLeadToolResults());
    };
    const schedule = () => onNextRedraw(update);
    const scheduleFor = (id: string) => {
      if (showsOnRoster(id)) schedule();
    };
    const unsubscribers = [
      ssm.subscribeToSessionEvents(LIVE_SESSION_EVENTS, (_event, payload) =>
        scheduleFor(payload.sessionId)
      ),
      ssm.subscribeToPromptEvents({
        onAskUserStoreChanged: scheduleFor,
        onPickOptionsStoreChanged: scheduleFor,
        onPermissionStoreChanged: scheduleFor,
      }),
      liveSessions.subscribe(schedule),
    ];
    return () => {
      active = false;
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }, [missionId, sessionId, store]);

  const snapshot = usePacedStore(
    store?.subscribe ?? noopSubscribe,
    store?.getSnapshot ?? getNoSnapshot
  );
  // Until the store first takes the mission, its roster reads as listing.
  const missionSnapshot = useMemo(
    () =>
      identity && store
        ? store.getSnapshotFor(identity, sessionMachineId)
        : null,
    // snapshot is what getSnapshotFor reads.
    [identity, sessionMachineId, snapshot, store]
  );
  const inventoryState = usePacedStore(
    missionId ? inventory.subscribe : noopSubscribe,
    missionId ? inventory.getState : getNoMachines
  );
  // Agents on this host's computer run in its Remote Control daemon.
  const machines = useMemo(
    () => getRoutableMachines(inventoryState),
    [inventoryState]
  );
  const machinesById = useMemo(
    () => new Map(machines.map((machine) => [machine.id, machine])),
    [machines]
  );

  const missionMachineIds = useMemo(
    () =>
      missionSnapshot
        ? [
            ...new Set([
              missionSnapshot.leadMachineId,
              ...missionSnapshot.agentMachineIds.values(),
            ]),
          ].filter((machineId) => machineId !== LOCAL_MACHINE_ID)
        : [],
    [missionSnapshot]
  );

  // A template agent's computer is created after the inventory loaded, and
  // the inventory lists no unlisted computer, such as the lead's seen from an
  // agent's session. So the inventory is asked for each computer of the
  // mission it lacks, and reloaded for it a bounded number of times, as it
  // reads a computer again only after a load. The roster dials each agent's
  // computer once the inventory knows it.
  const machineReloadsRef = useRef(new Map<string, number>());
  const pendingMachineReloadRef = useRef<{
    timer: ReturnType<typeof setTimeout>;
    attempt: number;
    machineIds: readonly string[];
  } | null>(null);
  // A reload that leaves the inventory as it was changes no machines, so its
  // answer is what schedules the next one; none is scheduled before it.
  const machineReloadInFlightRef = useRef(false);
  const [machineReloadTick, setMachineReloadTick] = useState(0);
  useEffect(() => {
    if (machineReloadInFlightRef.current) return;
    const reloads = machineReloadsRef.current;
    const pending = pendingMachineReloadRef.current;
    const known = new Set(machines.map(({ id }) => id));
    const lacking = missionMachineIds.filter(
      (machineId) => !known.has(machineId)
    );
    if (lacking.length > 0) {
      void inventory.lookUpComputers(
        lacking.map((computerId) => ({ computerId }))
      );
    }
    const unknown = lacking.filter(
      (machineId) =>
        (reloads.get(machineId) ?? 0) < UNKNOWN_MACHINE_RELOAD_DELAYS_MS.length
    );
    if (unknown.length === 0) {
      if (pending) clearTimeout(pending.timer);
      pendingMachineReloadRef.current = null;
      return;
    }
    const attempt = Math.min(
      ...unknown.map((machineId) => reloads.get(machineId) ?? 0)
    );
    // A newly listed computer reloads without waiting out another's backoff.
    if (pending && pending.attempt <= attempt) {
      pending.machineIds = unknown;
      return;
    }
    if (pending) clearTimeout(pending.timer);
    const reload = {
      attempt,
      machineIds: unknown,
      timer: setTimeout(() => {
        pendingMachineReloadRef.current = null;
        for (const machineId of reload.machineIds)
          reloads.set(machineId, (reloads.get(machineId) ?? 0) + 1);
        machineReloadInFlightRef.current = true;
        void inventory.refresh().then(() => {
          machineReloadInFlightRef.current = false;
          setMachineReloadTick((tick) => tick + 1);
        });
      }, UNKNOWN_MACHINE_RELOAD_DELAYS_MS[attempt]),
    };
    pendingMachineReloadRef.current = reload;
  }, [missionMachineIds, machines, inventory, machineReloadTick]);
  useEffect(
    () => () => {
      const pending = pendingMachineReloadRef.current;
      if (pending) clearTimeout(pending.timer);
      pendingMachineReloadRef.current = null;
    },
    []
  );

  const model = useMemo((): MissionRosterModel | null => {
    if (!identity || !sessionId || !missionSnapshot || !store) return null;
    const { live, remote } = readMissionParticipants(
      getTuiDaemonAdapter().getSessionStateManager(),
      getLiveRemoteSessionStore(),
      missionSnapshot
    );
    const leadTitle = live.get(identity.missionId)?.title;
    if (leadTitle) store.rememberLeadTitle(identity.missionId, leadTitle);
    const missionTitle =
      safeDroidText(store.getPeerName(identity.missionId) ?? '') ||
      getI18n().t('common:missionRoster.lead');
    const roster = buildMissionRoster({
      lead: {
        sessionId: identity.missionId,
        title: missionTitle,
        machineId: missionSnapshot.leadMachineId,
        cwd: missionSnapshot.leadCwd,
        pullRequestArtifacts: missionSnapshot.leadPullRequestArtifacts,
      },
      agents: missionSnapshot.agents,
      agentMachineIds: missionSnapshot.agentMachineIds,
      live,
      remote,
      previews: missionSnapshot.previews,
      activityAt: missionSnapshot.activityAt,
      machines,
      subagents: taskRoster ? listTaskSubagents(taskRoster.roster) : NO_DROIDS,
    });
    return {
      identity,
      missionTitle,
      roster,
      counts: getMissionRosterCounts(roster),
      loaded: missionSnapshot.loaded,
      error: missionSnapshot.error,
      machines,
      machinesById,
      refresh: () => {
        void store.refresh(MissionRosterCallReason.Request);
        taskRoster?.refresh();
      },
      holdMachines: () => inventory.holdConnections(),
      holdPullRequests: () => store.holdPullRequests(),
      holdPreviews: () => {
        const release = store.holdPanel();
        setPreviewHolds((holds) => holds + 1);
        // The previews the roster drew without a panel may be stale.
        setLiveTick((tick) => tick + 1);
        return () => {
          release();
          setPreviewHolds((holds) => holds - 1);
        };
      },
      pullRequestStatus: isCliHostedActionAvailable(getRuntimeAuthConfig)
        ? getPullRequestStatusStore(`mission:${identity.missionId}`)
        : null,
      listedAgents: new Map(
        missionSnapshot.agents.map((agent) => [agent.sessionId, agent])
      ),
      listedLeadCredits: missionSnapshot.leadFactoryCredits,
      listedLeadCreatedAt: missionSnapshot.leadCreatedAt,
    };
    // liveTick re-reads the sessions this TUI has loaded and what the
    // others' daemons report.
  }, [
    identity,
    sessionId,
    missionSnapshot,
    machines,
    machinesById,
    liveTick,
    store,
    inventory,
    taskRoster,
  ]);
  return model;
}

/**
 * The agents of every mission this TUI holds, as the stores read now, as
 * droids under their lead: the mission on screen, and those whose leads the
 * Droids view expands. Each is as fresh as the agents this TUI has loaded
 * and what the others' daemons report.
 */
export function readHeldMissionAgents(): HeldMissionAgents {
  const held = getMissionRosterStores().getHeld();
  if (held.length === 0) return NO_HELD_MISSION_AGENTS;
  const ssm = getTuiDaemonAdapter().getSessionStateManager();
  const liveSessions = getLiveRemoteSessionStore();
  const machines = getRoutableMachines(getMachineInventory().getState());
  const missionIds: string[] = [];
  const agents = held.flatMap((store) => {
    const snapshot = store.getSnapshot();
    const { missionId } = snapshot;
    if (!snapshot.loaded) return [];
    missionIds.push(missionId);
    return buildMissionAgentDroids({
      ...snapshot,
      lead: { sessionId: missionId, machineId: snapshot.leadMachineId },
      ...readMissionParticipants(ssm, liveSessions, snapshot),
      machines,
    }).map((droid) => ({ ...droid, parentSessionId: missionId }));
  });
  return { missionIds, agents };
}

/**
 * Follows what a held mission's agents read beyond its store, the sessions
 * this TUI loaded, the daemons' reports and the machine inventory, and
 * returns the stop.
 */
function followMissionSessions(schedule: () => void): () => void {
  const ssm = getTuiDaemonAdapter().getSessionStateManager();
  const unsubscribes = [
    ssm.subscribeToSessionEvents(LIVE_SESSION_EVENTS, schedule),
    ssm.subscribeToPromptEvents({
      onAskUserStoreChanged: schedule,
      onPickOptionsStoreChanged: schedule,
      onPermissionStoreChanged: schedule,
    }),
    getLiveRemoteSessionStore().subscribe(schedule),
    getMachineInventory().subscribe(schedule),
  ];
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

/**
 * Follows {@link readHeldMissionAgents} while React subscribes: reads it
 * again on the redraw clock as a held store changes, and as the sessions
 * this TUI loaded, the daemons' reports or the machine inventory change
 * while a mission is held, keeping the agents drawn while they read the
 * same.
 */
class HeldMissionAgentsStore {
  private readonly changes = createChangeSignal('HeldMissionAgents', () =>
    this.follow()
  );

  private held = NO_HELD_MISSION_AGENTS;

  private follow(): () => void {
    // A read scheduled on the redraw clock can come due after the last
    // subscriber left.
    let following = true;
    let stopSessions: (() => void) | undefined;
    const stores = getMissionRosterStores();
    const update = () => {
      if (!following) return;
      // Without a held mission, nothing the sessions report lists here.
      if (stores.getHeld().length > 0) {
        stopSessions ??= followMissionSessions(() => onNextRedraw(update));
      } else {
        stopSessions?.();
        stopSessions = undefined;
      }
      const next = readHeldMissionAgents();
      if (
        sameItems(this.held.agents, next.agents, sameDroid) &&
        sameItems(this.held.missionIds, next.missionIds, Object.is)
      ) {
        return;
      }
      this.held = next;
      this.changes.notify();
    };
    const unsubscribeStores = stores.subscribe(() => onNextRedraw(update));
    update();
    return () => {
      following = false;
      stopSessions?.();
      unsubscribeStores();
    };
  }

  readonly subscribe = this.changes.subscribe;

  readonly getSnapshot = (): HeldMissionAgents => this.held;

  dispose(): void {
    this.changes.clear();
  }
}

const getHeldMissionAgentsStore = scopedToOwner(
  () => getTuiDaemonAdapter(),
  () => new HeldMissionAgentsStore()
);

/** The held missions' agents as {@link readHeldMissionAgents} reads them, redrawn as they change. */
export function useHeldMissionAgents(enabled: boolean): HeldMissionAgents {
  const store = getHeldMissionAgentsStore();
  return usePacedStore(
    enabled ? store.subscribe : noopSubscribe,
    enabled ? store.getSnapshot : getNoHeldMissionAgents
  );
}
