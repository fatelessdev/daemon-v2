import { MissionV2SessionKind } from '@factory/common/session';
import { SessionStateEvent } from '@factory/daemon-sdk/session';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import { promisePool } from '@factory/utils/promise';

import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { DROIDS_VIEW_CATALOG_REFRESH_MS } from '@/services/droids-view/constants';
import {
  sameDroid,
  sameItems,
  scopedToOwner,
} from '@/services/droids-view/droidState';
import { DroidSource } from '@/services/droids-view/enums';
import { getLiveRemoteSessionStore } from '@/services/droids-view/LiveRemoteSessionStore';
import type { Droid, LiveRemoteSession } from '@/services/droids-view/types';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import { getRoutableMachines } from '@/services/machines/utils';
import { listMissionAgentTargets } from '@/services/mission-v2/agents';
import {
  MISSION_AGENT_READ_CONCURRENCY,
  MISSION_LEAD_AGENTS_RELIST_GAP_MS,
} from '@/services/mission-v2/constants';
import { MissionStorageMode } from '@/services/mission-v2/enums';
import { getMissionLocalComputerId } from '@/services/mission-v2/machines';
import { getMissionStorageMode } from '@/services/mission-v2/mode';
import {
  asPaused,
  buildMissionAgentDroids,
  getMissionMachineId,
  readMissionLiveSession,
} from '@/services/mission-v2/roster';
import { getMissionRosterStores } from '@/services/mission-v2/rosterStores';
import type {
  ListedMissionAgentsDeps,
  MissionAgentRosterEntry,
  MissionLiveSession,
} from '@/services/mission-v2/types';
import { createChangeSignal, onNextRedraw } from '@/utils/changeSignal';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';

const NO_DROIDS: readonly Droid[] = [];
const NO_LEADS: ReadonlySet<string> = new Set();

/**
 * The Droids view lists another client's droid on a remote machine only as
 * the backend lists it, which with Cloud Sync off it does for a mission lead
 * only once the lead registered.
 */
function isRegistered(lead: Droid): boolean {
  return (
    lead.machineId !== LOCAL_MACHINE_ID && lead.source === DroidSource.Elsewhere
  );
}

interface FollowedLead {
  lead: Droid;
  identity: MissionV2SessionTagMetadata;
  /** Null until listed, and where the lead's machine alone lists them. */
  agents: readonly MissionAgentRosterEntry[] | null;
  /** The lead's last activity when its agents were last listed. */
  listedAt: number | undefined;
  /** When its agents were last listed; epoch milliseconds. */
  listedWhen: number;
}

/**
 * The agents of the missions whose leads the Droids view lists, as each
 * mission's listing reports them, without holding the mission: a folded
 * lead then reads as working or waiting while its agents do, and names how
 * many there are. A mission a roster store holds, as an expanded lead's is,
 * lists its own agents, fresher, and isn't listed here meanwhile. Between
 * visits each lead's agents stay listed as their last listing read them, so
 * the next visit opens on them instead of reading every lead idle until its
 * listing answers.
 */
export class ListedMissionAgents {
  private readonly deps: ListedMissionAgentsDeps;

  private readonly changes = createChangeSignal('ListedMissionAgents');

  /** By the lead's session id. */
  private followed = new Map<string, FollowedLead>();

  private snapshot: readonly Droid[] = NO_DROIDS;

  private listedLeads: ReadonlySet<string> = NO_LEADS;

  private readonly inFlight = new Set<string>();

  /**
   * What each listed agent's daemon last reported, kept once its machine
   * drops until the next listing of its mission or until following stops.
   */
  private heard = new Map<string, LiveRemoteSession>();

  private localComputerId: Promise<string | undefined> | undefined;

  private resolvedLocalComputerId: string | undefined;

  private timer: ReturnType<typeof setInterval> | undefined;

  private unsubscribeReports: (() => void) | undefined;

  private unsubscribeLoaded: (() => void) | undefined;

  /** Counts follows, so only the latest one's release stops listing. */
  private follows = 0;

  /** Whether a follow is in effect; `followed` outlives it as a cache. */
  private active = false;

  constructor(deps: ListedMissionAgentsDeps) {
    this.deps = deps;
  }

  readonly subscribe = this.changes.subscribe;

  /** The followed missions' agents, each under its lead. */
  readonly getSnapshot = (): readonly Droid[] => this.snapshot;

  /**
   * The leads a listing of their agents answered for, or failed for, by
   * session id; read with {@link awaitsAgents}.
   */
  readonly getListedLeads = (): ReadonlySet<string> => this.listedLeads;

  /**
   * Whether this lead's group isn't known yet: the backend lists it, no
   * roster holds its mission, and no listing of its agents has answered,
   * so it would read idle and then move once they arrive. True before it
   * is first followed, so the view can hold it back from its first frame.
   */
  awaitsAgents(lead: Droid, listedLeads: ReadonlySet<string>): boolean {
    return (
      lead.mission?.kind === MissionV2SessionKind.Orchestrator &&
      isRegistered(lead) &&
      !listedLeads.has(lead.sessionId) &&
      !this.deps.isMissionHeld(lead.sessionId)
    );
  }

  /**
   * Lists the agents of these leads' missions until the returned release
   * runs or the next follow replaces them: each lead as it is first
   * followed, again when its last activity moves, as its agents report to
   * it, at most every {@link MISSION_LEAD_AGENTS_RELIST_GAP_MS}, and every
   * lead each {@link DROIDS_VIEW_CATALOG_REFRESH_MS}. Once released, the
   * agents stay listed as last listed; a lead followed again lists them
   * until its next listing answers.
   */
  follow(leads: readonly Droid[]): () => void {
    this.follows += 1;
    const follow = this.follows;
    this.active = true;
    const next = new Map<string, FollowedLead>();
    for (const lead of leads) {
      if (lead.mission?.kind !== MissionV2SessionKind.Orchestrator) continue;
      const known = this.followed.get(lead.sessionId);
      const sameMachine = known?.lead.machineId === lead.machineId;
      // A held mission's roster lists it meanwhile; once let go it is listed
      // again, however little its activity moved.
      const held = this.deps.isMissionHeld(lead.sessionId);
      next.set(lead.sessionId, {
        lead,
        identity: lead.mission,
        agents: sameMachine ? known.agents : null,
        listedAt: sameMachine && !held ? known.listedAt : undefined,
        listedWhen: sameMachine ? known.listedWhen : 0,
      });
    }
    this.followed = next;
    this.publish();
    const now = Date.now();
    this.list(
      [...next.values()].filter(
        ({ lead, listedAt, listedWhen }) =>
          listedAt === undefined ||
          (listedAt !== lead.lastActivityAt &&
            now - listedWhen >= MISSION_LEAD_AGENTS_RELIST_GAP_MS)
      )
    );
    if (!this.timer) {
      this.timer = setInterval(() => {
        this.list([...this.followed.values()]);
      }, DROIDS_VIEW_CATALOG_REFRESH_MS);
      this.timer.unref?.();
    }
    this.unsubscribeReports ??= this.deps.reports.subscribe(() =>
      this.publish()
    );
    this.unsubscribeLoaded ??= this.deps.loaded.subscribe(() => this.publish());
    return () => {
      if (follow === this.follows) this.stop();
    };
  }

  dispose(): void {
    this.followed = new Map();
    this.stop();
    this.changes.clear();
  }

  /**
   * Stops listing, and lists the agents as their last listing read them, or
   * as this TUI had them loaded. Reports are dropped: once the view closes
   * their machines no longer vouch for them, and read as paused they would
   * put every agent idle until its machine reconnects on the next visit.
   */
  private stop(): void {
    this.follows += 1;
    this.active = false;
    clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribeReports?.();
    this.unsubscribeReports = undefined;
    this.unsubscribeLoaded?.();
    this.unsubscribeLoaded = undefined;
    for (const followed of this.followed.values()) {
      followed.listedAt = undefined;
    }
    this.publish();
  }

  private list(leads: readonly FollowedLead[]): void {
    const due = leads.filter((followed) => {
      const { sessionId } = followed.lead;
      if (!this.deps.isMissionHeld(sessionId)) {
        return !this.inFlight.has(sessionId);
      }
      // Listed again as soon as a follow finds it let go.
      followed.listedAt = undefined;
      return false;
    });
    if (due.length === 0) return;
    for (const { lead } of due) this.inFlight.add(lead.sessionId);
    void promisePool(
      due.map((followed) => () => this.listOne(followed)),
      MISSION_AGENT_READ_CONCURRENCY,
      { throwErrors: false }
    );
  }

  private async listOne({ lead, identity }: FollowedLead): Promise<void> {
    const { sessionId, machineId, lastActivityAt } = lead;
    // Queued behind other listings while the view closed or dropped the lead.
    if (!this.active || !this.followed.has(sessionId)) {
      this.inFlight.delete(sessionId);
      return;
    }
    let agents: readonly MissionAgentRosterEntry[] | null | undefined;
    try {
      [agents] = await Promise.all([
        this.deps.listAgents(identity, {
          machineId,
          registered: isRegistered(lead),
        }),
        this.readLocalComputerId(),
      ]);
    } catch (error) {
      logWarn('[DroidsView] Could not list the agents of a mission lead', {
        missionId: sessionId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    } finally {
      this.inFlight.delete(sessionId);
    }
    if (!this.active) return;
    const current = this.followed.get(sessionId);
    if (current?.lead.machineId !== machineId) return;
    // A failed listing waits for the next interval or activity, keeping the
    // agents listed before.
    current.listedAt = lastActivityAt;
    current.listedWhen = Date.now();
    if (agents !== undefined) current.agents = agents;
    for (const agent of agents ?? []) {
      if (!this.deps.reports.getSession(agent.sessionId)) {
        this.heard.delete(agent.sessionId);
      }
    }
    // A failed listing still settles the lead, so the view stops holding it.
    this.publish();
  }

  private async readLocalComputerId(): Promise<void> {
    this.localComputerId ??= this.deps
      .getLocalComputerId()
      .catch((error: unknown) => {
        // Agents place on the lead's machine meanwhile.
        logWarn('[DroidsView] Could not read the local computer id', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        return undefined;
      })
      .then((localComputerId) => {
        // Read again on the next listing; this machine may register later.
        if (localComputerId === undefined) this.localComputerId = undefined;
        return localComputerId;
      });
    this.resolvedLocalComputerId = await this.localComputerId;
  }

  private publish(): void {
    let machines:
      | ReturnType<ListedMissionAgentsDeps['getMachines']>
      | undefined;
    const heard = new Map<string, LiveRemoteSession>();
    const next = [...this.followed.values()].flatMap(({ lead, agents }) => {
      if (!agents || agents.length === 0) return [];
      machines ??= this.deps.getMachines();
      const agentMachineIds = new Map(
        agents.map((agent) => [
          agent.sessionId,
          getMissionMachineId(
            agent.computerId,
            this.resolvedLocalComputerId,
            lead.machineId
          ),
        ])
      );
      const live = new Map<string, MissionLiveSession>();
      const remote = new Map<string, LiveRemoteSession>();
      for (const { sessionId } of agents) {
        const loaded = this.deps.loaded.read(sessionId);
        if (loaded) {
          live.set(sessionId, loaded);
          continue;
        }
        if (!this.active) continue;
        const reported = this.deps.reports.getSession(sessionId);
        const last = reported ?? this.heard.get(sessionId);
        if (!last) continue;
        heard.set(sessionId, last);
        remote.set(sessionId, reported ?? asPaused(last));
      }
      return buildMissionAgentDroids({
        lead: { sessionId: lead.sessionId, machineId: lead.machineId },
        agents,
        agentMachineIds,
        live,
        remote,
        previews: new Map(),
        activityAt: new Map(),
        machines,
      }).map((droid) => ({ ...droid, parentSessionId: lead.sessionId }));
    });
    this.heard = heard;
    const listedLeads = [...this.followed.values()].flatMap(
      ({ lead, agents, listedWhen }) =>
        agents !== null || listedWhen > 0 ? [lead.sessionId] : []
    );
    const listedChanged =
      listedLeads.length !== this.listedLeads.size ||
      listedLeads.some((sessionId) => !this.listedLeads.has(sessionId));
    const agentsChanged = !sameItems(this.snapshot, next, sameDroid);
    if (!listedChanged && !agentsChanged) return;
    if (listedChanged) {
      this.listedLeads =
        listedLeads.length === 0 ? NO_LEADS : new Set(listedLeads);
    }
    if (agentsChanged) this.snapshot = next.length === 0 ? NO_DROIDS : next;
    this.changes.notify();
  }
}

/** The daemon adapter's listed mission agents. */
export const getListedMissionAgents = scopedToOwner(
  () => getTuiDaemonAdapter(),
  (adapter) =>
    new ListedMissionAgents({
      listAgents: async (identity, { machineId, registered }) =>
        // Only the lead's own daemon lists a mission that stays on one
        // machine without Cloud Sync, and listing it could wake that machine.
        !registered &&
        getMissionStorageMode(identity) ===
          MissionStorageMode.SyncOffSingleMachine &&
        machineId !== LOCAL_MACHINE_ID
          ? null
          : // A failed listing throws, keeping the agents listed before.
            await listMissionAgentTargets(identity, {
              requireCompleteRoster: true,
              registered,
            }),
      loaded: {
        read: (sessionId) =>
          readMissionLiveSession(
            adapter.getSessionStateManager(),
            sessionId,
            true
          ),
        subscribe: (listener) => {
          const ssm = adapter.getSessionStateManager();
          const schedule = () => onNextRedraw(listener);
          const unsubscribes = [
            ssm.subscribeToSessionEvents(
              [
                SessionStateEvent.LoadStateChanged,
                SessionStateEvent.WorkingStateChanged,
              ],
              schedule
            ),
            ssm.subscribeToPromptEvents({
              onAskUserStoreChanged: schedule,
              onPickOptionsStoreChanged: schedule,
              onPermissionStoreChanged: schedule,
            }),
          ];
          return () => {
            for (const unsubscribe of unsubscribes) unsubscribe();
          };
        },
      },
      getLocalComputerId: getMissionLocalComputerId,
      getMachines: () => getRoutableMachines(getMachineInventory().getState()),
      isMissionHeld: (missionId) =>
        getMissionRosterStores()
          .getHeld()
          .some((store) => store.getSnapshot().missionId === missionId),
      reports: getLiveRemoteSessionStore(),
    })
);
