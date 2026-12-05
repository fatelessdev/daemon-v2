import { z } from 'zod';

import {
  DroidExecutionStatus,
  MissionAgentAttentionKind,
  MissionV2SessionKind,
} from '@factory/common/session';
import {
  LOCAL_MACHINE_ID,
  SessionLoadState,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidWorkingState,
  toTurnState,
  type DroidDisplayState,
} from '@factory/droid-sdk-core/protocol/droid';
import { MessageContentBlockType } from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  TOOL_LLM_ID_ARCHIVE_AGENT,
  TOOL_LLM_ID_INTERRUPT_AGENT,
  TOOL_LLM_ID_RENAME_AGENT,
  TOOL_LLM_ID_SEND_MESSAGE,
  TOOL_LLM_ID_SPAWN_AGENT,
} from '@factory/droid-sdk-core/protocol/tools';
import { MetaError } from '@factory/logging/errors';
import {
  getToolResultBlocks,
  isPendingToolResultMarker,
  isToolResultError,
  toolResultText,
} from '@factory/utils/messages';
import { getMissionToolReachedSessionId } from '@factory/utils/mission';
import {
  isSessionPlaceholderTitle,
  rollUpChildWorkingState,
} from '@factory/utils/session';

import { getDroidTitle } from '@/components/droids-view/utils';
import { getI18n } from '@/i18n';
import { EMPTY_PREVIEW } from '@/services/droids-view/constants';
import {
  buildDroidTree,
  countDroidGroups,
  getDroidPullRequest,
  getPausedMachines,
  getPendingDroidPrompt,
  getPullRequestArtifacts,
  getUnreachableMachines,
  groupDroidNodes,
  previewFromMessages,
  sameDroid,
  sameItems,
  samePrompt,
} from '@/services/droids-view/droidState';
import {
  DroidGroup,
  DroidPromptKind,
  DroidSource,
} from '@/services/droids-view/enums';
import type { LiveRemoteSessionStore } from '@/services/droids-view/LiveRemoteSessionStore';
import type {
  Droid,
  DroidNode,
  DroidPrompt,
  LiveRemoteSession,
} from '@/services/droids-view/types';
import { isLocalOnlyDeployment } from '@/services/mission-v2/mode';
import type {
  ListedMissionV2Session,
  MissionAgentRosterEntry,
  MissionLiveSession,
  MissionRoster,
  MissionRosterCounts,
  MissionRosterInput,
  MissionRosterSnapshot,
  RosterToolResult,
  RosterToolResultCursor,
} from '@/services/mission-v2/types';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type { MultiSessionStateManager } from '@factory/daemon-sdk';
import type { SessionArtifact } from '@factory/droid-sdk-core/protocol/session';
import type {
  FactoryDroidMessage,
  ToolResultBlock,
  ToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

/** The lead's tools whose results change the roster. */
const ROSTER_CHANGING_TOOLS: ReadonlySet<string> = new Set([
  TOOL_LLM_ID_SPAWN_AGENT,
  TOOL_LLM_ID_SEND_MESSAGE,
  TOOL_LLM_ID_INTERRUPT_AGENT,
  TOOL_LLM_ID_RENAME_AGENT,
  TOOL_LLM_ID_ARCHIVE_AGENT,
]);

/** The part of a SpawnAgent result the roster reads: the agent it started. */
const SpawnedAgentSchema = z.object({ sessionId: z.string().min(1) });

/**
 * A computer id as a daemon machine id. A participant listed without a
 * computer, or on the computer of the session that started it, runs in that
 * session's daemon, `spawnerMachineId`. On any other computer it runs in
 * the daemon serving that computer over the relay: on this host's computer,
 * the host's Remote Control daemon, never this TUI's own daemon. Where
 * nothing beyond this machine is reachable there is no relay, so every
 * participant runs in `spawnerMachineId`, whatever computer its tag names.
 */
export function getMissionMachineId(
  computerId: string | null | undefined,
  localComputerId: string | undefined,
  spawnerMachineId: string = LOCAL_MACHINE_ID
): string {
  const spawnerComputerId =
    spawnerMachineId === LOCAL_MACHINE_ID ? localComputerId : spawnerMachineId;
  if (
    !computerId ||
    computerId === spawnerComputerId ||
    isLocalOnlyDeployment()
  ) {
    return spawnerMachineId;
  }
  return computerId;
}

/**
 * Where the mission's lead runs, for a session on `sessionMachineId`. A lead
 * is the session on screen. An agent's runs on the agent's machine when
 * `isLeadThere` finds it there, on this machine when `isLeadSavedHere`
 * finds it saved here, and otherwise on the computer the agent names, or on
 * the agent's machine when it names none or names that machine. For an agent
 * here both read this machine's saved sessions, and neither is called when
 * every answer places the lead here.
 */
export function getMissionLeadMachineId(
  identity: MissionV2SessionTagMetadata,
  sessionMachineId: string,
  {
    isLeadThere,
    isLeadSavedHere,
  }: { isLeadThere: () => boolean; isLeadSavedHere: () => boolean }
): string {
  if (identity.kind !== MissionV2SessionKind.Agent) return sessionMachineId;
  // Not compared with this host's computer: the agent's tag outlives this
  // host's computer registration, and a lead saved here is placed here.
  const named = getMissionMachineId(
    identity.orchestratorComputerId,
    undefined,
    sessionMachineId
  );
  if (sessionMachineId === LOCAL_MACHINE_ID) {
    return named === LOCAL_MACHINE_ID || isLeadThere()
      ? LOCAL_MACHINE_ID
      : named;
  }
  if (isLeadThere()) return sessionMachineId;
  return isLeadSavedHere() ? LOCAL_MACHINE_ID : named;
}

/**
 * The better of two names for a mission session: `title` unless it is empty,
 * or a new session's placeholder where `fallback` is a real name.
 */
export function pickMissionSessionTitle(
  title: string | null | undefined,
  fallback: string | null | undefined
): string | null {
  const preferred = title?.trim() || null;
  const other = fallback?.trim() || null;
  if (!preferred) return other;
  return isSessionPlaceholderTitle(preferred) &&
    other &&
    !isSessionPlaceholderTitle(other)
    ? other
    : preferred;
}

/** The working state of a session this TUI has loaded; undefined otherwise. */
function readLoadedWorkingState(
  ssm: MultiSessionStateManager,
  sessionId: string
): DroidDisplayState | undefined {
  return ssm.getSessionManager(sessionId)?.getLoadState() ===
    SessionLoadState.Loaded
    ? ssm.getActivityStore().get(sessionId)?.state
    : undefined;
}

/**
 * The working state and prompt of a mission session this TUI has loaded, or
 * null. With `rollUpChildren`, as for an agent, its direct Task children
 * this TUI has loaded roll in as its listing rolls them: it works while one
 * runs, and a child's permission wait outranks its own question. A lead's
 * children are its agents, which show on their own rows.
 */
function readMissionSessionActivity(
  ssm: MultiSessionStateManager,
  sessionId: string,
  rollUpChildren: boolean
): Pick<MissionLiveSession, 'workingState' | 'prompt'> | null {
  const ownState = readLoadedWorkingState(ssm, sessionId);
  if (ownState === undefined) return null;
  const ownPrompt = getPendingDroidPrompt(ssm, sessionId);
  const children = rollUpChildren
    ? [...ssm.getSubagentSessionIdsForParent(sessionId).values()].flatMap(
        (childId) => {
          const workingState = readLoadedWorkingState(ssm, childId);
          return workingState === undefined
            ? []
            : [{ sessionId: childId, workingState }];
        }
      )
    : [];
  const waitingChild = children.find(
    (child) =>
      child.workingState === DroidWorkingState.WaitingForToolConfirmation
  );
  return {
    workingState:
      rollUpChildWorkingState(
        ownState,
        children.map((child) => child.workingState)
      ) ?? ownState,
    prompt:
      waitingChild && ownPrompt?.kind !== DroidPromptKind.Permission
        ? (getPendingDroidPrompt(ssm, waitingChild.sessionId) ?? {
            kind: DroidPromptKind.Permission,
            text: '',
            sessionId: waitingChild.sessionId,
          })
        : ownPrompt,
  };
}

/**
 * The live state of a mission session this TUI has loaded, or null; see
 * `readMissionSessionActivity` for `rollUpChildren`.
 */
export function readMissionLiveSession(
  ssm: MultiSessionStateManager,
  sessionId: string,
  rollUpChildren: boolean
): MissionLiveSession | null {
  const activity = readMissionSessionActivity(ssm, sessionId, rollUpChildren);
  const manager = ssm.getSessionManager(sessionId);
  if (!activity || !manager) return null;
  const store = manager.getStore();
  return {
    title: store.getTitle()?.trim() || null,
    cwd: store.getCwd(),
    ...activity,
    preview: previewFromMessages(store.iterateMessagesNewestFirst()),
    lastActivityAt: store.getLastMessage()?.updatedAt ?? null,
    pullRequestArtifacts: getPullRequestArtifacts(store.getArtifacts()),
  };
}

function listedPrompt(entry: MissionAgentRosterEntry): DroidPrompt | null {
  // The listing says only what kind of prompt waits, not its text.
  switch (entry.waitingOn) {
    case MissionAgentAttentionKind.Permission:
      return {
        kind: DroidPromptKind.Permission,
        text: '',
        sessionId: entry.sessionId,
      };
    case MissionAgentAttentionKind.AskUser:
      return {
        kind: DroidPromptKind.AskUser,
        text: '',
        sessionId: entry.sessionId,
      };
    default:
      return null;
  }
}

/** The prompt a participant's daemon reports, without its text. */
export function remotePrompt(session: LiveRemoteSession): DroidPrompt | null {
  return session.promptKind
    ? { kind: session.promptKind, text: '', sessionId: session.sessionId }
    : null;
}

function listedWorkingState(entry: MissionAgentRosterEntry): DroidDisplayState {
  if (listedPrompt(entry)) return DroidWorkingState.WaitingForToolConfirmation;
  if (entry.workingState !== undefined) return entry.workingState;
  return entry.status === null || entry.status === DroidExecutionStatus.Idle
    ? DroidWorkingState.Idle
    : DroidWorkingState.ExecutingTool;
}

/** A listed agent works, or waits on the user, as its roster row reads. */
export function isListedMissionAgentActive(
  entry: MissionAgentRosterEntry
): boolean {
  return listedWorkingState(entry) !== DroidWorkingState.Idle;
}

/**
 * A listed agent is in a turn, or waits on the user. Unlike
 * {@link isListedMissionAgentActive}, an agent Idle but awaiting background
 * work reads as idle: its worker's background work count reports that work.
 */
export function isListedMissionAgentInTurn(
  entry: Readonly<MissionAgentRosterEntry>
): boolean {
  return toTurnState(listedWorkingState(entry)) !== DroidWorkingState.Idle;
}

/** What a participant does and asks, as the TUI shows it. */
interface ShownActivity {
  workingState: DroidDisplayState;
  prompt: DroidPrompt | null;
}

/**
 * The activity the TUI shows for a participant. An archived agent runs
 * nothing and waits on no one, whatever its listing, its daemon's last
 * report or the session this TUI has loaded say: read as work or as a
 * question, it would mark its lead as needing an answer the user cannot give.
 */
function shownActivity(
  entry: MissionAgentRosterEntry,
  activity: ShownActivity
): ShownActivity {
  return entry.archived
    ? { workingState: DroidWorkingState.Idle, prompt: null }
    : activity;
}

/** The group a listed session reads as before this TUI loads it. */
function getListedMissionGroup(entry: MissionAgentRosterEntry): DroidGroup {
  const { workingState, prompt } = shownActivity(entry, {
    workingState: listedWorkingState(entry),
    prompt: listedPrompt(entry),
  });
  if (prompt) return DroidGroup.NeedsAttention;
  return workingState === DroidWorkingState.Idle
    ? DroidGroup.Ready
    : DroidGroup.Working;
}

/**
 * A listed mission's status from its lead and agents: it needs you when any
 * of them waits on the user, and works while the lead or any agent works.
 */
export function getListedMissionStatus(
  lead: MissionAgentRosterEntry,
  agents: readonly MissionAgentRosterEntry[]
): DroidGroup {
  const groups = [lead, ...agents].map(getListedMissionGroup);
  if (groups.includes(DroidGroup.NeedsAttention)) {
    return DroidGroup.NeedsAttention;
  }
  return groups.includes(DroidGroup.Working)
    ? DroidGroup.Working
    : DroidGroup.Ready;
}

/**
 * A participant's pull request records: the listing's, and once this TUI
 * loads it, the session's own, folded together where they are read.
 */
function participantPullRequestArtifacts(
  listed: readonly SessionArtifact[],
  live: MissionLiveSession | undefined
): readonly SessionArtifact[] {
  return live ? [...listed, ...live.pullRequestArtifacts] : listed;
}

function missionDroid(
  {
    pullRequestArtifacts,
    ...listed
  }: Pick<
    Droid,
    | 'sessionId'
    | 'machineId'
    | 'joinOrdinal'
    | 'title'
    | 'lastActivityAt'
    | 'workingState'
    | 'prompt'
    | 'preview'
    | 'mission'
    | 'archived'
  > & {
    cwd: string | null;
    /** The listing's and the live session's, together. */
    pullRequestArtifacts: readonly SessionArtifact[];
  },
  live: MissionLiveSession | undefined
): Droid {
  return {
    ...listed,
    parentSessionId: null,
    // Another client may be driving any participant, so it reads as one
    // started elsewhere: its age and prompt kind show without a preview.
    source: DroidSource.Elsewhere,
    title: pickMissionSessionTitle(live?.title, listed.title) ?? '',
    lastActivityAt: Math.max(listed.lastActivityAt, live?.lastActivityAt ?? 0),
    cwd: live?.cwd ?? listed.cwd ?? '',
    worktree: null,
    workingState: live?.workingState ?? listed.workingState,
    queuedCount: 0,
    prompt: live ? live.prompt : listed.prompt,
    preview: live?.preview ?? listed.preview,
    stopping: false,
    starting: false,
    startFailure: null,
    titlePending: false,
    firstMessage: '',
    subagentType: null,
    pullRequest: getDroidPullRequest(pullRequestArtifacts),
  };
}

function waitsOnUser(session: LiveRemoteSession): boolean {
  return (
    session.promptKind !== null ||
    session.workingState === DroidWorkingState.WaitingForToolConfirmation
  );
}

/**
 * What a participant's daemon reported, as it stands once its machine
 * pauses: nothing runs on a paused machine, but a prompt still waits for the
 * user.
 */
export function asPaused(session: LiveRemoteSession): LiveRemoteSession {
  return waitsOnUser(session)
    ? session
    : { ...session, workingState: DroidWorkingState.Idle, promptKind: null };
}

/**
 * A participant on a paused machine reads idle, as {@link asPaused} reads a
 * report, unless a prompt still waits on the user.
 */
function onPausedMachine(
  droid: Droid,
  paused: ReadonlySet<string>,
  waiting: boolean
): Droid {
  return paused.has(droid.machineId) && !waiting
    ? { ...droid, workingState: DroidWorkingState.Idle, prompt: null }
    : droid;
}

/**
 * What this TUI knows of a mission's participants beyond its listing: the
 * sessions it has loaded, and what the others' daemons report.
 */
export function readMissionParticipants(
  ssm: MultiSessionStateManager,
  liveSessions: Pick<LiveRemoteSessionStore, 'getSession'>,
  {
    missionId,
    agents,
    lastHeard,
  }: Pick<MissionRosterSnapshot, 'missionId' | 'agents' | 'lastHeard'>
): Pick<MissionRosterInput, 'live' | 'remote'> {
  const live = new Map<string, MissionLiveSession>();
  const remote = new Map<string, LiveRemoteSession>();
  for (const id of [missionId, ...agents.map(({ sessionId }) => sessionId)]) {
    const session = readMissionLiveSession(ssm, id, id !== missionId);
    if (session) {
      live.set(id, session);
      continue;
    }
    const reported = liveSessions.getSession(id) ?? lastHeard.get(id);
    if (reported) remote.set(id, reported);
  }
  return { live, remote };
}

/** A participant as a droid, with the pull request records it was built from. */
interface MissionParticipant {
  droid: Droid;
  pullRequestArtifacts: readonly SessionArtifact[];
}

function buildMissionAgents({
  lead,
  agents,
  agentMachineIds,
  live,
  remote,
  previews,
  activityAt,
  machines,
}: Omit<MissionRosterInput, 'lead' | 'subagents'> & {
  lead: Pick<MissionRosterInput['lead'], 'sessionId' | 'machineId'>;
}): MissionParticipant[] {
  const paused = getPausedMachines(machines);
  const ordered = [...agents].sort(
    (left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0)
  );
  return ordered.map((entry, index) => {
    // An archived agent's daemon report and loaded session read as nothing,
    // like its listing in `shownActivity`.
    // A daemon's report is fresher than the listing.
    const reported = entry.archived ? undefined : remote.get(entry.sessionId);
    const liveSession = entry.archived ? undefined : live.get(entry.sessionId);
    const { workingState, prompt } = shownActivity(entry, {
      workingState: reported?.workingState ?? listedWorkingState(entry),
      prompt: reported ? remotePrompt(reported) : listedPrompt(entry),
    });
    const pullRequestArtifacts = participantPullRequestArtifacts(
      entry.pullRequestArtifacts,
      liveSession
    );
    const droid = missionDroid(
      {
        sessionId: entry.sessionId,
        machineId: agentMachineIds.get(entry.sessionId) ?? lead.machineId,
        joinOrdinal: index + 1,
        title: pickMissionSessionTitle(reported?.title, entry.title) ?? '',
        cwd: entry.cwd,
        // A preview read may have seen a step the listing hasn't caught up to.
        lastActivityAt: Math.max(
          entry.updatedAt ?? entry.createdAt ?? 0,
          activityAt.get(entry.sessionId) ?? 0
        ),
        workingState,
        prompt,
        pullRequestArtifacts,
        preview: previews.get(entry.sessionId) ?? EMPTY_PREVIEW,
        mission: {
          kind: MissionV2SessionKind.Agent,
          missionId: lead.sessionId,
        },
        ...(entry.archived && { archived: entry.archived }),
      },
      liveSession
    );
    // Without a report, as when the computer paused before this TUI heard
    // it, the listing's attention says whether a prompt waits.
    return {
      droid: onPausedMachine(
        droid,
        paused,
        reported ? waitsOnUser(reported) : prompt !== null
      ),
      pullRequestArtifacts,
    };
  });
}

/** The agents as droids, oldest first, each as fresh as this TUI knows it. */
export function buildMissionAgentDroids(
  input: Parameters<typeof buildMissionAgents>[0]
): Droid[] {
  return buildMissionAgents(input).map(({ droid }) => droid);
}

/**
 * A session roster's Task subagents, each under the session it pins as its
 * lead, as subagents rather than agents of a mission.
 */
export function listTaskSubagents({ lead, sections }: MissionRoster): Droid[] {
  const parentSessionId = lead.droid.sessionId;
  return sections.flatMap(({ nodes }) =>
    nodes.map(({ droid }) => ({ ...droid, parentSessionId, mission: null }))
  );
}

/**
 * Lists Task subagents under the participant that started them, replacing
 * only its `children`. The node keeps the group and prompt its activity
 * gave it, so the rows listed here, the session on screen's alone, never
 * reclassify the participant. That activity is not free of Task subagents:
 * `readMissionSessionActivity` still rolls an agent's loaded Task children
 * into its working state and prompt.
 */
function nestSubagents(
  nodes: readonly DroidNode[],
  subagents: readonly Droid[],
  unreachable: ReadonlySet<string>
): DroidNode[] {
  if (subagents.length === 0) return [...nodes];
  // The tree drops the subagents whose parent it doesn't list.
  const nested = new Map(
    buildDroidTree(
      [...nodes.map(({ droid }) => droid), ...subagents],
      unreachable
    ).map(({ droid, children }) => [droid.sessionId, children])
  );
  return nodes.map((node) => ({
    ...node,
    children: nested.get(node.droid.sessionId) ?? node.children,
  }));
}

/**
 * The lead and the agents as droid list nodes. Agents are roots grouped by
 * what they need from the user; the Ready group is not capped, since agents
 * are never closed for being idle. Task subagents nest under the lead or
 * agent that started them.
 */
export function buildMissionRoster(input: MissionRosterInput): MissionRoster {
  const { lead, live, remote, machines, subagents } = input;
  const unreachable = getUnreachableMachines(machines);
  const paused = getPausedMachines(machines);
  const remoteLead = remote.get(lead.sessionId);
  const liveLead = live.get(lead.sessionId);
  const leadPullRequestArtifacts = participantPullRequestArtifacts(
    lead.pullRequestArtifacts,
    liveLead
  );
  const leadDroid = onPausedMachine(
    missionDroid(
      {
        sessionId: lead.sessionId,
        machineId: lead.machineId,
        joinOrdinal: 0,
        title: lead.title,
        cwd: lead.cwd,
        lastActivityAt: 0,
        workingState: remoteLead?.workingState ?? DroidWorkingState.Idle,
        prompt: remoteLead ? remotePrompt(remoteLead) : null,
        pullRequestArtifacts: leadPullRequestArtifacts,
        preview: EMPTY_PREVIEW,
        mission: {
          kind: MissionV2SessionKind.Orchestrator,
          missionId: lead.sessionId,
        },
      },
      liveLead
    ),
    paused,
    remoteLead !== undefined && waitsOnUser(remoteLead)
  );
  const agents = buildMissionAgents(input);
  // The roster applies paused machines itself, so a daemon's last report
  // isn't read as stale.
  const [leadNode, ...agentNodes] = nestSubagents(
    [
      ...buildDroidTree([leadDroid], unreachable),
      ...buildDroidTree(
        agents.map(({ droid }) => droid),
        unreachable
      ),
    ],
    subagents,
    unreachable
  );
  if (!leadNode) throw new MetaError('The mission lead has no roster node');
  return {
    lead: leadNode,
    sections: groupDroidNodes(agentNodes, Number.POSITIVE_INFINITY),
    // The lead mostly touches its agents' requests, so a request shows
    // under the oldest agent that acted on it, and under the lead only when
    // none did.
    pullRequestSessions: [
      ...agents.map(({ droid, pullRequestArtifacts }) => ({
        sessionId: droid.sessionId,
        title: getDroidTitle(droid),
        pullRequestArtifacts,
      })),
      {
        sessionId: lead.sessionId,
        title: getI18n().t('common:missionRoster.lead'),
        pullRequestArtifacts: leadPullRequestArtifacts,
      },
    ],
  };
}

function sameDroidNode(left: DroidNode, right: DroidNode): boolean {
  return (
    left.droid.sessionId === right.droid.sessionId &&
    left.group === right.group &&
    left.promptFrom === right.promptFrom &&
    samePrompt(left.prompt, right.prompt) &&
    sameDroid(left.droid, right.droid) &&
    sameItems(left.children, right.children, sameDroidNode)
  );
}

/** Whether two reads of a roster render the same, so the older one can be kept. */
export function sameMissionRoster(
  left: MissionRoster,
  right: MissionRoster
): boolean {
  return (
    sameDroidNode(left.lead, right.lead) &&
    sameItems(
      left.sections,
      right.sections,
      (leftSection, rightSection) =>
        leftSection.group === rightSection.group &&
        sameItems(leftSection.nodes, rightSection.nodes, sameDroidNode)
    )
  );
}
/**
 * The agents, the session on screen included, by group, and the total the
 * roster lists. A mission's total counts its lead too, while a session's
 * counts only its subagents; the groups never count a lead. Unreachable
 * agents count as idle, and archived ones in no group: they are done.
 */
export function getMissionRosterCounts(
  roster: MissionRoster,
  { countsLead = true }: { countsLead?: boolean } = {}
): MissionRosterCounts {
  const agents = roster.sections.flatMap((section) => section.nodes);
  const counts = countDroidGroups(agents);
  return {
    total: agents.length + (countsLead ? 1 : 0),
    needsYou: counts[DroidGroup.NeedsAttention],
    working: counts[DroidGroup.Working],
    ready: counts[DroidGroup.Ready] + counts[DroidGroup.Unavailable],
  };
}

/** A message's finished tool results; a pending one's marker isn't one yet. */
function readToolResults(
  message: Readonly<FactoryDroidMessage>
): ToolResultBlock[] {
  return getToolResultBlocks(message).filter(
    (block) => !isPendingToolResultMarker(block)
  );
}

/** The agent a roster tool's call reached, or null when it failed. */
function readReachedAgent(
  use: ToolUseBlock,
  result: ToolResultBlock
): string | null {
  if (isToolResultError(result)) return null;
  if (use.name !== TOOL_LLM_ID_SPAWN_AGENT) {
    return getMissionToolReachedSessionId(use.input, result.content) ?? null;
  }
  try {
    const parsed = SpawnedAgentSchema.safeParse(
      JSON.parse(toolResultText(result.content))
    );
    return parsed.success ? parsed.data.sessionId : null;
  } catch {
    // Not the executor's JSON: no agent to name.
    return null;
  }
}

/**
 * The results of the lead's tools that change the roster (SpawnAgent,
 * SendMessage, InterruptAgent) read since `cursor`, oldest first, and where
 * to read from next. Without a cursor, or once its message is gone, as
 * compaction rewrites a transcript, it reads none and starts from the
 * newest message. `messages` run newest first.
 */
export function readRosterToolResults(
  messages: Iterable<Readonly<FactoryDroidMessage>>,
  cursor: RosterToolResultCursor | undefined
): { results: RosterToolResult[]; cursor: RosterToolResultCursor | undefined } {
  const older = messages[Symbol.iterator]();
  const newer: Readonly<FactoryDroidMessage>[] = [];
  let reachedCursor = false;
  for (let next = older.next(); !next.done; next = older.next()) {
    newer.push(next.value);
    if (!cursor || next.value.id === cursor.messageId) {
      reachedCursor = cursor !== undefined;
      break;
    }
  }
  const [newest] = newer;
  if (!newest) return { results: [], cursor };
  const nextCursor: RosterToolResultCursor = {
    messageId: newest.id,
    readResults: new Set(
      readToolResults(newest).map(({ toolUseId }) => toolUseId)
    ),
  };
  if (!cursor || !reachedCursor) return { results: [], cursor: nextCursor };
  const results = [...newer]
    .reverse()
    .flatMap(readToolResults)
    .filter(({ toolUseId }) => !cursor.readResults.has(toolUseId));
  // Each call precedes its result, often in an older message than the cursor's.
  const unmatched = new Set(results.map(({ toolUseId }) => toolUseId));
  const uses = new Map<string, ToolUseBlock>();
  const matchUses = (message: Readonly<FactoryDroidMessage>) => {
    for (const block of message.content) {
      if (
        block.type === MessageContentBlockType.ToolUse &&
        unmatched.delete(block.id)
      ) {
        uses.set(block.id, block);
      }
    }
  };
  for (const message of newer) matchUses(message);
  for (
    let next = older.next();
    unmatched.size > 0 && !next.done;
    next = older.next()
  ) {
    matchUses(next.value);
  }
  return {
    results: results.flatMap((result) => {
      const use = uses.get(result.toolUseId);
      if (!use || !ROSTER_CHANGING_TOOLS.has(use.name)) return [];
      return [
        {
          sessionId: readReachedAgent(use, result),
          started: use.name === TOOL_LLM_ID_SPAWN_AGENT,
        },
      ];
    }),
    cursor: nextCursor,
  };
}

/**
 * "agent · <mission>" by session id, for the listed Missions 2.0 agents.
 * `unlistedLeadTitles` names, by mission id, leads the listing lacks.
 */
export function getMissionAgentLabels(
  sessions: readonly ListedMissionV2Session[],
  unlistedLeadTitles: ReadonlyMap<string, string> = new Map()
): Map<string, string> {
  const t = getI18n().t;
  const leadTitles = new Map(
    sessions.map(({ entry }) => [entry.sessionId, entry.title])
  );
  const labels = new Map<string, string>();
  for (const { identity, entry } of sessions) {
    if (identity?.kind !== MissionV2SessionKind.Agent) continue;
    labels.set(
      entry.sessionId,
      t('common:sessions.agentLabel', {
        mission:
          leadTitles.get(identity.missionId) ??
          unlistedLeadTitles.get(identity.missionId) ??
          t('common:missionRoster.lead'),
      })
    );
  }
  return labels;
}
