import { once } from 'lodash-es';

import { BackendRoute } from '@factory/common/api/backend';
import {
  DroidExecutionStatus,
  MissionAgentArchive,
  MissionAgentAttentionKind,
  MissionV2SessionKind,
} from '@factory/common/session';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import {
  decodeDisplayState,
  DroidWorkingState,
  type DroidDisplayState,
} from '@factory/droid-sdk-core/protocol/droid';
import { isMissionV2Lead } from '@factory/droid-sdk-core/protocol/session';
import { logWarn } from '@factory/logging';
import { isFetchErrorWithStatus, MetaError } from '@factory/logging/errors';
import { withTimeout } from '@factory/utils/function';
import {
  getMissionAgentMachineLabel,
  getMissionAgentTemplateId,
  matchMissionSessionIds,
} from '@factory/utils/mission';
import { promisePool } from '@factory/utils/promise';
import {
  getMissionV2SessionTagMetadata,
  getMissionV2SessionTagPointer,
  hasMissionV2SessionTag,
  rollUpChildWorkingState,
} from '@factory/utils/session';

import { isComputerListAvailable } from '@/api/computer';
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
import { getMachineInventory } from '@/services/machines/MachineInventory';
import type { LocalMachineIdentity } from '@/services/machines/types';
import {
  createSessionMachineResolver,
  getLocalMachineIdentity,
  isRowOnAnotherMachine,
} from '@/services/machines/utils';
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
import {
  MissionRosterListingError,
  MissionTargetError,
} from '@/services/mission-v2/errors';
import {
  getMissionComputer,
  getMissionLocalComputerId,
} from '@/services/mission-v2/machines';
import {
  canListMissionSessionsElsewhere,
  findMissionLead,
  getMissionStorageMode,
} from '@/services/mission-v2/mode';
import {
  getMissionLeadMachineId,
  getMissionMachineId,
} from '@/services/mission-v2/roster';
import { missionAgentAttentionKind } from '@/services/mission-v2/session';
import type {
  ListedMissionV2Session,
  MissionAgentRosterEntry,
  MissionAgentTarget,
  MissionLeadListing,
  ListedMissionRoster,
  MissionRosterFallback,
  MissionRosterListing,
  MissionV2SessionsController,
  RemoteMissionV2Leads,
  ResolveMissionAgentTargetParams,
} from '@/services/mission-v2/types';
import { getSessionService } from '@/services/SessionService';
import { getTaskInvocationByChildSessionId } from '@/services/task-invocations/taskInvocationStore';

import type { Computer } from '@factory/common/api/v0/computers';
import type { ChildSession } from '@factory/common/api/v0/sessions';
import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type { DaemonSessionController } from '@factory/daemon-sdk';
import type {
  DaemonAvailableSessionInfo,
  DaemonListAvailableSessionsRequestParams,
  DaemonOpenedSessionInfo,
} from '@factory/droid-sdk-core/protocol/daemon';
import type {
  MissionV2AgentModelSettings,
  MissionV2LeadTagMetadata,
} from '@factory/droid-sdk-core/protocol/session';

/** The daemon's largest session page. */
const DAEMON_SESSION_PAGE_SIZE = 100;

/**
 * Every session a daemon lists for `params`, following its cursors so the
 * result is not capped at one page. When `sessionIds` are supplied, stop as
 * soon as every requested row has been found. `machineId` names a remote
 * daemon in the error for a bad cursor.
 */
export async function listAllAvailableSessions(
  controller: Pick<DaemonSessionController, 'listAvailableSessions'>,
  params: Omit<
    DaemonListAvailableSessionsRequestParams,
    'limit' | 'endBefore' | 'strictPage'
  >,
  {
    machineId,
    sessionIds,
  }: { machineId?: string; sessionIds?: ReadonlySet<string> } = {}
): Promise<DaemonAvailableSessionInfo[]> {
  const sessions: DaemonAvailableSessionInfo[] = [];
  const missing = sessionIds && new Set(sessionIds);
  let endBefore: number | undefined;
  while (!missing || missing.size > 0) {
    const page = await controller.listAvailableSessions({
      ...params,
      limit: DAEMON_SESSION_PAGE_SIZE,
      ...(endBefore === undefined ? {} : { endBefore }),
    });
    for (const row of page.sessions) {
      if (!missing || missing.delete(row.sessionId)) sessions.push(row);
    }
    if (!page.hasMore || missing?.size === 0) break;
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
  return sessions;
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
  remoteController?: MissionV2SessionsController,
  activeCandidates?: ReadonlySet<string>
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
          | 'activity'
          | 'pendingPermissionRequestCount'
          | 'pendingAskUserRequestCount'
        >
      >
  >();
  // Only Missions 2.0 sessions carry the tag the roster keys on, so the
  // daemon pages those alone instead of every session on disk.
  // A hosted roster already knows its membership. Open workers need only
  // the live read; the catalog carries restored prompts for closed workers.
  const opened = activeCandidates && (await controller.listOpenedSessions({}));
  const missing = activeCandidates && new Set(activeCandidates);
  for (const row of opened ?? []) missing?.delete(row.sessionId);
  for (const session of await listAllAvailableSessions(
    controller,
    {
      includeArchived: !activeCandidates,
      filter: { missionSessions: true, missionVersion: 'v2' },
    },
    { sessionIds: missing }
  )) {
    sessions.set(session.sessionId, session);
  }

  // Both views come from the same daemon. Live state supersedes disk metadata,
  // an archived session's included: one archived with `force` can still run.
  const live = new Set<string>();
  // An agent whose own turn ended still works while a direct Task child runs.
  const childWorkingStates = new Map<string, DroidDisplayState[]>();
  for (const session of opened ??
    (await controller.listOpenedSessions({
      includeArchived: true,
    }))) {
    live.add(session.sessionId);
    const parentSessionId = getOpenedSessionParentId(session);
    if (parentSessionId !== undefined) {
      const states = childWorkingStates.get(parentSessionId) ?? [];
      states.push(decodeDisplayState(session.workingState, session.activity));
      childWorkingStates.set(parentSessionId, states);
    }
    if (activeCandidates && !activeCandidates.has(session.sessionId)) continue;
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
      session.workingState === undefined
        ? undefined
        : decodeDisplayState(session.workingState, session.activity),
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
        archivedAt: session.archivedAt ? Date.parse(session.archivedAt) : null,
        open: live.has(session.sessionId),
        entry: {
          sessionId: session.sessionId,
          title: session.title?.trim() || null,
          computerId: null,
          templateId:
            identity?.kind === MissionV2SessionKind.Agent
              ? identity.templateId
              : undefined,
          machineLabel:
            identity?.kind === MissionV2SessionKind.Agent
              ? identity.machineLabel
              : undefined,
          pullRequestArtifacts: getPullRequestArtifacts(session.artifacts),
          cwd: session.cwd ?? null,
          // Waiting on background work runs to the model; only the TUI's
          // roster tells the wait apart.
          status:
            workingState === undefined
              ? null
              : workingState === DroidWorkingState.Idle
                ? DroidExecutionStatus.Idle
                : DroidExecutionStatus.Running,
          ...(workingState !== undefined && { workingState }),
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
        },
      },
    ];
  });
}

interface BackendMissionV2LeadRow {
  row: BackendSessionRow;
  missionId: string;
}

/**
 * Pages the backend's live or archived leads until `isDone` holds for those
 * so far, or to the end. Each list is one archive state; a row the other
 * list hands back, as a late archive can, stays out.
 */
async function pageBackendMissionV2LeadRows(
  archived: boolean,
  isDone: (leads: readonly BackendMissionV2LeadRow[]) => boolean
): Promise<BackendMissionV2LeadRow[]> {
  const leads: BackendMissionV2LeadRow[] = [];
  for (let cursor: string | null = null; ;) {
    const page = await listBackendSessionPage({
      cursor,
      missionV2: true,
      archived,
    });
    for (const row of page.rows) {
      const pointer = getMissionV2SessionTagPointer(row.tags);
      if (
        pointer?.kind === MissionV2SessionKind.Orchestrator &&
        Boolean(row.archivedAt) === archived
      ) {
        leads.push({ row, missionId: pointer.missionId });
      }
    }
    if (!page.nextCursor || isDone(leads)) return leads;
    cursor = page.nextCursor;
  }
}

const leadRowsInFlight = new Map<
  boolean,
  Promise<readonly BackendMissionV2LeadRow[]>
>();

/**
 * The Missions 2.0 leads among the backend's rows in one archive state,
 * newest first, with their missions. A caller that starts while a full
 * listing of that state pages shares it. Given `isDone`, a new listing stops
 * at the first page after which the leads so far satisfy it, and isn't
 * shared, as it may be partial.
 */
function listBackendMissionV2LeadRows(
  archived: boolean,
  isDone?: (leads: readonly BackendMissionV2LeadRow[]) => boolean
): Promise<readonly BackendMissionV2LeadRow[]> {
  const inFlight = leadRowsInFlight.get(archived);
  if (inFlight) return inFlight;
  if (isDone) return pageBackendMissionV2LeadRows(archived, isDone);
  const listing = pageBackendMissionV2LeadRows(archived, () => false).finally(
    () => {
      leadRowsInFlight.delete(archived);
    }
  );
  leadRowsInFlight.set(archived, listing);
  return listing;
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
  identity: LocalMachineIdentity,
  lookingUpArchived: boolean
): ListedMissionV2Session[] {
  const inventory = getMachineInventory();
  const resolveMachine = createSessionMachineResolver(
    inventory.getState().machines,
    identity
  );
  return leads.flatMap(({ row, missionId }) => {
    const computerId = resolveMachine(row) ?? null;
    // A live lead on this machine is the daemon's to list. An archived one is
    // kept: the daemon knows only the archives made through it, so one made
    // from another client still lists there as live. One on another machine
    // waits for the lookup that could place it.
    if (
      !computerId &&
      (!row.archivedAt ||
        (lookingUpArchived &&
          isRowOnAnotherMachine(row, identity) &&
          inventory.lacksComputers([row])))
    ) {
      return [];
    }
    const status = row.droidStatus ?? null;
    return [
      {
        identity: getMissionV2SessionTagMetadata(row.tags) ?? {
          kind: MissionV2SessionKind.Orchestrator,
          missionId,
        },
        archivedAt: row.archivedAt ? Date.parse(row.archivedAt) : null,
        row,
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
 * page, as the local listing is uncapped. Waits for neither the computer list
 * nor the archived leads, whose listing grows with the archive history:
 * until the computer list loads, a lead is placed by its recorded computer
 * alone, which leaves out a live one known only by its host. An archived
 * lead on another machine that has no computer is left out while the lookup
 * that could place it is out, and is listed with none otherwise.
 * `placed` and `archived` list every lead known so far again as each
 * arrives, and `lookedUp` once the computers the list lacks for the live
 * leads, and for the archived ones, are looked up: until then a lead on one
 * is placed on the computer it records. A deployment that serves no computer
 * list looks none up.
 */
export async function listRemoteMissionV2Leads(): Promise<RemoteMissionV2Leads> {
  const inventory = getMachineInventory();
  const inventoryLoad = inventory.ensureLoaded();
  // Caught before the live list is awaited, so a failure has its handler.
  const archivedLoad = listBackendMissionV2LeadRows(true).catch(
    (error: unknown): readonly BackendMissionV2LeadRow[] => {
      logWarn('Failed to list archived Mission V2 leads', { error });
      return [];
    }
  );
  const [identity, live] = await Promise.all([
    getLocalMachineIdentity(),
    listBackendMissionV2LeadRows(false),
  ]);
  let archived: readonly BackendMissionV2LeadRow[] = [];
  let lookingUpArchived = isComputerListAvailable();
  const place = () => {
    // The two lists don't share a snapshot, so a lead another client archived
    // between their reads comes back in both: it is archived now, so only the
    // archived row is kept.
    const archivedIds = new Set(archived.map(({ row }) => row.id));
    return toRemoteMissionV2Leads(
      [...live.filter(({ row }) => !archivedIds.has(row.id)), ...archived],
      identity,
      lookingUpArchived
    );
  };
  const lookUp = async (leads: readonly BackendMissionV2LeadRow[]) => {
    const rows = leads.map(({ row }) => row);
    await inventoryLoad;
    if (!inventory.lacksComputers(rows)) return undefined;
    await inventory.lookUpComputers(rows);
    return place();
  };
  return {
    leads: place(),
    ...(inventory.isLoaded() ? {} : { placed: inventoryLoad.then(place) }),
    archived: archivedLoad.then((rows) => {
      archived = rows;
      return place();
    }),
    ...(lookingUpArchived
      ? {
          lookedUp: [
            lookUp(live),
            archivedLoad.then(lookUp).then((listing) => {
              lookingUpArchived = false;
              // Placed again, with the leads the lookup placed nowhere.
              return listing && place();
            }),
          ],
        }
      : {}),
  };
}

/**
 * The titles Cloud Sync recorded for the leads of the listed agents'
 * missions that the listing lacks, such as a lead running on another
 * machine, by mission id. They come from the backend's lead listing, paged
 * only until every lead is found; only a lead it leaves out, such as an
 * archived one, is read on its own, as one page lists many leads where a
 * read costs a request per lead. A lead the backend can't read is left out.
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
      false,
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

/** The Missions 2.0 sessions on `machineId`'s daemon, this machine's for none or `LOCAL_MACHINE_ID`. */
async function listMachineMissionSessions(
  machineId: string | undefined
): Promise<ListedMissionV2Session[]> {
  const controller =
    machineId && machineId !== LOCAL_MACHINE_ID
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

/** What another machine's daemon listed, or that nothing was listed there. */
type MissionMachineListing =
  | { listed: true; sessions: readonly ListedMissionV2Session[] }
  | { listed: false };

const UNLISTED: MissionMachineListing = { listed: false };

/**
 * The lead of `identity`'s workstream as a session on `sessionMachineId`
 * finds it, each read once and only when asked: `there`, where the session
 * runs (this machine's saved sessions, or the `listing` of that machine's
 * daemon), `machineId`, where the lead runs, as
 * {@link getMissionLeadMachineId} places it, and the `storageMode` of its
 * workstream.
 */
function lookUpMissionLead(
  identity: MissionV2SessionTagMetadata,
  sessionMachineId: string = LOCAL_MACHINE_ID,
  listing: MissionMachineListing = UNLISTED
): {
  there: () => MissionV2LeadTagMetadata | undefined;
  machineId: () => string;
  storageMode: () => MissionStorageMode;
} {
  const savedHere = once(() =>
    getSessionService().readSavedMissionLead(identity)
  );
  const here = sessionMachineId === LOCAL_MACHINE_ID;
  const there = here
    ? savedHere
    : once(() =>
        listing.listed
          ? findMissionLead(
              identity,
              (sessionId) =>
                listing.sessions.find(
                  ({ entry }) => entry.sessionId === sessionId
                )?.identity
            )
          : undefined
      );
  return {
    there,
    machineId: () =>
      getMissionLeadMachineId(identity, sessionMachineId, {
        isLeadThere: () => there() !== undefined,
        isLeadSavedHere: () => savedHere() !== undefined,
      }),
    storageMode: () =>
      getMissionStorageMode(
        identity,
        there,
        here || listing.listed ? sessionMachineId : undefined
      ),
  };
}

/**
 * The storage mode of the workstream of `identity`, a session on this
 * machine, looking for its lead in this machine's saved sessions only when
 * the settings leave the choice to the lead.
 */
export function readMissionStorageMode(
  identity: MissionV2SessionTagMetadata
): MissionStorageMode {
  return lookUpMissionLead(identity).storageMode();
}

/**
 * Where the lead of `identity`'s workstream runs for a session on
 * `sessionMachineId`, as {@link getMissionLeadMachineId} places it before
 * that machine's daemon is listed. An agent that moved finds no lead saved
 * on its new machine, so its lead is placed on the computer its tag names.
 */
export function locateMissionLead(
  identity: MissionV2SessionTagMetadata,
  sessionMachineId: string = LOCAL_MACHINE_ID
): string {
  return lookUpMissionLead(identity, sessionMachineId).machineId();
}

/**
 * The agent model and effort an agent's mission names now, from its
 * orchestrator's tag where the orchestrator runs, without loading it: this
 * machine's saved copy, or the listing of the orchestrator's daemon, dialed
 * without waking a paused computer, reused for a while unless `fresh`, and
 * skipped for a while after that machine couldn't be read. Undefined when the
 * orchestrator's identity can't be read there. Unset settings move no
 * agent, so a top-level session's agents keep their own model until it
 * names one, and its clearing one is still recorded as taken up.
 */
export async function readMissionAgentModelSettings(
  identity: MissionV2SessionTagMetadata,
  { fresh = false }: { fresh?: boolean } = {}
): Promise<MissionV2AgentModelSettings | undefined> {
  if (identity.kind !== MissionV2SessionKind.Agent) return undefined;
  const { missionId } = identity;
  const lead = lookUpMissionLead(identity);
  const machineId = lead.machineId();
  const orchestrator =
    machineId === LOCAL_MACHINE_ID
      ? lead.there()
      : await readRemoteMissionLeadIdentity(machineId, missionId, fresh);
  return isMissionV2Lead(orchestrator) && orchestrator.missionId === missionId
    ? {
        agentModel: orchestrator.agentModel,
        agentReasoningEffort: orchestrator.agentReasoningEffort,
      }
    : undefined;
}

/**
 * The server's row of an archived agent is its last record, not live state:
 * an archived agent runs nothing and waits on no one, whatever that record
 * says. A daemon's listing is live, so its archived agents keep their state.
 */
function asArchivedAgent(
  entry: MissionAgentRosterEntry,
  archived: MissionAgentArchive
): MissionAgentRosterEntry {
  return {
    ...entry,
    archived,
    status: DroidExecutionStatus.Idle,
    waitingOn: null,
  };
}

/**
 * A daemon-listed agent as the roster reads it. A daemon runs its sessions on
 * its own machine, so an archived one kept it, and its live state stands: one
 * archived with `force` can still run.
 */
export function daemonListedMissionAgent({
  archivedAt,
  entry,
}: ListedMissionV2Session): MissionAgentRosterEntry {
  return archivedAt === null
    ? entry
    : { ...entry, archived: MissionAgentArchive.ComputerKept };
}

function getMissionAgents(
  sessions: readonly ListedMissionV2Session[],
  missionId: string
): MissionAgentRosterEntry[] {
  return sessions.flatMap((session) =>
    session.identity?.kind === MissionV2SessionKind.Agent &&
    session.identity.missionId === missionId
      ? [daemonListedMissionAgent(session)]
      : []
  );
}

/** The backend owns routing and execution state; only idle rows need a queued-question lookup. */
function canHaveLocalQuestion(agent: MissionAgentRosterEntry): boolean {
  return !agent.archived && agent.status === DroidExecutionStatus.Idle;
}

function withLocalQuestions(
  backend: readonly MissionAgentRosterEntry[],
  local: readonly MissionAgentRosterEntry[]
): MissionAgentRosterEntry[] {
  const byId = new Map(local.map((agent) => [agent.sessionId, agent]));
  return backend.map((agent) => {
    const listed = byId.get(agent.sessionId);
    return canHaveLocalQuestion(agent) &&
      listed?.waitingOn === MissionAgentAttentionKind.AskUser &&
      !listed.archived &&
      listed.status !== DroidExecutionStatus.Running
      ? { ...agent, waitingOn: listed.waitingOn }
      : agent;
  });
}

function withUnregisteredLocalAgents(
  backend: readonly MissionAgentRosterEntry[],
  local: readonly MissionAgentRosterEntry[]
): MissionAgentRosterEntry[] {
  const registered = new Set(backend.map((agent) => agent.sessionId));
  return [
    ...backend,
    ...local.filter((agent) => !registered.has(agent.sessionId)),
  ];
}

/**
 * The mission's agents as the backend lists them. Children include Task
 * subagents; only this mission's agents belong in the roster.
 */
async function listBackendMissionAgents(
  missionId: string,
  { includeUsage }: { includeUsage?: boolean } = {}
): Promise<ChildSession[]> {
  return (
    await listChildSessions(missionId, {
      includeAttention: true,
      includeArtifacts: true,
      includeUsage,
    })
  ).filter((child) => {
    const pointer = getMissionV2SessionTagPointer(child.tags);
    return (
      pointer?.kind === MissionV2SessionKind.Agent &&
      pointer.missionId === missionId
    );
  });
}

function toMissionAgentRosterEntry(
  agent: ChildSession
): MissionAgentRosterEntry {
  const entry: MissionAgentRosterEntry = {
    sessionId: agent.sessionId,
    title: agent.title.trim() || null,
    // Keep the routing key even if the computer record is gone; null routes locally.
    computerId: agent.computerId,
    templateId: getMissionAgentTemplateId(agent),
    machineLabel: getMissionAgentMachineLabel(agent.tags),
    pullRequestArtifacts: getPullRequestArtifacts(agent.artifacts),
    cwd: null,
    status: agent.status,
    waitingOn: backendWaitingOn(agent.status, agent.attention),
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    usage: agent.usage,
  };
  if (agent.archivedAt === undefined) return entry;
  // Deleting a computer archives its sessions, so an archived agent
  // whose recorded computer has no record left was reclaimed with it.
  return asArchivedAgent(
    entry,
    agent.computerId !== null && agent.computer === null
      ? MissionAgentArchive.ComputerDeleted
      : MissionAgentArchive.ComputerKept
  );
}

function logUnavailableMissionAgentListings(
  missionId: string,
  backend: PromiseSettledResult<unknown>,
  local: PromiseSettledResult<unknown>
): void {
  for (const listing of [backend, local]) {
    if (listing.status === 'fulfilled') continue;
    logWarn('Mission agent discovery is unavailable', {
      missionId,
      reason:
        listing === backend ? 'backend_listing_failed' : 'local_listing_failed',
      errorName:
        listing.reason instanceof Error ? listing.reason.name : 'UnknownError',
    });
  }
}

/**
 * Agents from a backend listing that can't be refreshed, with the live state
 * of those a daemon lists now: one archived since may have been restored
 * there. The backend's routing for them stands.
 */
function withLiveDaemonState(
  backend: readonly MissionAgentRosterEntry[],
  local: readonly ListedMissionV2Session[],
  missionId: string
): MissionAgentRosterEntry[] {
  const live = new Map(
    getMissionAgents(local, missionId).map((agent) => [agent.sessionId, agent])
  );
  return backend.map((entry) => {
    const listed = live.get(entry.sessionId);
    return listed
      ? {
          ...entry,
          status: listed.status,
          waitingOn: listed.waitingOn,
          archived: listed.archived,
        }
      : entry;
  });
}

/**
 * A sync-off single-machine mission's agents come from this machine's daemon;
 * a multi-machine one's from the backend plus the agents the daemon of the
 * lead's machine lists that the backend doesn't know, as best effort; any
 * other mission's from the backend.
 * A `registered` lead's agents come from the backend whatever its tags say:
 * its registration leaves out the machines that would name the mission
 * multi-machine.
 * A fresh daemon listing always supplies queued questions for idle agents.
 * Backend-only routing lookups skip the extra local read unless requested.
 */
export async function listMissionAgentTargets(
  identity: MissionV2SessionTagMetadata,
  options: {
    requireCompleteRoster?: boolean;
    registered?: boolean;
    /** Consult this machine's daemon even when the backend lists membership. */
    readLocalDaemon?: boolean;
  } = {}
): Promise<MissionAgentRosterEntry[]> {
  const lead = lookUpMissionLead(identity);
  const mode = lead.storageMode();
  if (mode === MissionStorageMode.SyncOffSingleMachine && !options.registered) {
    return getMissionAgents(
      await listDaemonMissionV2Sessions(),
      identity.missionId
    );
  }
  if (mode !== MissionStorageMode.SyncOffMultiMachine) {
    const agents = (await listBackendMissionAgents(identity.missionId)).map(
      toMissionAgentRosterEntry
    );
    if (options.readLocalDaemon) {
      let candidates = agents.filter(canHaveLocalQuestion);
      if (!candidates.length) return agents;
      try {
        const localId = candidates.some((agent) => agent.computerId !== null)
          ? await getMissionLocalComputerId()
          : undefined;
        candidates = candidates.filter(
          (agent) =>
            getMissionMachineId(agent.computerId, localId) === LOCAL_MACHINE_ID
        );
        if (!candidates.length) return agents;
        const local = await listDaemonMissionV2Sessions(
          undefined,
          new Set(candidates.map((agent) => agent.sessionId))
        );
        return withLocalQuestions(
          agents,
          getMissionAgents(local, identity.missionId)
        );
      } catch (error) {
        logWarn("Couldn't read queued questions from the local daemon", {
          missionId: identity.missionId,
          cause: error,
        });
        const unknown = new Set(candidates.map((agent) => agent.sessionId));
        return agents.map((agent) =>
          unknown.has(agent.sessionId)
            ? { ...agent, waitingOn: 'unknown' }
            : agent
        );
      }
    }
    return agents;
  }
  const [backend, local] = await Promise.allSettled([
    listBackendMissionAgents(identity.missionId),
    listMachineMissionSessions(lead.machineId()),
  ]);
  if (options.requireCompleteRoster) {
    for (const listing of [backend, local]) {
      if (listing.status === 'rejected') throw listing.reason;
    }
  }
  logUnavailableMissionAgentListings(identity.missionId, backend, local);
  const agents =
    backend.status === 'fulfilled'
      ? backend.value.map(toMissionAgentRosterEntry)
      : [];
  const listed = getMissionAgents(
    local.status === 'fulfilled' ? local.value : [],
    identity.missionId
  );
  return withUnregisteredLocalAgents(
    withLocalQuestions(agents, listed),
    listed
  );
}

/**
 * Agents' folders as the backend recorded them. A session's folder never
 * changes, so each is read once.
 */
const backendAgentCwds = new Map<string, string>();

/**
 * The mission's lead as the backend recorded it, for a roster whose listing
 * doesn't report the lead: a request of its own, which can answer after the
 * listing. Null when the read fails; never rejects.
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
          factoryCredits: row.factoryCredits,
          createdAt: row.createdAt,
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
          createdAt: lead.createdAt ?? undefined,
        }
      : null,
    agents: getMissionAgents(sessions, missionId),
  };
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
  {
    machineId,
    fallback,
    onLocalListing,
  }: {
    machineId?: string;
    /** The owner's last listings, which answer for a source that fails. */
    fallback?: MissionRosterFallback;
    /**
     * Shown the lead and agents this machine's daemon lists, before a backend
     * listing that can take seconds answers, when the lead runs here.
     */
    onLocalListing?: (listing: MissionRosterListing) => void;
  } = {}
): Promise<ListedMissionRoster> {
  const { missionId } = identity;
  const sessionMachineId = machineId ?? LOCAL_MACHINE_ID;
  const remote = sessionMachineId !== LOCAL_MACHINE_ID;
  // A session on another machine finds its lead in the listing of that
  // machine's daemon, which its roster lists whenever the backend can't list
  // mission sessions there; a listing that fails finds none.
  const listingThere =
    remote && !canListMissionSessionsElsewhere()
      ? listMachineMissionSessions(sessionMachineId)
      : undefined;
  const listedThere: MissionMachineListing = listingThere
    ? await listingThere.then(
        (sessions): MissionMachineListing => ({ listed: true, sessions }),
        () => UNLISTED
      )
    : UNLISTED;
  const lead = lookUpMissionLead(identity, sessionMachineId, listedThere);
  const storageMode = lead.storageMode();
  const leadMachineId = lead.machineId();
  if (storageMode === MissionStorageMode.SyncOffSingleMachine) {
    return {
      ...getListedMissionRoster(
        await (listingThere ?? listMachineMissionSessions(sessionMachineId)),
        missionId
      ),
      storageMode,
      leadMachineId,
    };
  }
  const multiMachine = storageMode === MissionStorageMode.SyncOffMultiMachine;
  // The backend may not list the agents spawned before the workstream's
  // first remote machine, nor any of one that never registered. They run on
  // the lead's machine, whose daemon lists them.
  const daemonMachineId = multiMachine ? leadMachineId : undefined;
  const daemonListing =
    daemonMachineId === undefined
      ? undefined
      : daemonMachineId === sessionMachineId && listingThere
        ? listingThere
        : listMachineMissionSessions(daemonMachineId);
  if (onLocalListing && leadMachineId === LOCAL_MACHINE_ID) {
    void (daemonListing ?? listMachineMissionSessions(LOCAL_MACHINE_ID)).then(
      (sessions) => onLocalListing(getListedMissionRoster(sessions, missionId)),
      (error: unknown) => {
        logWarn(
          "[MissionRoster] Could not list this machine's mission agents",
          {
            missionId,
            errorName: error instanceof Error ? error.name : 'UnknownError',
          }
        );
      }
    );
  }
  const [backendResult, local] = await Promise.allSettled([
    listBackendMissionAgents(missionId, { includeUsage: true }),
    daemonListing ?? [],
  ]);
  // Beside a daemon listing, each backend failure means one thing. A 404 is
  // the backend listing no agent of the mission: it never registered, as a
  // workstream that stays on one machine with Cloud Sync off, or its record
  // is gone. A refusal (401, 403) says nothing about the agents it listed
  // before, possibly for another account. Any other failure leaves its last
  // listing standing.
  const besideDaemon = multiMachine && local.status === 'fulfilled';
  const backend: PromiseSettledResult<ChildSession[]> =
    besideDaemon &&
    backendResult.status === 'rejected' &&
    isFetchErrorWithStatus(backendResult.reason, [404])
      ? { status: 'fulfilled', value: [] }
      : backendResult;
  const lastBackend =
    besideDaemon &&
    backend.status === 'rejected' &&
    !isFetchErrorWithStatus(backend.reason, [401, 403])
      ? fallback?.backend.get(missionId)
      : undefined;
  if (backend.status === 'rejected' && !lastBackend) {
    throw new MissionRosterListingError(
      { storageMode, leadMachineId },
      backend.reason
    );
  }
  logUnavailableMissionAgentListings(missionId, backend, local);
  // A source that can't be read answers with what it last listed: each lists
  // agents the other may not, and those are unknown, not gone.
  const localKey = `${missionId}\0${daemonMachineId ?? ''}`;
  let listedLocal: ListedMissionV2Session[];
  if (local.status === 'fulfilled') {
    listedLocal = local.value.filter(
      (session) =>
        session.identity?.kind === MissionV2SessionKind.Agent &&
        session.identity.missionId === missionId
    );
    fallback?.local.set(localKey, listedLocal);
  } else {
    listedLocal = fallback?.local.get(localKey) ?? [];
  }
  let agents: MissionAgentRosterEntry[];
  if (backend.status === 'fulfilled') {
    fallback?.backend.set(missionId, backend.value);
    agents = backend.value.map((agent) =>
      withKnownCwd(toMissionAgentRosterEntry(agent))
    );
  } else {
    agents = withLiveDaemonState(
      (lastBackend ?? []).map((agent) =>
        withKnownCwd(toMissionAgentRosterEntry(agent))
      ),
      listedLocal,
      missionId
    );
  }
  const listed = getMissionAgents(listedLocal, missionId);
  return {
    lead: null,
    agents: withUnregisteredLocalAgents(
      local.status === 'fulfilled'
        ? withLocalQuestions(agents, listed)
        : agents,
      listed
    ),
    storageMode,
    leadMachineId,
  };
}

/**
 * The mission session `sessionId` names among the orchestrator and the
 * roster's agents, as {@link matchMissionSessionIds} matches it. `agent` is
 * its roster entry, null for the orchestrator. An agent whose computer was
 * deleted has no machine left to reach, so it is refused unless
 * `includeGone`; one archived with its machine kept resolves like any other.
 */
export async function findMissionSession(
  identity: MissionV2SessionTagMetadata,
  sessionId: string,
  { includeGone = false }: { includeGone?: boolean } = {}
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
    throw MissionTargetError.unknown(
      'agent',
      agents.map((candidate) =>
        candidate.title
          ? `${candidate.sessionId} (${candidate.title})`
          : candidate.sessionId
      ),
      { ambiguous: matches.length > 1 }
    );
  }
  if (!includeGone && agent.archived === MissionAgentArchive.ComputerDeleted) {
    throw MissionTargetError.agentComputerDeleted();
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
        'Agents may only send messages to the session that leads them',
        {
          missionId: identity.missionId,
          reason: 'agent_recipient_not_orchestrator',
        }
      );
    }
    const machineId = locateMissionLead(identity);
    return {
      sessionId: identity.missionId,
      computerId: machineId === LOCAL_MACHINE_ID ? null : machineId,
    };
  }
  const { agent } = await findMissionSession(identity, sessionId);
  if (!agent) {
    return { sessionId: identity.missionId, computerId: null };
  }
  return {
    sessionId: agent.sessionId,
    computerId: agent.computerId,
    templateId: agent.templateId,
    machineLabel: agent.machineLabel,
    ...(agent.archived !== undefined && { archived: agent.archived }),
  };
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
