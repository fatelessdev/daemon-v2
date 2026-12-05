import { useMemo } from 'react';

import { DroidExecutionStatus } from '@factory/common/session';
import { SessionStateEvent } from '@factory/daemon-sdk/session';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';

import { safeDroidText } from '@/components/droids-view/utils';
import { SESSION_ROSTER_POLL_INTERVAL_MS } from '@/hooks/constants';
import type { MissionRosterModel } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { readSessionPreview } from '@/services/droids-view/droidState';
import type { DroidPreview } from '@/services/droids-view/types';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import type { MachineEntry } from '@/services/machines/types';
import {
  getRoutableMachines,
  isSameMachineList,
} from '@/services/machines/utils';
import {
  buildMissionRoster,
  getMissionRosterCounts,
  readMissionLiveSession,
  sameMissionRoster,
} from '@/services/mission-v2/roster';
import type {
  MissionAgentRosterEntry,
  MissionLiveSession,
} from '@/services/mission-v2/types';
import {
  createChangeSignal,
  onNextRedraw,
  usePacedStore,
} from '@/utils/changeSignal';
import {
  getTaskRosterLeadId,
  isLoadedTaskStateCurrent,
  listSessionTaskAgents,
} from '@/utils/sessionBackedTaskState';

import type { MultiSessionStateManager } from '@factory/daemon-sdk/session';

/** Subagent transcripts read at once for previews. */
const PREVIEW_READS_AT_ONCE = 4;

/** Changes to a loaded session that show on its roster row. */
const LIVE_SESSION_EVENTS = [
  SessionStateEvent.SessionRegistered,
  SessionStateEvent.LoadStateChanged,
  SessionStateEvent.WorkingStateChanged,
  SessionStateEvent.SessionMetadataUpdated,
  SessionStateEvent.MessageThreadUpdated,
  SessionStateEvent.SubagentInvocationSummaryUpdated,
] as const;

/** Events from any session: a new child, or a parent's ledger summary. */
const ROSTER_GROWTH_EVENTS: ReadonlySet<SessionStateEvent> = new Set([
  SessionStateEvent.SessionRegistered,
  SessionStateEvent.SubagentInvocationSummaryUpdated,
]);

const NO_MACHINES: readonly MachineEntry[] = [];
const NO_MACHINES_BY_ID: ReadonlyMap<string, MachineEntry> = new Map();
const noRelease = () => {};
const holdNothing = () => noRelease;
const NO_LISTED_AGENTS: MissionRosterModel['listedAgents'] = new Map();

type SessionRosterControls = Pick<
  MissionRosterModel,
  'refresh' | 'holdPreviews'
>;

/** What the roster reads from session state and the Task ledger. */
interface SessionRosterRead {
  agents: readonly MissionAgentRosterEntry[];
  /** Subagents whose loaded state is current, so their rows read it live. */
  liveIds: ReadonlySet<string>;
  /** Whether a row runs on another machine, whose name the roster shows. */
  remote: boolean;
  model: MissionRosterModel | null;
}

const NO_ROSTER: SessionRosterRead = {
  agents: [],
  liveIds: new Set(),
  remote: false,
  model: null,
};

/**
 * A subscribed roster's ledger poll, set only while a row works, and its
 * machine inventory subscription, held only while a row is remote: holding
 * the inventory keeps every computer's connection dialed.
 */
interface Following {
  poll: ReturnType<typeof setInterval> | undefined;
  stopMachines: (() => void) | undefined;
}

function sameRosterModel(
  left: MissionRosterModel | null,
  right: MissionRosterModel | null
): boolean {
  if (!left || !right) return left === right;
  return (
    left.missionTitle === right.missionTitle &&
    sameMissionRoster(left.roster, right.roster) &&
    isSameMachineList(left.machines, right.machines)
  );
}

/** The sessions on a roster, whose changes redraw it. */
function rosterSessionIds(
  model: MissionRosterModel | null
): ReadonlySet<string> {
  if (!model) return new Set();
  return new Set([
    model.roster.lead.droid.sessionId,
    ...model.roster.sections.flatMap(({ nodes }) =>
      nodes.map(({ droid }) => droid.sessionId)
    ),
  ]);
}

function lastUpdateOf({
  updatedAt,
  createdAt,
}: MissionAgentRosterEntry): number {
  return updatedAt ?? createdAt ?? 0;
}

function buildSessionRosterModel(
  lead: { id: string; remoteMachineId: string | undefined },
  agents: readonly MissionAgentRosterEntry[],
  live: ReadonlyMap<string, MissionLiveSession>,
  previews: ReadonlyMap<string, DroidPreview>,
  controls: SessionRosterControls,
  remote: boolean
): MissionRosterModel {
  const leadId = lead.id;
  const machines = remote
    ? getRoutableMachines(getMachineInventory().getState())
    : NO_MACHINES;
  const title =
    safeDroidText(live.get(leadId)?.title ?? '') ||
    getI18n().t('common:sessionRoster.lead');
  const roster = buildMissionRoster({
    lead: {
      sessionId: leadId,
      title,
      machineId: lead.remoteMachineId ?? LOCAL_MACHINE_ID,
      cwd: null,
      // The lead is the session on screen, so its live pull request shows.
      pullRequestArtifacts: [],
    },
    agents,
    agentMachineIds: new Map(
      agents.flatMap(({ sessionId: id, computerId }) =>
        computerId ? [[id, computerId] as const] : []
      )
    ),
    live,
    remote: new Map(),
    previews,
    activityAt: new Map(),
    machines,
    subagents: [],
  });
  return {
    identity: null,
    missionTitle: title,
    roster,
    counts: getMissionRosterCounts(roster, { countsLead: false }),
    loaded: true,
    error: null,
    machines,
    machinesById: remote
      ? new Map(machines.map((machine) => [machine.id, machine]))
      : NO_MACHINES_BY_ID,
    ...controls,
    holdMachines: holdNothing,
    holdPullRequests: holdNothing,
    pullRequestStatus: null,
    listedAgents: NO_LISTED_AGENTS,
    listedLeadCredits: undefined,
    listedLeadCreatedAt: undefined,
  };
}

/**
 * The subagents' last replies, each read once per ledger update: a finished
 * local one's from this machine's daemon, at most
 * {@link PREVIEW_READS_AT_ONCE} in flight and one at a time per subagent.
 */
interface SubagentPreviews {
  /** Last replies read, by subagent. */
  readonly shown: ReadonlyMap<string, DroidPreview>;
  /**
   * Reads the finished local subagents' replies that are due, the latest
   * updated first; `onLanded` runs as each lands. A loaded subagent's row
   * reads its live state, and one on another machine has no reply here, so
   * neither is read here.
   */
  readonly readLocal: (read: SessionRosterRead, onLanded: () => void) => void;
}

function createSubagentPreviews(): SubagentPreviews {
  const replies = new Map<string, DroidPreview>();
  /** The ledger update each reply was read at. */
  const readAt = new Map<string, MissionAgentRosterEntry['updatedAt']>();
  /** Finished local subagents whose read is in flight. */
  const reading = new Set<string>();
  const isReadAt = ({ sessionId, updatedAt }: MissionAgentRosterEntry) =>
    readAt.has(sessionId) && readAt.get(sessionId) === updatedAt;
  const land = (
    { sessionId, updatedAt }: MissionAgentRosterEntry,
    preview: DroidPreview
  ) => {
    readAt.set(sessionId, updatedAt);
    replies.set(sessionId, preview);
  };
  return {
    shown: replies,
    readLocal: ({ agents, liveIds }, onLanded) => {
      if (reading.size >= PREVIEW_READS_AT_ONCE) return;
      const due = agents
        .filter(
          (agent) =>
            agent.status !== DroidExecutionStatus.Running &&
            !agent.computerId &&
            !liveIds.has(agent.sessionId) &&
            !reading.has(agent.sessionId) &&
            !isReadAt(agent)
        )
        .sort((left, right) => lastUpdateOf(right) - lastUpdateOf(left))
        .slice(0, PREVIEW_READS_AT_ONCE - reading.size);
      for (const agent of due) {
        reading.add(agent.sessionId);
        void readSessionPreview({
          sessionId: agent.sessionId,
          readDaemonMessages: async (query) =>
            (await getTuiDaemonAdapter().getSessionMessages(query)).messages,
          readBackendMessages: null,
          onError: (error) => {
            logWarn('[SessionRoster] Could not read a subagent preview', {
              errorName: error instanceof Error ? error.name : 'UnknownError',
            });
          },
        }).then(({ preview }) => {
          reading.delete(agent.sessionId);
          land(agent, preview);
          onLanded();
        });
      }
    },
  };
}

/**
 * The roster of `sessionId`'s Task subagents, or of its parent's while a
 * subagent is on screen. A local subagent's reply shows once it has landed.
 */
function readSessionRoster(
  ssm: MultiSessionStateManager,
  sessionId: string | null,
  previews: SubagentPreviews,
  controls: SessionRosterControls
): SessionRosterRead {
  const leadId = sessionId && getTaskRosterLeadId(ssm, sessionId);
  if (!leadId) return NO_ROSTER;
  const agents = listSessionTaskAgents(ssm, leadId);
  if (agents.length === 0) return NO_ROSTER;
  const live = new Map<string, MissionLiveSession>();
  const lead = readMissionLiveSession(ssm, leadId, false);
  if (lead) live.set(leadId, lead);
  for (const agent of agents) {
    const session = isLoadedTaskStateCurrent(ssm, agent.sessionId)
      ? readMissionLiveSession(ssm, agent.sessionId, true)
      : null;
    if (session) live.set(agent.sessionId, session);
  }
  const remoteMachineId = getTuiDaemonAdapter().findRemoteMachineId(leadId);
  const remote =
    remoteMachineId !== undefined ||
    agents.some(({ computerId }) => computerId);
  return {
    agents,
    liveIds: new Set(live.keys()),
    remote,
    model: buildSessionRosterModel(
      { id: leadId, remoteMachineId },
      agents,
      live,
      previews.shown,
      controls,
      remote
    ),
  };
}

/**
 * Follows the roster while React subscribes: reads it again on the redraw
 * clock as its sessions change, and from the ledger on a poll while any row
 * works, since children this TUI hasn't loaded, such as after the parent
 * resumed, finish without a session event. While a roster panel holds
 * previews, it reads finished local subagents' replies a few at a time.
 */
class SessionRosterStore {
  private readonly ssm = getTuiDaemonAdapter().getSessionStateManager();

  private readonly changes = createChangeSignal('SessionRosterStore', () =>
    this.follow()
  );

  private roster = NO_ROSTER;

  /** The sessions on the roster drawn. */
  private watched = rosterSessionIds(null);

  /** Set while React subscribes to a session's roster. */
  private following: Following | null = null;

  private readonly previews = createSubagentPreviews();

  /** Open roster panels, which show the subagents' previews. */
  private previewHolds = 0;

  /** Reads no daemon: previews are read while a roster panel holds them. */
  constructor(private readonly sessionId: string | null) {
    this.read();
  }

  private read(): boolean {
    const read = readSessionRoster(this.ssm, this.sessionId, this.previews, {
      refresh: this.refresh,
      holdPreviews: this.holdPreviews,
    });
    const changed = !sameRosterModel(this.roster.model, read.model);
    if (changed) {
      this.roster = read;
      this.watched = rosterSessionIds(read.model);
    } else {
      // An unchanged roster keeps its snapshot, so React doesn't redraw.
      this.roster = { ...read, model: this.roster.model };
    }
    return changed;
  }

  private readonly refresh = (): void => {
    if (this.read()) this.changes.notify();
    this.readIdlePreviews();
  };

  /** Reads the roster just before the next redraw; changes meanwhile join that read. */
  private readonly schedule = (): void => {
    onNextRedraw(this.update);
  };

  private readonly update = (): void => {
    const { following } = this;
    // A read can come due after React unsubscribed.
    if (!following) return;
    this.refresh();
    const working = (this.roster.model?.counts.working ?? 0) > 0;
    if (working && !following.poll) {
      following.poll = setInterval(
        this.schedule,
        SESSION_ROSTER_POLL_INTERVAL_MS
      );
    } else if (!working && following.poll) {
      clearInterval(following.poll);
      following.poll = undefined;
    }
    const { remote } = this.roster;
    if (remote && !following.stopMachines) {
      following.stopMachines = getMachineInventory().subscribe(this.schedule);
    } else if (!remote && following.stopMachines) {
      following.stopMachines();
      following.stopMachines = undefined;
    }
    this.lookUpMachines();
  };

  /**
   * The inventory lists no unlisted computer, such as a subagent's template
   * computer, so it is asked for each one a row names. It reads one at most
   * once between two loads, however often the roster asks.
   */
  private lookUpMachines(): void {
    const computers = this.roster.agents.flatMap(({ computerId }) =>
      computerId ? [{ computerId }] : []
    );
    if (computers.length > 0) {
      void getMachineInventory().lookUpComputers(computers);
    }
  }

  /** Reads idle subagents' previews until the returned release runs. */
  private readonly holdPreviews = (): (() => void) => {
    this.previewHolds += 1;
    this.readIdlePreviews();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.previewHolds -= 1;
    };
  };

  private readonly onPreviewLanded = (): void => {
    this.schedule();
    this.readIdlePreviews();
  };

  /** Reads previews only for a roster React follows and a panel shows. */
  private readIdlePreviews(): void {
    if (!this.following || this.previewHolds === 0) return;
    this.previews.readLocal(this.roster, this.onPreviewLanded);
  }

  /** A subagent's own Task children roll up into its row. */
  private showsOnRoster(id: string): boolean {
    const { watched } = this;
    return (
      id === this.sessionId ||
      watched.has(id) ||
      watched.has(
        this.ssm.getSessionManager(id)?.getStore().getCallingSessionId() ?? ''
      )
    );
  }

  /**
   * Follows the roster's sessions and returns the stop; a roster without a
   * session has nothing to follow.
   */
  private follow(): () => void {
    if (!this.sessionId) return noRelease;
    const scheduleFor = (id: string) => {
      if (this.showsOnRoster(id)) this.schedule();
    };
    const unsubscribes = [
      this.ssm.subscribeToSessionEvents(
        LIVE_SESSION_EVENTS,
        (event, payload) => {
          if (ROSTER_GROWTH_EVENTS.has(event)) this.schedule();
          else scheduleFor(payload.sessionId);
        }
      ),
      this.ssm.subscribeToPromptEvents({
        onAskUserStoreChanged: scheduleFor,
        onPickOptionsStoreChanged: scheduleFor,
        onPermissionStoreChanged: scheduleFor,
      }),
    ];
    const following: Following = { poll: undefined, stopMachines: undefined };
    this.following = following;
    this.update();
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
      clearInterval(following.poll);
      following.stopMachines?.();
      this.following = null;
    };
  }

  readonly subscribe = this.changes.subscribe;

  readonly getSnapshot = (): MissionRosterModel | null => this.roster.model;
}

/**
 * The Task subagents of the session on screen as a roster, the same one a
 * Missions 2.0 mission shows: the session pinned as its lead, or its parent
 * while a subagent is on screen. Null until the session starts a subagent.
 */
export function useSessionRoster(
  sessionId: string | null
): MissionRosterModel | null {
  const store = useMemo(() => new SessionRosterStore(sessionId), [sessionId]);
  return usePacedStore(store.subscribe, store.getSnapshot);
}
