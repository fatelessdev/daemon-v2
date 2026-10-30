import { BackendRoute } from '@factory/common/api/backend';
import {
  DroidExecutionStatus,
  MissionAgentAttentionKind,
  MissionV2SessionKind,
} from '@factory/common/session';
import { isOneEditApart } from '@factory/droid-core/tools/definitions/cli/script';
import { DroidWorkingState } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { withTimeout } from '@factory/utils/function';
import { promisePool } from '@factory/utils/promise';
import {
  getMissionV2SessionTagMetadata,
  getMissionV2SessionTagPointer,
  hasMissionV2SessionTag,
  rollUpChildWorkingState,
} from '@factory/utils/session';

import { listChildSessions } from '@/api/missions';
import { listBackendSessionPage, readBackendSession } from '@/api/sessions';
import type { BackendSessionRow } from '@/api/types';
import { getRemoteComputerDaemonService } from '@/services/daemon/RemoteComputerDaemonService';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import type { DelegationCore } from '@/services/delegation/DelegationCore';
import {
  getPullRequestArtifacts,
  logRemoteCall,
} from '@/services/droids-view/droidState';
import {
  RemoteCallSource,
  RemoteCallTarget,
} from '@/services/droids-view/enums';
import { MachineKind } from '@/services/machines/enums';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import type { MachineEntry } from '@/services/machines/types';
import { createRemoteMachineResolver } from '@/services/machines/utils';
import {
  MISSION_AGENT_READ_CONCURRENCY,
  MISSION_AGENT_SETTINGS_READ_TIMEOUT_MS,
  MISSION_AGENT_SETTINGS_RETRY_MS,
  MISSION_AGENT_SETTINGS_REUSE_MS,
} from '@/services/mission-v2/constants';
import {
  MissionRosterCallReason,
  MissionStorageMode,
} from '@/services/mission-v2/enums';
import { MissionTargetError } from '@/services/mission-v2/errors';
import {
  getMissionComputer,
  getMissionLocalComputerId,
} from '@/services/mission-v2/machines';
import {
  canListMissionSessionsElsewhere,
  getMissionStorageMode,
} from '@/services/mission-v2/mode';
import { missionAgentAttentionKind } from '@/services/mission-v2/session';
import type {
  ListedMissionV2Session,
  MissionAgentRosterEntry,
  MissionAgentTarget,
  MissionLeadListing,
  MissionRosterListing,
  MissionV2SessionsController,
  RemoteMissionV2Leads,
  ResolveMissionAgentTargetParams,
} from '@/services/mission-v2/types';
import { getSessionService } from '@/services/SessionService';
import { getTaskInvocationByChildSessionId } from '@/services/task-invocations/taskInvocationStore';

import type { Computer } from '@factory/common/api/v0/computers';
import type {
  MissionV2AgentModelSettings,
  MissionV2SessionTagMetadata,
} from '@factory/common/session';
import type { DaemonSessionController } from '@factory/daemon-sdk';
import type {
  DaemonAvailableSessionInfo,
  DaemonListAvailableSessionsRequestParams,
  DaemonOpenedSessionInfo,
} from '@factory/droid-sdk-core/protocol/daemon';

/** The daemon's largest session page. */
const DAEMON_SESSION_PAGE_SIZE = 100;

/**
 * Every session a daemon lists for `params`, following its cursors so the
 * result is not capped at one page. `machineId` names a remote daemon in the
 * error for a bad cursor.
 */
export async function listAllAvailableSessions(
  controller: Pick<DaemonSessionController, 'listAvailableSessions'>,
  params: Omit<DaemonListAvailableSessionsRequestParams, 'limit' | 'endBefore'>,
  { machineId }: { machineId?: string } = {}
): Promise<DaemonAvailableSessionInfo[]> {
  const sessions: DaemonAvailableSessionInfo[] = [];
  let endBefore: number | undefined;
  for (;;) {
    const page = await controller.listAvailableSessions({
      ...params,
      limit: DAEMON_SESSION_PAGE_SIZE,
      ...(endBefore === undefined ? {} : { endBefore }),
    });
    sessions.push(...page.sessions);
    if (!page.hasMore) return sessions;
    if (
      page.nextCursor === undefined ||
      (endBefore !== undefined && page.nextCursor >= endBefore)
    ) {
      throw new MetaError('The daemon returned an invalid session cursor', {
        ...(machineId !== undefined && { machineId }),
      });
    }
    endBefore = page.nextCursor;
  }
}

/**
 * The session whose subagent an opened session is, if any. A resumed Task
 * keeps its creator's lineage, so the agent whose invocation runs it now
 * gets the credit.
 */
export function getOpenedSessionParentId(
  session: Pick<DaemonOpenedSessionInfo, 'sessionId' | 'callingSessionId'>
): string | undefined {
  if (session.callingSessionId === undefined) return undefined;
  return (
    getTaskInvocationByChildSessionId(session.sessionId)?.parentSessionId ??
    session.callingSessionId
  );
}

/**
 * Every Missions 2.0 session a daemon knows, with its listed state: this
 * machine's, or another machine's through `remoteController`.
 */
export async function listDaemonMissionV2Sessions(
  remoteController?: MissionV2SessionsController
): Promise<ListedMissionV2Session[]> {
  const controller =
    remoteController ??
    (await getTuiDaemonAdapter().ensureConnectedAndGetController());
  const sessions = new Map<
    string,
    DaemonAvailableSessionInfo &
      Partial<
        Pick<
          DaemonOpenedSessionInfo,
          | 'workingState'
          | 'pendingPermissionRequestCount'
          | 'pendingAskUserRequestCount'
        >
      >
  >();
  // Only Missions 2.0 sessions carry the tag the roster keys on, so the
  // daemon pages those alone instead of every session on disk.
  for (const session of await listAllAvailableSessions(controller, {
    includeArchived: true,
    filter: { missionSessions: true, missionVersion: 'v2' },
  })) {
    sessions.set(session.sessionId, session);
  }

  // Both views come from the same daemon. Live state supersedes disk metadata,
  // an archived session's included: one archived with `force` can still run.
  const live = new Set<string>();
  // An agent whose own turn ended still works while a direct Task child runs.
  const childWorkingStates = new Map<string, DroidWorkingState[]>();
  for (const session of await controller.listOpenedSessions({
    includeArchived: true,
  })) {
    live.add(session.sessionId);
    const parentSessionId = getOpenedSessionParentId(session);
    if (parentSessionId !== undefined) {
      const states = childWorkingStates.get(parentSessionId) ?? [];
      states.push(session.workingState);
      childWorkingStates.set(parentSessionId, states);
    }
    sessions.set(session.sessionId, {
      ...sessions.get(session.sessionId),
      ...session,
    });
  }

  return Array.from(sessions.values()).flatMap((session) => {
    if (!hasMissionV2SessionTag(session.tags)) return [];
    const identity = getMissionV2SessionTagMetadata(session.tags);
    // A closed agent's children may outlive it, but they no longer make it
    // work. A lead's children are its mission agents, which report their own
    // state, so only an agent rolls its children up.
    const children =
      identity?.kind === MissionV2SessionKind.Agent &&
      live.has(session.sessionId)
        ? (childWorkingStates.get(session.sessionId) ?? [])
        : [];
    const workingState = rollUpChildWorkingState(
      session.workingState,
      children
    );
    const childAwaitsPermission = children.includes(
      DroidWorkingState.WaitingForToolConfirmation
    );
    const askUserRequests = session.pendingAskUserRequestCount ?? 0;
    // A daemon that predates the counts omits both; its session parked in
    // WaitingForToolConfirmation with no counted question is read as the
    // permission prompt it was before the counts existed. A current daemon
    // reports zero, so a wait it does not count is not read as a permission.
    const permissionRequests =
      session.pendingPermissionRequestCount ??
      (session.workingState === DroidWorkingState.WaitingForToolConfirmation &&
      askUserRequests === 0
        ? 1
        : 0);
    // The daemon counts the prompts it holds for a session whether or not it
    // has the session open: a prompt restored from the previous daemon's
    // snapshot waits on the user before any worker is attached. Only a daemon
    // that predates the counts leaves an unopened agent's prompts unknown.
    const promptsKnown =
      live.has(session.sessionId) ||
      session.pendingPermissionRequestCount !== undefined ||
      session.pendingAskUserRequestCount !== undefined;
    return [
      {
        identity,
        archived: session.archivedAt !== undefined,
        open: live.has(session.sessionId),
        entry: {
          sessionId: session.sessionId,
          title: session.title?.trim() || null,
          computerId: null,
          pullRequestArtifacts: getPullRequestArtifacts(session.artifacts),
          cwd: session.cwd ?? null,
          status:
            workingState === undefined
              ? null
              : workingState === DroidWorkingState.Idle
                ? DroidExecutionStatus.Idle
                : DroidExecutionStatus.Running,
          // A child's permission wait outranks the agent's own question.
          waitingOn: childAwaitsPermission
            ? MissionAgentAttentionKind.Permission
            : promptsKnown
              ? missionAgentAttentionKind({
                  permissionRequests,
                  askUserRequests,
                })
              : 'unknown',
          createdAt:
            session.createdAt === undefined ? null : session.createdAt * 1_000,
          updatedAt: session.updatedAt * 1_000,
          ...(session.archivedAt !== undefined && { archived: true as const }),
        },
      },
    ];
  });
}

/**
 * The other machine a Missions 2.0 session's backend row runs on: the
 * inventory's computer for its host, as a row may carry only a host id, else
 * its recorded computer, which may be unlisted like a mission agent's.
 * Undefined for a session on this machine, including a row from this host
 * that still names a computer this machine was registered as before.
 */
function buildMissionMachineResolver(
  machines: readonly MachineEntry[],
  localComputerId: string | undefined
): (row: BackendSessionRow) => string | undefined {
  const localHostId = machines.find(
    ({ kind }) => kind === MachineKind.ThisMachine
  )?.computer?.hostId;
  const resolveListed = createRemoteMachineResolver(machines);
  return (row) => {
    if (row.hostId && row.hostId === localHostId) return undefined;
    const machineId = resolveListed(row) ?? row.computerId ?? undefined;
    return machineId === localComputerId ? undefined : machineId;
  };
}

export async function createMissionMachineResolver(): Promise<
  (row: BackendSessionRow) => string | undefined
> {
  const inventory = getMachineInventory();
  const [localComputerId] = await Promise.all([
    getMissionLocalComputerId(),
    inventory.ensureLoaded(),
  ]);
  return buildMissionMachineResolver(
    inventory.getState().machines,
    localComputerId
  );
}

interface BackendMissionV2LeadRow {
  row: BackendSessionRow;
  missionId: string;
}

/** Pages the backend's leads until `isDone` holds for those so far, or to the end. */
async function pageBackendMissionV2LeadRows(
  isDone: (leads: readonly BackendMissionV2LeadRow[]) => boolean
): Promise<BackendMissionV2LeadRow[]> {
  const leads: BackendMissionV2LeadRow[] = [];
  for (let cursor: string | null = null; ;) {
    const page = await listBackendSessionPage({ cursor, missionV2: true });
    for (const row of page.rows) {
      const pointer = getMissionV2SessionTagPointer(row.tags);
      if (
        pointer?.kind === MissionV2SessionKind.Orchestrator &&
        row.archivedAt === undefined
      ) {
        leads.push({ row, missionId: pointer.missionId });
      }
    }
    if (!page.nextCursor || isDone(leads)) return leads;
    cursor = page.nextCursor;
  }
}

let leadRowsInFlight: Promise<readonly BackendMissionV2LeadRow[]> | undefined;

/**
 * The unarchived Missions 2.0 leads among the backend's rows, newest first,
 * with their missions. A caller that starts while a full listing pages shares
 * it. Given `isDone`, a new listing stops at the first page after which the
 * leads so far satisfy it, and isn't shared, as it may be partial.
 */
function listBackendMissionV2LeadRows(
  isDone?: (leads: readonly BackendMissionV2LeadRow[]) => boolean
): Promise<readonly BackendMissionV2LeadRow[]> {
  if (leadRowsInFlight) return leadRowsInFlight;
  if (isDone) return pageBackendMissionV2LeadRows(isDone);
  leadRowsInFlight = pageBackendMissionV2LeadRows(() => false).finally(() => {
    leadRowsInFlight = undefined;
  });
  return leadRowsInFlight;
}

/**
 * What a backend row's session waits on. Nothing can be pending once the turn
 * ended, whatever a late row says.
 */
function backendWaitingOn(
  status: DroidExecutionStatus | null,
  attention: { kind?: MissionAgentAttentionKind } | null | undefined
): MissionAgentAttentionKind | null {
  return status === DroidExecutionStatus.Idle
    ? null
    : (attention?.kind ?? null);
}

function toRemoteMissionV2Leads(
  leads: readonly BackendMissionV2LeadRow[],
  resolveMachine: (row: BackendSessionRow) => string | undefined
): ListedMissionV2Session[] {
  return leads.flatMap(({ row, missionId }) => {
    const computerId = resolveMachine(row);
    if (!computerId) return [];
    const status = row.droidStatus ?? null;
    return [
      {
        identity: getMissionV2SessionTagMetadata(row.tags) ?? {
          kind: MissionV2SessionKind.Orchestrator,
          missionId,
        },
        archived: false,
        entry: {
          sessionId: row.id,
          title: row.title?.trim() || null,
          computerId,
          pullRequestArtifacts: getPullRequestArtifacts(row.artifacts),
          cwd: row.originalWorkingDirectory ?? null,
          status,
          waitingOn: backendWaitingOn(status, row.attention),
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        },
      },
    ];
  });
}

/**
 * Missions 2.0 leads on other machines, newest first, as Cloud Sync recorded
 * them. The local daemon lists only this machine's sessions. Follows every
 * page, as the local listing is uncapped. Doesn't wait for the computer list:
 * until it loads, a lead is placed by its recorded computer alone, which
 * leaves out one known only by its host; `placed` lists them all once it
 * has loaded.
 */
export async function listRemoteMissionV2Leads(): Promise<RemoteMissionV2Leads> {
  const inventory = getMachineInventory();
  const inventoryLoad = inventory.ensureLoaded();
  const [localComputerId, rows] = await Promise.all([
    getMissionLocalComputerId(),
    listBackendMissionV2LeadRows(),
  ]);
  const place = () =>
    toRemoteMissionV2Leads(
      rows,
      buildMissionMachineResolver(
        inventory.getState().machines,
        localComputerId
      )
    );
  const leads = place();
  return inventory.isLoaded()
    ? { leads }
    : { leads, placed: inventoryLoad.then(place) };
}

/**
 * Which of these Missions 2.0 leads the backend has archived. A daemon knows
 * only the archives made through it, so a lead archived from the desktop or
 * web app still lists there. Reads the archived list, as reading each session
 * would download its messages. The list runs newest update first, so it stops
 * at the oldest lead's creation, which none of them were updated before, or
 * once every lead is found. Hosted ignores the mission filter, so an old lead
 * pages through every archived session since it began; callers read this
 * after the list is on screen.
 */
export async function readBackendArchivedSessionIds(
  leads: readonly Pick<MissionAgentRosterEntry, 'sessionId' | 'createdAt'>[]
): Promise<ReadonlySet<string>> {
  const pending = new Set(leads.map(({ sessionId }) => sessionId));
  const archived = new Set<string>();
  const oldestCreatedAt = Math.min(
    ...leads.map(({ createdAt }) => createdAt ?? 0)
  );
  let cursor: string | null = null;
  while (pending.size > 0) {
    const { rows, nextCursor } = await listBackendSessionPage({
      cursor,
      missionV2: true,
      archived: true,
    });
    for (const { id } of rows) {
      if (pending.delete(id)) archived.add(id);
    }
    const oldestRow = rows.at(-1);
    if (!nextCursor || (oldestRow && oldestRow.updatedAt < oldestCreatedAt)) {
      break;
    }
    cursor = nextCursor;
  }
  return archived;
}

/**
 * The computer a Missions 2.0 session on another machine runs on, a lead or
 * an agent, as Cloud Sync recorded it. Null for a session outside Missions
 * 2.0, one on this machine, or one the backend doesn't have.
 */
export async function locateRemoteMissionV2Session(
  sessionId: string
): Promise<string | null> {
  const [row, resolveMachine] = await Promise.all([
    readBackendSession(sessionId),
    createMissionMachineResolver(),
  ]);
  if (!row?.tags || !hasMissionV2SessionTag(row.tags)) return null;
  return resolveMachine(row) ?? null;
}

/**
 * The titles Cloud Sync recorded for the leads of the listed agents'
 * missions that the listing lacks, such as a lead running on another
 * machine, by mission id. They come from the backend's lead listing, paged
 * only until every lead is found; only a lead it leaves out, such as an
 * archived one, is read on its own, as that read downloads every message. A
 * lead the backend can't read is left out.
 */
export async function readUnlistedMissionLeadTitles(
  sessions: readonly ListedMissionV2Session[]
): Promise<ReadonlyMap<string, string>> {
  const listed = new Set(sessions.map(({ entry }) => entry.sessionId));
  const missionIds = new Set(
    sessions.flatMap(({ identity }) =>
      identity?.kind === MissionV2SessionKind.Agent &&
      !listed.has(identity.missionId)
        ? [identity.missionId]
        : []
    )
  );
  const titles = new Map<string, string>();
  if (missionIds.size === 0) return titles;
  const unlisted = new Set(missionIds);
  const foundAll = (leads: readonly BackendMissionV2LeadRow[]) => {
    const found = new Set(leads.map(({ missionId }) => missionId));
    return Array.from(missionIds).every((missionId) => found.has(missionId));
  };
  try {
    for (const { row, missionId } of await listBackendMissionV2LeadRows(
      foundAll
    )) {
      if (!unlisted.delete(missionId)) continue;
      const title = row.title?.trim();
      if (title) titles.set(missionId, title);
    }
  } catch (error) {
    logWarn('[missions] Could not list mission leads', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
  }
  await Promise.all(
    Array.from(unlisted, async (missionId) => {
      try {
        const title = (await readBackendSession(missionId))?.title?.trim();
        if (title) titles.set(missionId, title);
      } catch (error) {
        logWarn('[missions] Could not read a mission lead on another machine', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      }
    })
  );
  return titles;
}

/** The Missions 2.0 sessions on `machineId`'s daemon, this machine's without one. */
async function listMachineMissionSessions(
  machineId: string | undefined
): Promise<ListedMissionV2Session[]> {
  const controller = machineId
    ? await getTuiDaemonAdapter().controllerForMachine(machineId)
    : undefined;
  return await listDaemonMissionV2Sessions(controller);
}

/**
 * Each orchestrator computer's record, kept to dial it again without a
 * lookup until a read of that computer fails.
 */
const remoteMissionLeadComputers = new Map<string, Computer>();

async function getMissionLeadComputer(computerId: string): Promise<Computer> {
  const known = remoteMissionLeadComputers.get(computerId);
  if (known) return known;
  const computer = await getMissionComputer(computerId);
  remoteMissionLeadComputers.set(computerId, computer);
  return computer;
}

/**
 * A mission lead's identity as the daemon of its computer lists it: among the
 * sessions it has open, else from its saved ones, read only until the lead.
 */
async function listRemoteMissionLeadIdentity(
  computerId: string,
  missionId: string,
  connected: DaemonSessionController | null
): Promise<MissionV2SessionTagMetadata | undefined> {
  const controller =
    connected ??
    (await getRemoteComputerDaemonService().connectComputerForView(
      await getMissionLeadComputer(computerId),
      { wake: false, passive: true, forceFresh: false }
    ));
  const opened = (await controller.listOpenedSessions()).find(
    (session) => session.sessionId === missionId
  );
  if (opened) return getMissionV2SessionTagMetadata(opened.tags);
  let endBefore: number | undefined;
  for (;;) {
    const page = await controller.listAvailableSessions({
      includeArchived: true,
      filter: { missionSessions: true, missionVersion: 'v2' },
      limit: DAEMON_SESSION_PAGE_SIZE,
      ...(endBefore === undefined ? {} : { endBefore }),
    });
    const lead = page.sessions.find(
      (session) => session.sessionId === missionId
    );
    if (lead) return getMissionV2SessionTagMetadata(lead.tags);
    if (
      !page.hasMore ||
      page.nextCursor === undefined ||
      (endBefore !== undefined && page.nextCursor >= endBefore)
    ) {
      return undefined;
    }
    endBefore = page.nextCursor;
  }
}

/** When each orchestrator computer may be read again after a failed read. */
const remoteMissionLeadRetryAt = new Map<string, number>();

/** Each mission lead's identity as last read from its computer, and when. */
const remoteMissionLeadReads = new Map<
  string,
  { identity: MissionV2SessionTagMetadata | undefined; readAt: number }
>();

/**
 * A mission lead's identity from the daemon of its computer, within
 * {@link MISSION_AGENT_SETTINGS_READ_TIMEOUT_MS}. Without a connection open
 * to that computer, a read from the last
 * {@link MISSION_AGENT_SETTINGS_REUSE_MS} is reused unless `fresh`, so
 * these reads don't keep it awake. Undefined, without dialing, while a
 * recent read of that computer failed.
 */
async function readRemoteMissionLeadIdentity(
  computerId: string,
  missionId: string,
  fresh: boolean
): Promise<MissionV2SessionTagMetadata | undefined> {
  const connected =
    getRemoteComputerDaemonService().getConnectedControllerForMachineId(
      computerId
    );
  const readKey = `${computerId}/${missionId}`;
  const lastRead = remoteMissionLeadReads.get(readKey);
  if (
    !fresh &&
    !connected &&
    lastRead &&
    Date.now() - lastRead.readAt < MISSION_AGENT_SETTINGS_REUSE_MS
  ) {
    return lastRead.identity;
  }
  if ((remoteMissionLeadRetryAt.get(computerId) ?? 0) > Date.now()) {
    return undefined;
  }
  try {
    const identity = await withTimeout(
      listRemoteMissionLeadIdentity(computerId, missionId, connected),
      MISSION_AGENT_SETTINGS_READ_TIMEOUT_MS
    );
    remoteMissionLeadRetryAt.delete(computerId);
    remoteMissionLeadReads.set(readKey, { identity, readAt: Date.now() });
    return identity;
  } catch (error) {
    remoteMissionLeadComputers.delete(computerId);
    remoteMissionLeadRetryAt.set(
      computerId,
      Date.now() + MISSION_AGENT_SETTINGS_RETRY_MS
    );
    throw error;
  }
}

/**
 * The agent model and effort an agent's mission names now, from its
 * orchestrator's tag where the orchestrator runs, without loading it: this
 * machine's saved copy, or the listing of the orchestrator's daemon, dialed
 * without waking a paused computer, reused for a while unless `fresh`, and
 * skipped for a while after that machine couldn't be read. Undefined when the
 * orchestrator's identity can't be read there.
 */
export async function readMissionAgentModelSettings(
  identity: MissionV2SessionTagMetadata,
  { fresh = false }: { fresh?: boolean } = {}
): Promise<MissionV2AgentModelSettings | undefined> {
  if (identity.kind !== MissionV2SessionKind.Agent) return undefined;
  const { missionId, orchestratorComputerId } = identity;
  const orchestrator =
    orchestratorComputerId &&
    orchestratorComputerId !== (await getMissionLocalComputerId())
      ? await readRemoteMissionLeadIdentity(
          orchestratorComputerId,
          missionId,
          fresh
        )
      : getMissionV2SessionTagMetadata(
          getSessionService().readSavedSessionTagsById(missionId)
        );
  return orchestrator?.kind === MissionV2SessionKind.Orchestrator &&
    orchestrator.missionId === missionId
    ? {
        agentModel: orchestrator.agentModel,
        agentReasoningEffort: orchestrator.agentReasoningEffort,
      }
    : undefined;
}

function getMissionAgents(
  sessions: readonly ListedMissionV2Session[],
  missionId: string
): MissionAgentRosterEntry[] {
  return sessions.flatMap(({ identity, entry }) =>
    identity?.kind === MissionV2SessionKind.Agent &&
    identity.missionId === missionId
      ? [entry]
      : []
  );
}

/**
 * Exactly one source per mode; multi-machine sync-off discovery is best
 * effort. A `registered` lead's agents come from the backend whatever its
 * tags say: its registration leaves out the machines that would name the
 * mission multi-machine.
 */
export async function listMissionAgentTargets(
  identity: MissionV2SessionTagMetadata,
  options: { requireCompleteRoster?: boolean; registered?: boolean } = {}
): Promise<MissionAgentRosterEntry[]> {
  const mode = getMissionStorageMode(identity);
  if (mode === MissionStorageMode.SyncOffSingleMachine && !options.registered) {
    return getMissionAgents(
      await listDaemonMissionV2Sessions(),
      identity.missionId
    );
  }
  try {
    return (
      await listChildSessions(identity.missionId, {
        includeAttention: true,
        includeArtifacts: true,
      })
    )
      .filter((child) => {
        // Children include Task subagents; only this mission's agents belong in the roster.
        const pointer = getMissionV2SessionTagPointer(child.tags);
        return (
          pointer?.kind === MissionV2SessionKind.Agent &&
          pointer.missionId === identity.missionId
        );
      })
      .map((agent) => ({
        sessionId: agent.sessionId,
        title: agent.title.trim() || null,
        // Keep the routing key even if the computer record is gone; null routes locally.
        computerId: agent.computerId,
        pullRequestArtifacts: getPullRequestArtifacts(agent.artifacts),
        cwd: null,
        status: agent.status,
        waitingOn: backendWaitingOn(agent.status, agent.attention),
        createdAt: agent.createdAt,
        updatedAt: agent.updatedAt,
      }));
  } catch (error) {
    if (
      mode !== MissionStorageMode.SyncOffMultiMachine ||
      options.requireCompleteRoster
    )
      throw error;
    logWarn('Mission agent discovery is unavailable', {
      missionId: identity.missionId,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return [];
  }
}

/**
 * Agents' folders as the backend recorded them. A session's folder never
 * changes, so each is read once.
 */
const backendAgentCwds = new Map<string, string>();

/**
 * The mission's lead as the backend recorded it, for a roster whose listing
 * doesn't report the lead. The backend's session read returns every message,
 * so a long lead's can take far longer than the listing. Null when the read
 * fails; never rejects.
 */
export async function readMissionLead(
  missionId: string
): Promise<MissionLeadListing | null> {
  try {
    const row = await readBackendSession(missionId);
    return row
      ? {
          title: row.title?.trim() || null,
          cwd: row.originalWorkingDirectory ?? null,
          pullRequestArtifacts: getPullRequestArtifacts(row.artifacts),
        }
      : null;
  } catch (error) {
    logWarn('[MissionRoster] Could not read the mission lead', {
      missionId,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return null;
  }
}

function withKnownCwd(agent: MissionAgentRosterEntry): MissionAgentRosterEntry {
  if (agent.cwd !== null) return agent;
  const known = backendAgentCwds.get(agent.sessionId);
  return known === undefined ? agent : { ...agent, cwd: known };
}

async function readBackendAgentCwd(sessionId: string): Promise<string | null> {
  logRemoteCall({
    source: RemoteCallSource.MissionRoster,
    target: RemoteCallTarget.Backend,
    method: BackendRoute.GetSession,
    reason: MissionRosterCallReason.Folder,
  });
  try {
    const cwd = (await readBackendSession(sessionId))?.originalWorkingDirectory;
    if (!cwd) return null;
    backendAgentCwds.set(sessionId, cwd);
    return cwd;
  } catch (error) {
    logWarn("[MissionRoster] Could not read a mission agent's folder", {
      sessionId,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return null;
  }
}

/**
 * The folders of listed agents that have none, by session id, as the backend
 * recorded them; never rejects.
 */
export async function readMissionAgentCwds(
  agents: readonly MissionAgentRosterEntry[]
): Promise<ReadonlyMap<string, string>> {
  const cwds = new Map<string, string>();
  if (!canListMissionSessionsElsewhere()) return cwds;
  await promisePool(
    agents
      .filter((agent) => agent.cwd === null)
      .map(({ sessionId }) => async () => {
        const cwd =
          backendAgentCwds.get(sessionId) ??
          (await readBackendAgentCwd(sessionId));
        if (cwd) cwds.set(sessionId, cwd);
      }),
    MISSION_AGENT_READ_CONCURRENCY,
    { throwErrors: false }
  );
  return cwds;
}

function getListedMissionRoster(
  sessions: readonly ListedMissionV2Session[],
  missionId: string
): MissionRosterListing {
  const lead = sessions.find(
    ({ entry }) => entry.sessionId === missionId
  )?.entry;
  return {
    lead: lead
      ? {
          title: lead.title,
          cwd: lead.cwd,
          pullRequestArtifacts: lead.pullRequestArtifacts,
        }
      : null,
    agents: getMissionAgents(sessions, missionId),
  };
}

/**
 * The mission as this machine's daemon lists it: its lead and the agents
 * running here, if any. Answers well before a backend listing.
 */
export async function listLocalMissionRoster(
  identity: MissionV2SessionTagMetadata
): Promise<MissionRosterListing> {
  return getListedMissionRoster(
    await listDaemonMissionV2Sessions(),
    identity.missionId
  );
}

/**
 * The mission's roster as listed, without loading any of its sessions: every
 * agent, and the lead's title and folder where the listing itself reports
 * them, as a daemon's does. Where the backend lists the agents, read the
 * lead with {@link readMissionLead}. The backend's agent listing reports no
 * folders; agents carry the ones `readMissionAgentCwds` already read. An
 * empty roster means no agents.
 */
export async function listMissionRoster(
  identity: MissionV2SessionTagMetadata,
  { machineId }: { machineId?: string } = {}
): Promise<MissionRosterListing> {
  if (
    getMissionStorageMode(identity) === MissionStorageMode.SyncOffSingleMachine
  ) {
    return getListedMissionRoster(
      await listMachineMissionSessions(machineId),
      identity.missionId
    );
  }
  const agents = await listMissionAgentTargets(identity, {
    requireCompleteRoster: true,
  });
  return { lead: null, agents: agents.map(withKnownCwd) };
}

/**
 * The ids among `candidates` that `requested` may name: the id itself, else
 * those it begins, else those one edit away, since models often shorten or
 * slightly mistype an opaque id. One match names a session; several are
 * ambiguous.
 */
export function matchMissionSessionIds(
  requested: string,
  candidates: readonly string[]
): string[] {
  const ids = [...new Set(candidates)];
  if (!requested || ids.includes(requested)) {
    return ids.filter((id) => id === requested);
  }
  const prefixed = ids.filter((id) => id.startsWith(requested));
  return prefixed.length > 0
    ? prefixed
    : ids.filter((id) => isOneEditApart(requested, id));
}

/**
 * The mission session `sessionId` names among the orchestrator and the
 * roster's agents, as {@link matchMissionSessionIds} matches it. `agent` is
 * its roster entry, null for the orchestrator.
 */
export async function findMissionSession(
  identity: MissionV2SessionTagMetadata,
  sessionId: string
): Promise<{ sessionId: string; agent: MissionAgentRosterEntry | null }> {
  if (sessionId === identity.missionId) return { sessionId, agent: null };
  // A lookup failure is not proof that an agent is gone, so a best-effort
  // empty roster must not be mistaken for "no such agent".
  const agents = await listMissionAgentTargets(identity, {
    requireCompleteRoster: true,
  });
  const matches = matchMissionSessionIds(sessionId, [
    identity.missionId,
    ...agents.map((candidate) => candidate.sessionId),
  ]);
  const [only] = matches;
  if (matches.length === 1 && only === identity.missionId) {
    return { sessionId: only, agent: null };
  }
  const agent =
    matches.length === 1
      ? agents.find((candidate) => candidate.sessionId === only)
      : undefined;
  if (!agent) {
    throw new MissionTargetError(
      'agent',
      agents.map((candidate) =>
        candidate.title
          ? `${candidate.sessionId} (${candidate.title})`
          : candidate.sessionId
      ),
      { ambiguous: matches.length > 1 }
    );
  }
  return { sessionId: agent.sessionId, agent };
}

/** Resolves only mission members; agents can address their own orchestrator only. */
export async function resolveMissionAgentTarget({
  identity,
  sessionId,
}: ResolveMissionAgentTargetParams): Promise<MissionAgentTarget> {
  if (identity.kind === MissionV2SessionKind.Agent) {
    if (matchMissionSessionIds(sessionId, [identity.missionId]).length === 0) {
      throw new MetaError(
        'Workstream agents may only send messages to the orchestrator',
        {
          missionId: identity.missionId,
          reason: 'agent_recipient_not_orchestrator',
        }
      );
    }
    return {
      sessionId: identity.missionId,
      computerId: identity.orchestratorComputerId ?? null,
    };
  }
  const { sessionId: resolved, agent } = await findMissionSession(
    identity,
    sessionId
  );
  return { sessionId: resolved, computerId: agent?.computerId ?? null };
}

/**
 * A mission session as the daemon `core` reaches lists it: its live state,
 * its archive and its title as last renamed there. Undefined when that
 * daemon doesn't list it.
 */
export async function readDaemonMissionV2Session(
  core: DelegationCore,
  sessionId: string
): Promise<ListedMissionV2Session | undefined> {
  return (
    await core.withController((controller) =>
      listDaemonMissionV2Sessions(controller)
    )
  ).find(({ entry }) => entry.sessionId === sessionId);
}
