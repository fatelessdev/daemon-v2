import { isDeepStrictEqual } from 'node:util';

import { BackendRoute } from '@factory/common/api/backend';
import { MissionV2SessionKind } from '@factory/common/session';
import { ActivitySource } from '@factory/daemon-sdk/activity';
import {
  LOCAL_MACHINE_ID,
  SessionLoadState,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidWorkingState,
  toTurnState,
  type DroidDisplayState,
} from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { promisePool } from '@factory/utils/promise';
import {
  getMissionV2SessionTagPointer,
  isSessionPlaceholderTitle,
} from '@factory/utils/session';

import { getMissionApiErrorMessage } from '@/api/missions';
import {
  PULL_REQUEST_STATUS_FRESH_MS,
  PULL_REQUEST_STATUS_POLL_INTERVAL_MS,
} from '@/services/droids-view/constants';
import {
  getRemoteCallMachineKind,
  getRemoteDaemonMachineId,
  isDroidActive,
  isEmptyPreview,
  logRemoteCall,
  ranSince,
  readSessionPreview,
} from '@/services/droids-view/droidState';
import {
  RemoteCallSource,
  RemoteCallTarget,
} from '@/services/droids-view/enums';
import type {
  DroidPreview,
  LiveRemoteSession,
  LiveRemoteSessionWatch,
  SessionPreviewReader,
  SessionRun,
} from '@/services/droids-view/types';
import { MachineKind } from '@/services/machines/enums';
import {
  MISSION_AGENT_READ_CONCURRENCY,
  MISSION_LEAD_PULL_REQUEST_READ_MS,
} from '@/services/mission-v2/constants';
import {
  MissionRosterCallReason,
  MissionStorageMode,
} from '@/services/mission-v2/enums';
import { MissionRosterListingError } from '@/services/mission-v2/errors';
import { PreviewReadPacer } from '@/services/mission-v2/PreviewReadPacer';
import {
  asPaused,
  getMissionMachineId,
  isListedMissionAgentActive,
  isListedMissionAgentInTurn,
  pickMissionSessionTitle,
  remotePrompt,
} from '@/services/mission-v2/roster';
import type {
  ListedMissionRoster,
  MissionAgentRosterEntry,
  MissionLeadListing,
  MissionLiveSessions,
  MissionPreviewCacheEntry,
  MissionRosterFound,
  MissionRosterListing,
  MissionRosterSnapshot,
  MissionRosterStoreDeps,
  RosterToolResult,
} from '@/services/mission-v2/types';
import { createChangeSignal } from '@/utils/changeSignal';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type { ActivitySnapshot } from '@factory/daemon-sdk/activity';

/** What a roster listing found, with the session machine it listed for. */
type FoundListing = MissionRosterFound & { sessionMachineId: string };

/** How long after a preview read the mission's previews are stored. */
const PREVIEW_SAVE_DELAY_MS = 1_000;

/**
 * When, after the lead starts an agent, the roster relists until it lists
 * the agent and its machine; the backend registers a new agent's session,
 * and a template agent's computer, a few seconds after the start returns.
 */
const WAKE_RELIST_DELAYS_MS = [1_000, 3_000, 10_000];

/** What a preview read at the activity stores; nothing for an empty one. */
const storable = (
  updatedAt: number | null,
  preview: DroidPreview,
  activityAt: number | null
): MissionPreviewCacheEntry | null => {
  if (updatedAt === null || isEmptyPreview(preview)) return null;
  return activityAt === null
    ? { updatedAt, preview }
    : { updatedAt, preview, activityAt };
};

/** A session runs a turn and waits on nothing. */
const isWorkingState = (state: DroidDisplayState): boolean =>
  toTurnState(state) !== DroidWorkingState.Idle &&
  state !== DroidWorkingState.WaitingForToolConfirmation;

/**
 * What a listing says of an agent's run. The backend's rows count no
 * messages, so the agent's last update stands for its progress.
 */
const listedRun = (agent: MissionAgentRosterEntry): SessionRun => ({
  working: isListedMissionAgentActive(agent),
  progress: agent.updatedAt ?? 0,
});

const UNLISTED: Omit<MissionRosterSnapshot, 'missionId'> = {
  leadMachineId: LOCAL_MACHINE_ID,
  leadCwd: null,
  leadPullRequestArtifacts: [],
  leadFactoryCredits: undefined,
  leadCreatedAt: undefined,
  agents: [],
  agentMachineIds: new Map(),
  localComputerId: undefined,
  previews: new Map(),
  activityAt: new Map(),
  lastHeard: new Map(),
  loaded: false,
  error: null,
};

/**
 * One mission's agents. Lists them while the mission is held, on each poll
 * and on demand, and keeps the last good list when a listing fails.
 */
export class MissionRosterStore {
  private readonly missionId: string;

  private snapshot: MissionRosterSnapshot;

  private identity: MissionV2SessionTagMetadata | null = null;

  /** The machine of the session on screen, which the lead may share. */
  private sessionMachineId: string = LOCAL_MACHINE_ID;

  /**
   * The lead was read with a real title; its folder never changes, so later
   * listings skip the lead until the user asks, as another client may have
   * renamed it. Its listed pull request can trail until then.
   */
  private leadRead = false;

  /**
   * The backend read of the lead in flight, apart from the listing; letting
   * go of the mission drops it, so a read answering later changes nothing.
   */
  private leadReadInFlight: object | null = null;

  /** The user relisted during that read, which may predate a rename. */
  private leadRereadQueued = false;

  /** When the last backend read of the lead started; epoch milliseconds. */
  private leadReadAt = 0;

  /** When the last listing started; epoch milliseconds. */
  private listedAt = 0;

  /** Open PRs tabs, which keep the participants' pull requests current. */
  private readonly pullRequestHolds = new Set<object>();

  /** `localComputerId` once read, so a new hold places the lead at once. */
  private resolvedLocalComputerId: string | undefined;

  /** The last read of `localComputerId` failed, rather than finding none. */
  private localComputerIdFailed = false;

  /**
   * The mission's sessions this TUI's daemon had open at the last listing.
   * They run here, whatever computer they name: this host's computer is also
   * served by its Remote Control daemon, which must not load them again.
   */
  private openedLocally: ReadonlySet<string> = new Set();

  /**
   * What the last roster listing found, for the session machine it listed
   * for. Kept across holds and moves: a lead doesn't move, so a session on
   * that machine finds the same again.
   */
  private found: FoundListing | null = null;

  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  /** When the scheduled relist runs; epoch milliseconds. */
  private pollDueAt = Number.POSITIVE_INFINITY;

  /** Why the relist queued behind the listing in flight runs, if one is. */
  private queuedReason: MissionRosterCallReason | undefined;

  /** Follows the held mission's participants through their daemons. */
  private live: {
    sessions: MissionLiveSessions;
    watch: LiveRemoteSessionWatch;
    unsubscribe: () => void;
  } | null = null;

  /** The machine of each participant last watched, by session id. */
  private participantMachines = new Map<string, string>();

  /** Participants whose daemons last reported a turn, joined for comparison. */
  private busyParticipants = '';

  /** What each agent's daemon reports, while its machine is connected. */
  private readonly heard = new Map<string, LiveRemoteSession>();

  /**
   * The listed progress of each agent `lastHeard` keeps, as of when its
   * machine dropped; kept while the roster closes, as `lastHeard` is.
   */
  private readonly lastHeardProgress = new Map<string, number>();

  /** The remote machines whose connections the roster holds, joined. */
  private heldConnections = '';

  /** Each agent's run as the held mission's latest backend listing said. */
  private listedRuns: ReadonlyMap<string, SessionRun> | null = null;

  /** Machines of agents that ran since the listing before the latest one. */
  private ranMachines: ReadonlySet<string> = new Set();

  /** Agents the lead started that no listing has placed yet. */
  private readonly unplacedStarts = new Set<string>();

  private readonly wakeRelists = new Set<ReturnType<typeof setTimeout>>();

  /**
   * Sessions of the held mission a daemon listed before the roster did; each
   * relists once.
   */
  private readonly discovered = new Set<string>();

  /** Open roster panels, which show the agents' previews. */
  private panelHolds = 0;

  /** Reads the previews of agents this TUI hasn't loaded, as they change. */
  private readonly previewReads = new PreviewReadPacer((sessionId, reason) =>
    this.readPreview(sessionId, reason)
  );

  /** Agents whose reply a listing is reading as idle. */
  private readonly idleReads = new Set<string>();

  /**
   * The idle or waiting state each agent's reply was last read for, until
   * it works again.
   */
  private readonly quietReads = new Map<string, DroidWorkingState>();

  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  /** Each hold, so the last release lets go. */
  private readonly holds = new Set<object>();

  /**
   * Counts the placements that change what a listing returns; a listing
   * answering after another one is dropped, and that one relists.
   */
  private placements = 0;

  private inFlight: Promise<void> | null = null;

  private localComputerId: Promise<string | undefined> | null = null;

  private readonly changes = createChangeSignal('MissionRosterStore');

  /** Titles of leads this TUI has shown, by session id. */
  private readonly leadTitles = new Map<string, string>();

  /**
   * Agents' latest replies, with the activity each was read at; a failed or
   * empty read is kept too, so it isn't retried every poll.
   * `readOnConnect`: read without the agent's daemon and found nothing, so
   * it is read again once the machine connects, unless it is a computer,
   * which a listing never calls. `adopt`: read as the agent
   * went idle or started waiting, so the next listing's activity is the one
   * it was read at. `stored`: what this machine stores for the agent, the
   * latest reply read while it was idle or waiting, at the activity a listing
   * named; a working agent's steps are never stored. `activityAt`: when the
   * newest step a read found was saved, which a listing may lag behind.
   * `readSeq`: the read that set it, counted across listings' and
   * notifications' reads, so an older read answering later never replaces it.
   */
  private readonly previews = new Map<
    string,
    {
      updatedAt: number | null;
      machineId: string;
      preview: DroidPreview;
      readOnConnect: boolean;
      adopt: boolean;
      stored: MissionPreviewCacheEntry | null;
      activityAt: number | null;
      readSeq: number;
    }
  >();

  private previewReadSeq = 0;

  private readonly deps: MissionRosterStoreDeps;

  /** Tells the store's owner that it is held or let go. */
  private readonly notifyHolds: () => void;

  constructor(
    missionId: string,
    deps: MissionRosterStoreDeps,
    notifyHolds: () => void = () => {}
  ) {
    this.missionId = missionId;
    this.snapshot = { ...UNLISTED, missionId };
    this.deps = deps;
    this.notifyHolds = notifyHolds;
    this.seedPreviews();
  }

  readonly subscribe = this.changes.subscribe;

  readonly getSnapshot = (): MissionRosterSnapshot => this.snapshot;

  /**
   * The snapshot, its lead placed for `identity` on `sessionMachineId` until
   * a hold takes the mission, as for the first frame the screen shows it.
   */
  getSnapshotFor(
    identity: MissionV2SessionTagMetadata,
    sessionMachineId: string
  ): MissionRosterSnapshot {
    if (this.identity) return this.snapshot;
    const leadMachineId = this.leadMachineFor(identity, sessionMachineId);
    return leadMachineId === this.snapshot.leadMachineId
      ? this.snapshot
      : this.withLeadMachine(leadMachineId);
  }

  /** Whether anything holds the mission's listing. */
  isHeld(): boolean {
    return this.holds.size > 0;
  }

  /**
   * Lists the mission's agents until the returned release runs; the store
   * lets go once every hold is released. `sessionMachineId` is the machine
   * of the session the holder shows. A later hold keeps the listing it
   * finds, and only {@link place} moves it.
   */
  hold(
    identity: MissionV2SessionTagMetadata,
    sessionMachineId: string = LOCAL_MACHINE_ID
  ): () => void {
    const hold = {};
    if (this.identity) {
      if (!this.snapshot.loaded && !this.inFlight) {
        void this.refresh(MissionRosterCallReason.Open);
      }
    } else {
      this.take(identity, sessionMachineId);
      void this.refresh(MissionRosterCallReason.Open);
    }
    this.holds.add(hold);
    this.schedulePoll();
    this.notifyHolds();
    return () => this.release(hold);
  }

  private release(hold: object): void {
    if (!this.holds.delete(hold)) return;
    if (this.holds.size === 0) this.letGo();
    this.notifyHolds();
  }

  /**
   * Moves the held mission to another of its sessions, as switching between
   * its lead and agents does: places the lead again, and relists when the
   * session's machine changes unless the backend lists the agents. Where it
   * doesn't, the session's sources depend on where its lead is found, which
   * only a listing for its machine tells.
   */
  place(identity: MissionV2SessionTagMetadata, sessionMachineId: string): void {
    if (!this.identity) return;
    const relist =
      sessionMachineId !== this.sessionMachineId && !this.deps.canReadBackend();
    this.identity = identity;
    this.sessionMachineId = sessionMachineId;
    if (relist) this.placements += 1;
    const leadMachineId = this.leadMachineFor(identity, sessionMachineId);
    if (leadMachineId !== this.snapshot.leadMachineId) {
      const placed = this.withLeadMachine(leadMachineId);
      if (placed.loaded && !relist) {
        this.registerSessions(placed);
      }
      this.publish(placed);
      if (placed.loaded && !relist) this.watchParticipants();
    }
    if (relist) void this.refresh(MissionRosterCallReason.Move);
  }

  private take(
    identity: MissionV2SessionTagMetadata,
    sessionMachineId: string
  ): void {
    this.discovered.clear();
    this.previewReads.clear();
    this.quietReads.clear();
    this.heard.clear();
    this.listedRuns = null;
    this.clearWakes();
    this.identity = identity;
    this.sessionMachineId = sessionMachineId;
    this.placements += 1;
    this.startLive();
    const leadMachineId = this.leadMachineFor(identity, sessionMachineId);
    const placed =
      this.snapshot.leadMachineId === leadMachineId
        ? this.snapshot
        : this.withLeadMachine(leadMachineId);
    // Letting go forgot the agents; route them again before any opens,
    // since the next listing may be slow or fail.
    if (placed.loaded) this.registerSessions(placed);
    if (placed !== this.snapshot) this.publish(placed);
  }

  /** Lets go of the mission for good, as when the daemon adapter is replaced. */
  dispose(): void {
    this.holds.clear();
    this.letGo();
    this.changes.clear();
  }

  private letGo(): void {
    this.flushSave();
    this.forgetAgents();
    this.identity = null;
    this.placements += 1;
    this.leadReadInFlight = null;
    this.leadRereadQueued = false;
    this.clearPoll();
    this.clearWakes();
    this.stopLive();
  }

  /** A roster panel is open, showing the agents' previews. */
  showsPreviews(): boolean {
    return this.panelHolds > 0;
  }

  /**
   * Reads the previews of the held mission's working agents until the
   * returned release runs: at once, after each step they save, and now and
   * then in case a step went unheard.
   */
  holdPanel(): () => void {
    this.panelHolds += 1;
    this.syncPreviewFollows();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.panelHolds -= 1;
      if (this.panelHolds === 0) this.previewReads.unfollowAll();
    };
  }

  /**
   * Keeps the participants' pull requests current until the returned
   * release runs: relists unless a listing just started, then at least
   * every minute, except where the session's machine pushes every change.
   * A lead the listing leaves out is read for them only now and then, and
   * not while this TUI has it loaded.
   */
  holdPullRequests(): () => void {
    const hold = {};
    this.pullRequestHolds.add(hold);
    if (Date.now() - this.listedAt >= PULL_REQUEST_STATUS_FRESH_MS) {
      void this.refresh(MissionRosterCallReason.PullRequests);
    } else {
      this.schedulePoll({ sooner: true });
    }
    return () => {
      if (this.pullRequestHolds.delete(hold)) this.schedulePoll();
    };
  }

  /** Relists now; a call during a listing relists once it answers. */
  refresh(
    reason: MissionRosterCallReason = MissionRosterCallReason.Request
  ): Promise<void> {
    if (this.inFlight) {
      this.queuedReason = reason;
      return this.inFlight;
    }
    const identity = this.identity;
    if (!identity) return Promise.resolve();
    this.inFlight = this.list(identity, reason).finally(() => {
      this.inFlight = null;
      const queued = this.queuedReason;
      if (queued !== undefined) {
        this.queuedReason = undefined;
        void this.refresh(queued);
      } else {
        this.schedulePoll();
      }
    });
    return this.inFlight;
  }

  /**
   * The lead's tools changed its agents: wakes each agent a call reached and
   * relists.
   */
  applyLeadToolResults(results: readonly RosterToolResult[]): void {
    if (!this.identity || results.length === 0) return;
    for (const { sessionId, started } of results) {
      if (sessionId) this.wakeAgent(sessionId, started);
    }
    void this.refresh(MissionRosterCallReason.ToolResult);
  }

  /**
   * A call reached the agent, which wakes its computer if it paused: dials
   * the computer, and lists it once it connects. For a started agent no
   * listing has placed with its title yet, a few relists follow soon, at
   * growing gaps, until one does; as a new agent, it ran since the listing
   * before, which wakes its computer. A listing that answers between the
   * agent's start and the lead's result, as when the roster pane opens, can
   * place the agent untitled first.
   */
  private wakeAgent(sessionId: string, started: boolean): void {
    const machineId = this.snapshot.agentMachineIds.get(sessionId);
    if (machineId !== undefined) this.wakeMachines([machineId]);
    const listed = this.snapshot.agents.find(
      (agent) => agent.sessionId === sessionId
    );
    if (!started || listed?.title) return;
    this.unplacedStarts.add(sessionId);
    this.clearWakeRelists();
    for (const delay of WAKE_RELIST_DELAYS_MS) {
      const timer = setTimeout(() => {
        this.wakeRelists.delete(timer);
        if (this.unplacedStarts.size > 0) {
          void this.refresh(MissionRosterCallReason.Wake);
        }
        // An agent the last relist didn't place isn't waited on further.
        if (this.wakeRelists.size === 0) this.unplacedStarts.clear();
      }, delay);
      timer.unref?.();
      this.wakeRelists.add(timer);
    }
  }

  /** A new session's placeholder title never replaces a real one. */
  rememberLeadTitle(sessionId: string, title: string): void {
    const remembered = pickMissionSessionTitle(
      title,
      this.leadTitles.get(sessionId)
    );
    if (remembered) this.leadTitles.set(sessionId, remembered);
  }

  /** The lead's session id, then each listed agent's. */
  getParticipantSessionIds(): string[] {
    return [
      this.missionId,
      ...this.snapshot.agents.map((agent) => agent.sessionId),
    ];
  }

  /** A participant's title for transcript rows, or null when unknown. */
  getPeerName(sessionId: string): string | null {
    return (
      this.snapshot.agents.find((agent) => agent.sessionId === sessionId)
        ?.title ??
      this.leadTitles.get(sessionId) ??
      null
    );
  }

  private async list(
    identity: MissionV2SessionTagMetadata,
    reason: MissionRosterCallReason
  ): Promise<void> {
    const { missionId } = identity;
    const placement = this.placements;
    const { sessionMachineId } = this;
    this.listedAt = Date.now();
    if (
      !this.leadRead ||
      reason === MissionRosterCallReason.Request ||
      this.leadPullRequestsDue()
    ) {
      this.readLeadApart(identity, reason);
    }
    const localComputerIdRead = this.getLocalComputerId();
    const openedLocallyRead = this.readOpenedLocally(identity, reason);
    // Only the first listing shows this machine's agents before the rest;
    // a later one has them already.
    const showLocal = this.snapshot.loaded
      ? undefined
      : (listing: MissionRosterListing) => {
          void Promise.all([localComputerIdRead, openedLocallyRead]).then(
            ([localComputerId, openedLocally]) => {
              if (this.snapshot.loaded) return;
              this.applyListing(
                placement,
                listing,
                localComputerId,
                openedLocally,
                null
              );
            },
            // The roster listing awaits the same reads and reports them.
            () => {}
          );
        };
    let answer: [ListedMissionRoster, string | undefined, ReadonlySet<string>];
    try {
      answer = await Promise.all([
        this.deps.listRoster(identity, sessionMachineId, showLocal),
        localComputerIdRead,
        openedLocallyRead,
      ]);
    } catch (thrown) {
      if (this.placements !== placement) return;
      // A listing that failed after it chose its sources still says which,
      // so a roster the backend serves is retried on the timer.
      const reported =
        thrown instanceof MissionRosterListingError ? thrown : null;
      if (reported) this.found = { ...reported.found, sessionMachineId };
      const error = reported ? reported.cause : thrown;
      logWarn('[MissionRoster] Could not list the mission agents', {
        missionId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      const message = getMissionApiErrorMessage(error);
      // Polls keep failing the same way; republishing would redraw for nothing.
      if (this.snapshot.error === message) return;
      this.publish({ ...this.snapshot, error: message });
      return;
    }
    const [
      { storageMode, leadMachineId, ...listing },
      localComputerId,
      openedLocally,
    ] = answer;
    this.logListing(reason, sessionMachineId, storageMode);
    this.applyListing(placement, listing, localComputerId, openedLocally, {
      sessionMachineId,
      storageMode,
      leadMachineId,
    });
  }

  /**
   * Reads the lead where the listing doesn't report it, without holding the
   * listing back: it is a request of its own, which can answer after the
   * listing. Merges what it finds as it answers, and a failed read changes
   * nothing. One read at a time; a relist the user asks for during one reads
   * again once it answers.
   */
  private readLeadApart(
    identity: MissionV2SessionTagMetadata,
    reason: MissionRosterCallReason
  ): void {
    if (!this.deps.canReadBackend()) return;
    if (this.leadReadInFlight) {
      if (reason === MissionRosterCallReason.Request) {
        this.leadRereadQueued = true;
      }
      return;
    }
    logRemoteCall({
      source: RemoteCallSource.MissionRoster,
      target: RemoteCallTarget.Backend,
      method: BackendRoute.GetSession,
      reason,
    });
    const read = {};
    this.leadReadInFlight = read;
    this.leadReadAt = Date.now();
    void this.deps
      .readLead(identity.missionId)
      .then(
        (lead) => {
          if (this.leadReadInFlight !== read || !lead) return;
          const titled = this.rememberListedLead(lead);
          this.publish(
            {
              ...this.snapshot,
              leadCwd: lead.cwd ?? this.snapshot.leadCwd,
              leadPullRequestArtifacts:
                lead.pullRequestArtifacts.length > 0
                  ? lead.pullRequestArtifacts
                  : this.snapshot.leadPullRequestArtifacts,
              leadFactoryCredits:
                lead.factoryCredits ?? this.snapshot.leadFactoryCredits,
              leadCreatedAt: lead.createdAt ?? this.snapshot.leadCreatedAt,
            },
            { force: titled }
          );
        },
        (error: unknown) => {
          logWarn('[MissionRoster] The mission lead read rejected', {
            missionId: identity.missionId,
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
        }
      )
      .finally(() => {
        if (this.leadReadInFlight !== read) return;
        this.leadReadInFlight = null;
        const held = this.identity;
        if (!this.leadRereadQueued || !held) return;
        this.leadRereadQueued = false;
        this.readLeadApart(held, MissionRosterCallReason.Request);
      });
  }

  /**
   * An open PRs tab is due a read of the lead's pull requests. A lead this
   * TUI has loaded shows its own; one whose machine dropped keeps its
   * manager but shows none.
   */
  private leadPullRequestsDue(): boolean {
    return (
      this.pullRequestHolds.size > 0 &&
      this.deps.getSessionManager(this.missionId)?.getLoadState() !==
        SessionLoadState.Loaded &&
      Date.now() - this.leadReadAt >= MISSION_LEAD_PULL_REQUEST_READ_MS
    );
  }

  /**
   * Remembers a listed lead's title, and that the lead was read once it is a
   * real one; whether that changed the title the roster names the mission by.
   */
  private rememberListedLead({ title }: MissionLeadListing): boolean {
    if (!title) return false;
    const before = this.leadTitles.get(this.missionId);
    this.rememberLeadTitle(this.missionId, title);
    if (!isSessionPlaceholderTitle(title)) this.leadRead = true;
    return this.leadTitles.get(this.missionId) !== before;
  }

  /**
   * `found` is what the roster listing found, null for this machine's
   * listing shown before it. Only a roster listing shows which agents ran
   * since the one before it.
   */
  private applyListing(
    placement: number,
    { lead, agents }: MissionRosterListing,
    localComputerId: string | undefined,
    openedLocally: ReadonlySet<string>,
    found: FoundListing | null
  ): void {
    // A hold or move since this listing started changed what it returns;
    // its own relist answers.
    const held = this.identity;
    if (this.placements !== placement || !held) return;
    const { missionId } = held;
    const compare = found !== null;
    if (found) this.found = found;
    const ran: ReadonlySet<string> = compare
      ? this.recordRuns(agents)
      : new Set();
    this.openedLocally = openedLocally;
    if (lead) this.rememberListedLead(lead);
    const leadMachineId = this.leadMachineFor(held, this.sessionMachineId);
    const agentMachineIds = this.placeAgents(
      agents,
      localComputerId,
      leadMachineId
    );
    const listedIds = new Set(agents.map(({ sessionId }) => sessionId));
    for (const sessionId of this.heard.keys()) {
      if (!listedIds.has(sessionId)) this.heard.delete(sessionId);
    }
    // An agent that ran since its machine dropped is no longer as last heard.
    const lastHeard = new Map(
      agents.flatMap((agent) => {
        const heard = this.snapshot.lastHeard.get(agent.sessionId);
        return heard &&
          !ran.has(agent.sessionId) &&
          !(compare && this.movedPastLastHeard(agent))
          ? [[agent.sessionId, heard] as const]
          : [];
      })
    );
    for (const sessionId of this.lastHeardProgress.keys()) {
      if (!lastHeard.has(sessionId)) this.lastHeardProgress.delete(sessionId);
    }
    const listed: MissionRosterSnapshot = {
      missionId,
      leadMachineId,
      leadCwd: lead ? lead.cwd : this.snapshot.leadCwd,
      leadPullRequestArtifacts: lead
        ? lead.pullRequestArtifacts
        : this.snapshot.leadPullRequestArtifacts,
      leadFactoryCredits:
        lead?.factoryCredits ?? this.snapshot.leadFactoryCredits,
      leadCreatedAt: lead?.createdAt ?? this.snapshot.leadCreatedAt,
      agents,
      agentMachineIds,
      localComputerId,
      ...this.previewsFor(agents),
      lastHeard,
      loaded: true,
      error: null,
    };
    this.registerSessions(listed);
    this.dropPreviewsToReadOnConnect();
    this.publish(listed);
    this.watchParticipants();
    this.placeStarts(agents, agentMachineIds);
    if (compare) {
      this.ranMachines = new Set(
        [...ran].flatMap((sessionId) => agentMachineIds.get(sessionId) ?? [])
      );
      this.wakeMachines([...this.ranMachines]);
    }
    this.syncPreviewFollows();
    void this.readIdlePreviews(agents, agentMachineIds);
    void this.readAgentCwds(agents);
  }

  /**
   * The agents of the held mission that ran since its previous backend
   * listing: started working, or saved a step. A new agent counts; nothing
   * does on the mission's first listing.
   */
  private recordRuns(agents: readonly MissionAgentRosterEntry[]): Set<string> {
    const previous = this.listedRuns;
    const runs = new Map<string, SessionRun>();
    const ran = new Set<string>();
    for (const agent of agents) {
      const run = listedRun(agent);
      runs.set(agent.sessionId, run);
      if (previous && ranSince(previous.get(agent.sessionId), run)) {
        ran.add(agent.sessionId);
      }
    }
    this.listedRuns = runs;
    return ran;
  }

  /**
   * The backend lists the agent waiting on nothing, and saved since its
   * machine dropped, as when its question was answered elsewhere and its
   * turn ended. It catches what a run comparison can't, as across a reopen,
   * which starts the comparison over. The listing's attention, not the
   * save, says no prompt waits: a save can be the question itself.
   */
  private movedPastLastHeard(agent: MissionAgentRosterEntry): boolean {
    const progress = this.lastHeardProgress.get(agent.sessionId);
    return (
      progress !== undefined &&
      agent.waitingOn === null &&
      listedRun(agent).progress > progress
    );
  }

  /**
   * Started agents a listing placed with their title need no more relists.
   * A daemon lists an agent without its title until its first message is
   * saved, which can land after every turn change the start causes; an agent
   * that then waits on background work starts no turn of its own to relist
   * it, so one placed untitled keeps its relists.
   */
  private placeStarts(
    agents: readonly MissionAgentRosterEntry[],
    agentMachineIds: ReadonlyMap<string, string>
  ): void {
    const titled = new Set(
      agents.flatMap(({ sessionId, title }) => (title ? [sessionId] : []))
    );
    for (const sessionId of this.unplacedStarts) {
      if (agentMachineIds.has(sessionId) && titled.has(sessionId)) {
        this.unplacedStarts.delete(sessionId);
      }
    }
    if (this.unplacedStarts.size === 0) this.clearWakeRelists();
  }

  private wakeMachines(machineIds: readonly string[]): void {
    if (machineIds.length > 0) this.live?.sessions.wake(machineIds);
  }

  private clearWakeRelists(): void {
    for (const timer of this.wakeRelists) clearTimeout(timer);
    this.wakeRelists.clear();
  }

  private clearWakes(): void {
    this.unplacedStarts.clear();
    this.clearWakeRelists();
    this.ranMachines = new Set();
  }

  /**
   * Lets the agents go unrouted as the store lets go; the lead stays
   * registered. Holding the mission again registers them again.
   */
  private forgetAgents(): void {
    const { agents } = this.snapshot;
    if (agents.length === 0) return;
    this.deps.forgetSessions(agents.map(({ sessionId }) => sessionId));
  }

  /** Registers the lead and each agent with the machine that runs it. */
  private registerSessions({
    agents,
    agentMachineIds,
    localComputerId,
    leadMachineId,
  }: MissionRosterSnapshot): void {
    this.deps.registerSession(this.missionId, leadMachineId);
    for (const agent of agents) {
      const machineId = agentMachineIds.get(agent.sessionId) ?? leadMachineId;
      // Without this host's computer id, an agent's computer may be this
      // host's, whose agents run here; it keeps the routing it had.
      if (
        localComputerId === undefined &&
        this.localComputerIdFailed &&
        machineId === agent.computerId
      ) {
        continue;
      }
      this.deps.registerSession(agent.sessionId, machineId);
    }
  }

  /**
   * Reads the latest reply of each idle agent whose activity changed since
   * its stored preview was read, so an agent this TUI hasn't opened still
   * shows what it said last. A listing never calls a computer's daemon,
   * which would keep it awake: the backend answers where it lists the
   * mission, and otherwise the stored preview stays. This machine and BYOM
   * machines never pause, so their daemons answer.
   */
  private async readIdlePreviews(
    agents: readonly MissionAgentRosterEntry[],
    machineIds: ReadonlyMap<string, string>
  ): Promise<void> {
    let adopted = false;
    const canReadBackend = this.deps.canReadBackend();
    const stale = agents.flatMap((agent) => {
      // An archived agent's row names why it was archived, not its reply.
      if (
        agent.archived ||
        isListedMissionAgentInTurn(agent) ||
        this.previewReads.isPending(agent.sessionId) ||
        this.idleReads.has(agent.sessionId)
      ) {
        return [];
      }
      const cached = this.previews.get(agent.sessionId);
      if (cached?.adopt) {
        cached.updatedAt = agent.updatedAt;
        cached.stored = storable(
          agent.updatedAt,
          cached.preview,
          cached.activityAt
        );
        cached.adopt = false;
        adopted = true;
      }
      if (cached?.updatedAt === agent.updatedAt) return [];
      const machineId =
        machineIds.get(agent.sessionId) ?? this.snapshot.leadMachineId;
      const readsDaemon =
        this.deps.isMachineConnected(machineId) && this.neverPauses(machineId);
      if (!readsDaemon && !canReadBackend) return [];
      return [{ agent, machineId, readsDaemon }];
    });
    if (adopted) this.scheduleSave();
    if (stale.length === 0) return;
    const readSeq = ++this.previewReadSeq;
    for (const { agent } of stale) this.idleReads.add(agent.sessionId);
    const { results } = await promisePool(
      stale.map(({ agent, machineId, readsDaemon }) => async () => {
        try {
          const read = await this.readAgentPreview({
            sessionId: agent.sessionId,
            machineId,
            reason: MissionRosterCallReason.IdlePreview,
            readsDaemon,
            readsBackend: canReadBackend,
          });
          return { agent, machineId, read };
        } finally {
          this.idleReads.delete(agent.sessionId);
        }
      }),
      MISSION_AGENT_READ_CONCURRENCY,
      { throwErrors: false }
    );
    let changed = adopted;
    for (const result of results) {
      if (!result) continue;
      const { agent, machineId, read } = result;
      const cached = this.previews.get(agent.sessionId);
      if (cached && cached.readSeq > readSeq) continue;
      // A read that found nothing keeps the older reply it would replace.
      const keepsOlder = cached !== undefined && isEmptyPreview(read.preview);
      if (!keepsOlder) changed = true;
      const preview = keepsOlder
        ? cached.preview
        : { ...read.preview, toolName: null };
      const activityAt = read.latestAt ?? cached?.activityAt ?? null;
      this.previews.set(agent.sessionId, {
        updatedAt: agent.updatedAt,
        machineId,
        preview,
        readOnConnect: read.readOnConnect,
        adopt: false,
        stored: keepsOlder
          ? cached.stored
          : storable(agent.updatedAt, preview, activityAt),
        activityAt,
        readSeq,
      });
    }
    if (changed) this.scheduleSave();
    this.publish({
      ...this.snapshot,
      ...this.previewsFor(this.snapshot.agents),
    });
  }

  /** This machine and BYOM machines never pause; a computer does. */
  private neverPauses(machineId: string): boolean {
    return (
      getRemoteCallMachineKind(machineId, this.deps.getMachines()) !==
      MachineKind.DroidComputer
    );
  }

  /** Shows the mission's stored previews until its agents are read again. */
  private seedPreviews(): void {
    for (const [sessionId, stored] of this.deps.loadPreviews(this.missionId)) {
      this.previews.set(sessionId, {
        updatedAt: stored.updatedAt,
        machineId: '',
        preview: stored.preview,
        readOnConnect: false,
        adopt: false,
        stored,
        activityAt: stored.activityAt ?? null,
        readSeq: 0,
      });
    }
  }

  /** Stores the mission's previews soon, once for a burst of reads. */
  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.savePreviews();
    }, PREVIEW_SAVE_DELAY_MS);
    this.saveTimer.unref?.();
  }

  /** Stores a pending save now, as the store lets go. */
  private flushSave(): void {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.savePreviews();
  }

  /** Stores the previews of the listed agents read at a known activity. */
  private savePreviews(): void {
    const stored = new Map<string, MissionPreviewCacheEntry>();
    for (const { sessionId } of this.snapshot.agents) {
      const entry = this.previews.get(sessionId)?.stored;
      if (entry) stored.set(sessionId, entry);
    }
    this.deps.savePreviews(this.missionId, stored);
  }

  /**
   * Reads an agent's latest steps through the daemon that runs it, which
   * just reported a change; nothing when its machine dropped since.
   */
  private async readPreview(
    sessionId: string,
    reason: MissionRosterCallReason
  ): Promise<void> {
    const machineId = this.participantMachines.get(sessionId);
    if (this.isSessionLoaded(sessionId)) {
      this.previewReads.unfollow(sessionId);
      return;
    }
    if (machineId === undefined || !this.deps.isMachineConnected(machineId)) {
      return;
    }
    const readSeq = ++this.previewReadSeq;
    const read = await this.readAgentPreview({
      sessionId,
      machineId,
      reason,
      readsDaemon: true,
      readsBackend: false,
    });
    const cached = this.previews.get(sessionId);
    // A read that found nothing, as a failed one does, keeps the older reply
    // and adopts no activity, so the next listing at a new one reads again.
    if (cached && isEmptyPreview(read.preview)) return;
    const workingState =
      this.live?.sessions.getSession(sessionId)?.workingState;
    const idle =
      workingState !== undefined &&
      toTurnState(workingState) === DroidWorkingState.Idle;
    this.previews.set(sessionId, {
      updatedAt: cached?.updatedAt ?? null,
      machineId,
      // An idle agent's last tool call ran long ago.
      preview: idle ? { ...read.preview, toolName: null } : read.preview,
      readOnConnect: false,
      adopt: workingState === undefined || !isWorkingState(workingState),
      // Stored once a listing names the activity it was read at, so this
      // read changes nothing stored.
      stored: cached?.stored ?? null,
      activityAt: read.latestAt ?? cached?.activityAt ?? null,
      readSeq,
    });
    this.publish({
      ...this.snapshot,
      ...this.previewsFor(this.snapshot.agents),
    });
  }

  /**
   * Follows the working agents this TUI hasn't loaded, on connected
   * machines, while a panel shows them: each newly followed one is read at
   * once. The others stop being followed.
   */
  private syncPreviewFollows(): void {
    const live = this.live;
    for (const agent of this.snapshot.agents) {
      const { sessionId } = agent;
      const machineId = this.participantMachines.get(sessionId);
      const reported = live?.sessions.getSession(sessionId)?.workingState;
      // Its daemon dropped, so the pushes it next reports may follow a turn
      // this store never heard of.
      if (reported === undefined) this.quietReads.delete(sessionId);
      const known = this.reportedSession(sessionId)?.workingState;
      const working =
        known === undefined
          ? isListedMissionAgentInTurn(agent) && agent.waitingOn === null
          : isWorkingState(known);
      const follow =
        this.panelHolds > 0 &&
        working &&
        machineId !== undefined &&
        this.deps.isMachineConnected(machineId) &&
        !this.isSessionLoaded(sessionId);
      if (!follow) {
        this.previewReads.unfollow(sessionId);
      } else if (!this.previewReads.isFollowed(sessionId)) {
        this.previewReads.request(
          sessionId,
          MissionRosterCallReason.WorkingPreview
        );
        this.previewReads.follow(sessionId);
      }
    }
  }

  /**
   * Hears each working state a participant's daemon notifies, repeats
   * included: every step a session saves notifies its state again.
   */
  private handleActivity(
    machineId: string,
    changed: ReadonlyMap<string, ActivitySnapshot | undefined>
  ): void {
    for (const sessionId of changed.keys()) {
      if (this.participantMachines.get(sessionId) !== machineId) continue;
      const reported = this.deps.activity.get(sessionId, machineId);
      if (
        reported?.current &&
        reported.source === ActivitySource.Notification
      ) {
        this.handleWorkingState(sessionId, reported.state);
      }
    }
  }

  /**
   * An agent's daemon reported a step saved: reads it while a panel shows a
   * working agent, and always once the agent goes idle or waits on the user,
   * so a panel opened later shows the reply without a call.
   */
  private handleWorkingState(
    sessionId: string,
    workingState: DroidDisplayState
  ): void {
    if (sessionId === this.missionId || this.isSessionLoaded(sessionId)) {
      return;
    }
    if (isWorkingState(workingState)) {
      this.quietReads.delete(sessionId);
      if (
        workingState === DroidWorkingState.ExecutingTool &&
        this.panelHolds > 0
      ) {
        this.previewReads.request(
          sessionId,
          MissionRosterCallReason.StepPreview
        );
      }
      return;
    }
    // The same idle or waiting state again, as a reconnect may report it or
    // owed work clearing re-tells an Idle, saved nothing new.
    const quietState = toTurnState(workingState);
    if (this.quietReads.get(sessionId) === quietState) return;
    this.quietReads.set(sessionId, quietState);
    this.previewReads.request(sessionId, MissionRosterCallReason.IdlePreview);
  }

  private async readAgentCwds(
    agents: readonly MissionAgentRosterEntry[]
  ): Promise<void> {
    if (agents.every((agent) => agent.cwd !== null)) return;
    const cwds = await this.deps.readAgentCwds(agents);
    if (cwds.size === 0) return;
    this.publish({
      ...this.snapshot,
      agents: this.snapshot.agents.map((agent) => {
        const cwd = agent.cwd === null ? cwds.get(agent.sessionId) : undefined;
        return cwd === undefined ? agent : { ...agent, cwd };
      }),
    });
  }

  /** Forgets reads that missed an agent's daemon once its machine connects. */
  private dropPreviewsToReadOnConnect(): void {
    for (const [sessionId, { machineId, readOnConnect }] of this.previews) {
      if (
        readOnConnect &&
        this.neverPauses(machineId) &&
        this.deps.isMachineConnected(machineId)
      ) {
        this.previews.delete(sessionId);
      }
    }
  }

  private previewsFor(
    agents: readonly MissionAgentRosterEntry[]
  ): Pick<MissionRosterSnapshot, 'previews' | 'activityAt'> {
    const previews = new Map<string, DroidPreview>();
    const activityAt = new Map<string, number>();
    for (const { sessionId } of agents) {
      const cached = this.previews.get(sessionId);
      if (!cached) continue;
      previews.set(sessionId, cached.preview);
      if (cached.activityAt !== null) {
        activityAt.set(sessionId, cached.activityAt);
      }
    }
    return { previews, activityAt };
  }

  private startLive(): void {
    if (this.live) return;
    const sessions = this.deps.getLiveSessions();
    const unsubscribers = [
      sessions.subscribe(() => this.handleLiveChange()),
      this.deps.activity.subscribe((machineId, changed) =>
        this.handleActivity(machineId, changed)
      ),
    ];
    this.live = {
      sessions,
      watch: sessions.hold(),
      unsubscribe: () => {
        for (const unsubscribe of unsubscribers) unsubscribe();
      },
    };
    this.busyParticipants = '';
  }

  private stopLive(): void {
    if (!this.live) return;
    this.live.unsubscribe();
    this.live.watch.release();
    this.live = null;
    this.participantMachines = new Map();
    this.holdParticipantConnections();
    this.previewReads.clear();
    this.quietReads.clear();
    this.heard.clear();
  }

  /** Follows the lead and the listed agents on the machines that run them. */
  private watchParticipants(): void {
    const { missionId } = this;
    const { leadMachineId, agents, agentMachineIds } = this.snapshot;
    if (!this.live) return;
    const participantMachines = new Map([[missionId, leadMachineId]]);
    // An archived agent's daemon refuses it, and one whose computer was
    // deleted has none: watching either would poll for a change that cannot
    // come, at the rate of a machine this TUI never discovered.
    const watched = agents.filter((agent) => agent.archived === undefined);
    const sessions = [
      {
        sessionId: missionId,
        machineId: leadMachineId,
        active: false,
        lastActivityAt: 0,
      },
      ...watched.map((agent) => {
        const machineId = agentMachineIds.get(agent.sessionId) ?? leadMachineId;
        participantMachines.set(agent.sessionId, machineId);
        return {
          sessionId: agent.sessionId,
          machineId,
          active: this.isAgentActive(agent),
          lastActivityAt: agent.updatedAt ?? agent.createdAt ?? 0,
        };
      }),
    ];
    this.participantMachines = participantMachines;
    this.live.watch.watch(sessions);
    this.holdParticipantConnections();
  }

  /**
   * Whether an agent works or waits on the user: as its daemon reports it,
   * as it last did before its machine dropped, or, until its daemon reports
   * anything, as listed.
   */
  private isAgentActive(agent: MissionAgentRosterEntry): boolean {
    const reported = this.reportedSession(agent.sessionId);
    return reported
      ? isDroidActive(reported.workingState, remotePrompt(reported))
      : isListedMissionAgentActive(agent);
  }

  /** What an agent's daemon reports, or last did before its machine dropped. */
  private reportedSession(sessionId: string): LiveRemoteSession | undefined {
    return (
      this.live?.sessions.getSession(sessionId) ??
      this.snapshot.lastHeard.get(sessionId)
    );
  }

  /**
   * Holds the connections of the participants' connected remote machines,
   * and lets go of the rest, as of machines that dropped.
   */
  private holdParticipantConnections(): void {
    const machineIds = [...new Set(this.participantMachines.values())]
      .filter(
        (machineId) =>
          getRemoteDaemonMachineId(machineId) !== undefined &&
          this.deps.isMachineConnected(machineId)
      )
      .sort();
    const held = machineIds.join(',');
    if (held === this.heldConnections) return;
    this.heldConnections = held;
    this.deps.holdConnections(machineIds);
  }

  /**
   * Remembers what each agent's daemon reports, and keeps what it last
   * reported once its machine drops, until it reports again.
   */
  private trackHeard(sessions: MissionLiveSessions): void {
    let lastHeard: Map<string, LiveRemoteSession> | undefined;
    for (const agent of this.snapshot.agents) {
      const { sessionId } = agent;
      const reported = sessions.getSession(sessionId);
      if (reported) {
        this.heard.set(sessionId, reported);
        if (this.snapshot.lastHeard.has(sessionId)) {
          lastHeard ??= new Map(this.snapshot.lastHeard);
          lastHeard.delete(sessionId);
          this.lastHeardProgress.delete(sessionId);
        }
        continue;
      }
      const heard = this.heard.get(sessionId);
      if (!heard) continue;
      this.heard.delete(sessionId);
      lastHeard ??= new Map(this.snapshot.lastHeard);
      lastHeard.set(sessionId, asPaused(heard));
      this.lastHeardProgress.set(sessionId, listedRun(agent).progress);
    }
    if (lastHeard) this.publish({ ...this.snapshot, lastHeard });
  }

  /**
   * A daemon reported a change: relists for a session of the mission it
   * lists that the roster doesn't, and whenever a participant starts or ends
   * a turn while an agent is on screen, which sees none of the lead's tool
   * results, or while an agent is listed without its title. A daemon lists
   * an agent it runs without a title until the agent's first message is
   * saved; without the relist, the lead's transcript would name that agent
   * by its id until the lead's next tool result.
   * A machine that stopped being connected may shorten the next relist.
   */
  private handleLiveChange(): void {
    const identity = this.identity;
    const live = this.live;
    if (!identity || !live) return;
    this.trackHeard(live.sessions);
    this.holdParticipantConnections();
    this.syncPreviewFollows();
    const listed = new Set(this.participantMachines.keys());
    let discovered = false;
    for (const session of live.sessions.getOpenedSessions()) {
      const pointer = getMissionV2SessionTagPointer(session.tags);
      if (
        pointer?.kind !== MissionV2SessionKind.Agent ||
        pointer.missionId !== this.missionId ||
        listed.has(session.sessionId) ||
        this.discovered.has(session.sessionId)
      ) {
        continue;
      }
      this.discovered.add(session.sessionId);
      discovered = true;
    }
    const busy = [...listed]
      .filter((sessionId) => {
        const workingState = live.sessions.getSession(sessionId)?.workingState;
        return (
          workingState !== undefined &&
          toTurnState(workingState) !== DroidWorkingState.Idle
        );
      })
      .join(',');
    const turnChanged = busy !== this.busyParticipants;
    this.busyParticipants = busy;
    if (discovered) {
      void this.refresh(MissionRosterCallReason.Discovery);
    } else if (
      turnChanged &&
      (identity.kind === MissionV2SessionKind.Agent ||
        this.snapshot.agents.some((agent) => agent.title === null))
    ) {
      void this.refresh(MissionRosterCallReason.TurnChange);
    } else {
      this.schedulePoll({ sooner: true });
    }
  }

  /**
   * Schedules the next relist at the pace {@link getPollMs} sets. `sooner`
   * only moves a scheduled relist earlier, as a machine dropping does.
   */
  private schedulePoll({ sooner = false }: { sooner?: boolean } = {}): void {
    if (!this.isHeld() || !this.identity) return;
    const ms = this.getPollMs();
    const dueAt = ms === null ? Number.POSITIVE_INFINITY : Date.now() + ms;
    if (sooner && dueAt >= this.pollDueAt) return;
    this.clearPoll();
    if (ms === null) return;
    this.pollDueAt = dueAt;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.pollDueAt = Number.POSITIVE_INFINITY;
      void this.refresh(MissionRosterCallReason.Poll);
    }, ms);
    this.pollTimer.unref?.();
  }

  private clearPoll(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.pollDueAt = Number.POSITIVE_INFINITY;
  }

  /**
   * How long until the next relist; null for none. A session on another
   * machine, where the backend lists nothing elsewhere, gets every change
   * pushed by that machine's daemon unless a listing for it found the
   * backend among its sources, so a timer would only keep the machine awake
   * and retry a machine that doesn't answer. An open PRs tab relists at
   * least every minute otherwise, for pull requests nothing pushes.
   */
  private getPollMs(): number | null {
    if (
      getRemoteDaemonMachineId(this.sessionMachineId) &&
      !this.deps.canReadBackend() &&
      this.foundFor(this.sessionMachineId)?.storageMode !==
        MissionStorageMode.SyncOffMultiMachine
    ) {
      return null;
    }
    const { agents, leadMachineId, localComputerId } = this.snapshot;
    const activeByMachine = new Map([[leadMachineId, false]]);
    for (const agent of agents) {
      // Archived agents aren't watched, so their machines have nothing to poll.
      if (agent.archived !== undefined) continue;
      const machineId = this.participantMachines.get(agent.sessionId);
      if (machineId === undefined) continue;
      activeByMachine.set(
        machineId,
        activeByMachine.get(machineId) === true ||
          this.ranMachines.has(machineId) ||
          this.isAgentActive(agent)
      );
    }
    // This host's computer can't pause while this TUI runs on it, so, like
    // this machine, it has no wake to notice, connected or not.
    if (localComputerId) activeByMachine.delete(localComputerId);
    const ms = this.deps.getLiveSessions().getRelistIntervalMs(activeByMachine);
    return this.pullRequestHolds.size > 0
      ? Math.min(ms, PULL_REQUEST_STATUS_POLL_INTERVAL_MS)
      : ms;
  }

  /** What the last roster listing found, if it listed for `sessionMachineId`. */
  private foundFor(sessionMachineId: string): MissionRosterFound | null {
    return this.found?.sessionMachineId === sessionMachineId
      ? this.found
      : null;
  }

  /**
   * Where the mission's lead runs for a session on `sessionMachineId`. A lead
   * is the session on screen. An agent's runs here when this TUI's daemon has
   * it open, and otherwise where a listing for that machine found it, or,
   * before one does, where this machine's saved sessions and the agent's tag
   * place it.
   */
  private leadMachineFor(
    identity: MissionV2SessionTagMetadata,
    sessionMachineId: string
  ): string {
    if (identity.kind !== MissionV2SessionKind.Agent) return sessionMachineId;
    if (this.openedLocally.has(identity.missionId)) return LOCAL_MACHINE_ID;
    return (
      this.foundFor(sessionMachineId)?.leadMachineId ??
      this.deps.locateLead(identity, sessionMachineId)
    );
  }

  /**
   * Where each agent runs, by session id: this TUI's daemon when it has the
   * agent open, and otherwise where its computer and its lead's machine
   * place it.
   */
  private placeAgents(
    agents: readonly MissionAgentRosterEntry[],
    localComputerId: string | undefined,
    leadMachineId: string
  ): Map<string, string> {
    return new Map(
      agents.map(({ sessionId, computerId }) => [
        sessionId,
        this.openedLocally.has(sessionId)
          ? LOCAL_MACHINE_ID
          : getMissionMachineId(computerId, localComputerId, leadMachineId),
      ])
    );
  }

  /** The snapshot with the lead, and the agents it places, on `leadMachineId`. */
  private withLeadMachine(leadMachineId: string): MissionRosterSnapshot {
    const { agents, localComputerId } = this.snapshot;
    return {
      ...this.snapshot,
      leadMachineId,
      agentMachineIds: this.placeAgents(agents, localComputerId, leadMachineId),
    };
  }

  /**
   * The sessions this TUI's daemon has open, read on every listing since a
   * session it reaps, or one it opens, changes where participants route. A
   * failed read keeps the last answer.
   */
  private async readOpenedLocally(
    identity: MissionV2SessionTagMetadata,
    reason: MissionRosterCallReason
  ): Promise<ReadonlySet<string>> {
    logRemoteCall({
      source: RemoteCallSource.MissionRoster,
      target: RemoteCallTarget.Daemon,
      method: 'list_opened_sessions',
      machine: { id: LOCAL_MACHINE_ID, machines: [] },
      reason,
    });
    try {
      return new Set(await this.deps.listOpenedLocally());
    } catch (error) {
      logWarn("[MissionRoster] Could not list this TUI daemon's sessions", {
        missionId: identity.missionId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return this.openedLocally;
    }
  }

  private logListing(
    reason: MissionRosterCallReason,
    sessionMachineId: string,
    storageMode: MissionStorageMode
  ): void {
    if (storageMode === MissionStorageMode.SyncOffSingleMachine) {
      logRemoteCall({
        source: RemoteCallSource.MissionRoster,
        target: RemoteCallTarget.Daemon,
        method: 'list_available_sessions',
        machine: {
          id: sessionMachineId,
          machines: this.deps.getMachines(),
        },
        reason,
      });
      return;
    }
    logRemoteCall({
      source: RemoteCallSource.MissionRoster,
      target: RemoteCallTarget.Backend,
      method: 'list-child-sessions',
      reason,
    });
  }

  /** An agent's latest reply, through its daemon, the backend, or both. */
  private readAgentPreview({
    sessionId,
    machineId,
    reason,
    readsDaemon,
    readsBackend,
  }: {
    sessionId: string;
    machineId: string;
    reason: MissionRosterCallReason;
    readsDaemon: boolean;
    readsBackend: boolean;
  }): ReturnType<typeof readSessionPreview> {
    return readSessionPreview({
      sessionId,
      readDaemonMessages: readsDaemon
        ? this.loggedReader(
            this.deps.readDaemonMessages,
            RemoteCallTarget.Daemon,
            'get_session_messages',
            machineId,
            reason
          )
        : null,
      readBackendMessages: readsBackend
        ? this.loggedReader(
            this.deps.readBackendMessages,
            RemoteCallTarget.Backend,
            BackendRoute.ListSessionMessages,
            machineId,
            reason
          )
        : null,
      onError: (error) => {
        logWarn('[MissionRoster] Could not read an agent preview', {
          missionId: this.missionId,
          machineId,
          reason,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      },
    });
  }

  /** `read`, logging each call it makes about a session on `machineId`. */
  private loggedReader(
    read: SessionPreviewReader,
    target: RemoteCallTarget,
    method: string,
    machineId: string,
    reason: MissionRosterCallReason
  ): SessionPreviewReader {
    return (query) => {
      logRemoteCall({
        source: RemoteCallSource.MissionRoster,
        target,
        method,
        machine: { id: machineId, machines: this.deps.getMachines() },
        reason,
      });
      return read(query);
    };
  }

  /**
   * The computer this host is registered as, as last read, or as the machine
   * inventory knows it while no read has answered.
   */
  private get knownLocalComputerId(): string | undefined {
    return this.resolvedLocalComputerId ?? this.deps.getHostComputerId();
  }

  private getLocalComputerId(): Promise<string | undefined> {
    this.localComputerId ??= this.deps
      .getLocalComputerId()
      .then(
        (localComputerId) => {
          this.localComputerIdFailed = false;
          return localComputerId;
        },
        (error: unknown) => {
          logWarn('[MissionRoster] Could not read the local computer id', {
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
          this.localComputerIdFailed = true;
          return undefined;
        }
      )
      .then((localComputerId) => {
        // Read again on the next listing; this machine may register later.
        if (localComputerId === undefined) this.localComputerId = null;
        this.resolvedLocalComputerId = localComputerId;
        return this.knownLocalComputerId;
      });
    return this.localComputerId;
  }

  private isSessionLoaded(sessionId: string): boolean {
    return this.deps.getSessionManager(sessionId) !== null;
  }

  /**
   * `force`: something the snapshot doesn't hold changed, such as the
   * lead's title, so subscribers read it again.
   */
  private publish(
    snapshot: MissionRosterSnapshot,
    { force = false }: { force?: boolean } = {}
  ): void {
    // Polls and preview reads mostly find what is already shown.
    if (!force && isDeepStrictEqual(snapshot, this.snapshot)) return;
    this.snapshot = snapshot;
    this.changes.notify();
  }
}
