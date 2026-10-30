import {
  MissionV2SessionKind,
  SESSION_TAG_BTW_FORK,
} from '@factory/common/session';
import { JsonRpcRequestError } from '@factory/daemon-sdk';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import { DroidWorkingState } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn, Metrics } from '@factory/logging';
import {
  HttpStatusCode,
  isFetchErrorWithStatus,
  MetaError,
} from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';

import { deleteComputer, getComputerById } from '@/api/computer';
import {
  archiveBackendSession,
  listBackendSessionMessages,
  readBackendSession,
} from '@/api/sessions';
import { getDroidMachineName } from '@/components/droids-view/utils';
import {
  getMachineOfflineMessage,
  getMachineReadinessErrorMessage,
} from '@/services/daemon/daemonErrorMessages';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  TEMPLATE_COMPUTER_SESSION_LIMIT,
  TEMPLATE_COMPUTER_SYNC_CHECK_MESSAGES,
} from '@/services/droids-view/constants';
import {
  getDroidsExitImpact,
  getRemoteDaemonMachineId,
  isDroidsViewEnabled,
  mergeElsewhereDroids,
} from '@/services/droids-view/droidState';
import {
  ArchivedComputerOutcome,
  type DroidExecutionLocation,
  type DroidOpenOutcome,
  DroidSource,
} from '@/services/droids-view/enums';
import { getRemoteDroidCatalog } from '@/services/droids-view/RemoteDroidCatalog';
import type {
  ArchivedComputer,
  Droid,
  DroidActionTarget,
  DroidsExitImpact,
} from '@/services/droids-view/types';
import { MachineReadinessError } from '@/services/machines/errors';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import { getUnclaimedTemplateLaunchSessionIds } from '@/services/machines/TemplateComputerLaunch';
import type { MachineEntry } from '@/services/machines/types';
import {
  isTaskTemplateComputer,
  isTaskTemplateMachine,
} from '@/services/machines/utils';
import { syncMissionSessionTitle } from '@/services/mission-v2/session';
import { getSessionService } from '@/services/SessionService';
import {
  cancelActiveTaskDescendants,
  stopTaskInvocation,
} from '@/services/task-invocations/taskCancellation';
import { getTaskInvocationByChildSessionId } from '@/services/task-invocations/taskInvocationStore';

/**
 * Stops a droid and its subagents. On a subagent, stops only that subagent:
 * a background one is closed like TaskStop does; a foreground one is
 * interrupted, and its parent receives a "stopped by the user" result and
 * keeps going. Like TaskStop, a subagent that could not be stopped does not
 * keep the droid itself running, but the stop is reported as failed.
 */
export async function stopDroid(droid: DroidActionTarget): Promise<void> {
  const { sessionId } = droid;
  const machineId = getRemoteDaemonMachineId(droid.machineId);
  const adapter = getTuiDaemonAdapter();
  adapter.setDroidStopping(sessionId, true);
  try {
    if (!adapter.isDroidSubagent(sessionId)) {
      await adapter.interruptSession(sessionId, machineId);
      const { didAnyStopFail } = await cancelActiveTaskDescendants(sessionId);
      if (didAnyStopFail) {
        throw new MetaError('A subagent could not be stopped', { sessionId });
      }
      return;
    }
    const descendants = await cancelActiveTaskDescendants(sessionId);
    let invocation: ReturnType<typeof getTaskInvocationByChildSessionId>;
    try {
      invocation = getTaskInvocationByChildSessionId(sessionId);
    } catch (error) {
      logWarn('[DroidsView] Could not read the subagent invocation', {
        sessionId,
        cause: error,
      });
    }
    let didStopFail = false;
    if (invocation?.runInBackground) {
      didStopFail = (await stopTaskInvocation(invocation)).didStopFail;
    } else {
      await adapter.interruptSession(sessionId, machineId);
    }
    if (didStopFail || descendants.didAnyStopFail) {
      throw new MetaError('The subagent could not be stopped', { sessionId });
    }
  } finally {
    adapter.setDroidStopping(sessionId, false);
  }
}

/** Droids the view lists, this TUI's own and other clients'. */
function listKnownDroids(): readonly Droid[] {
  return mergeElsewhereDroids(
    getTuiDaemonAdapter().getDroids(),
    getRemoteDroidCatalog()?.getDroids() ?? []
  );
}

/** Each of `sessions` that is `sessionId` or one of its subagents. */
function partitionByDroid<T extends { sessionId: string }>(
  sessionId: string,
  sessions: readonly T[],
  parentOf: (session: T) => string | null | undefined
): { own: T[]; other: T[] } {
  const parents = new Map(
    sessions.map((session) => [session.sessionId, parentOf(session)])
  );
  const isOwn = (session: T): boolean => {
    const seen = new Set<string>();
    for (
      let current: string | null | undefined = session.sessionId;
      current && !seen.has(current);
      current = parents.get(current)
    ) {
      if (current === sessionId) return true;
      seen.add(current);
    }
    return false;
  };
  const own: T[] = [];
  const other: T[] = [];
  for (const session of sessions) (isOwn(session) ? own : other).push(session);
  return { own, other };
}

/** Whether the view lists droids on the machine besides the droid and its subagents. */
function hasOtherListedDroids(sessionId: string, machineId: string): boolean {
  const listed = listKnownDroids().filter(
    (known) => known.machineId === machineId
  );
  return (
    partitionByDroid(sessionId, listed, (known) => known.parentSessionId).other
      .length > 0
  );
}

/**
 * The droid's sessions on the machine's daemon, itself and its subagents, and
 * whether the daemon holds any other session, archived ones included. A
 * listing past one page counts as holding others, since the daemon's paging
 * can skip sessions.
 */
async function readComputerSessions(
  sessionId: string,
  machineId: string
): Promise<{ own: string[]; holdsOthers: boolean }> {
  const controller = await getMachineInventory().getController(machineId);
  const { sessions, hasMore } = await controller.listAvailableSessions({
    includeArchived: true,
    limit: TEMPLATE_COMPUTER_SESSION_LIMIT,
  });
  const { own, other } = partitionByDroid(
    sessionId,
    sessions,
    (session) => session.callingSessionId
  );
  return {
    own: [...new Set([sessionId, ...own.map((session) => session.sessionId)])],
    holdsOthers: hasMore || other.length > 0,
  };
}

/**
 * Whether any of `sessionIds`, or a /btw side question, still runs a turn on
 * the machine. A stop can return before the turn settles, such as for a droid
 * this TUI never loaded. Side questions count whoever asked them: no session
 * listing shows them, so they can't be told apart.
 */
async function isAnySessionWorking(
  sessionIds: readonly string[],
  machineId: string
): Promise<boolean> {
  const controller = await getMachineInventory().getController(machineId);
  const ids = new Set(sessionIds);
  const opened = await controller.listOpenedSessions({
    filter: { includeBtwForks: true },
  });
  return opened.some(
    (session) =>
      (ids.has(session.sessionId) ||
        session.tags?.some(({ name }) => name === SESSION_TAG_BTW_FORK)) &&
      session.workingState !== DroidWorkingState.Idle
  );
}

/** The machine when it is a template computer a droid was launched on. */
function findTaskTemplateMachine(machineId: string | undefined) {
  const machine = getMachineInventory()
    .getState()
    .machines.find(({ id }) => id === machineId);
  return machineId && isTaskTemplateMachine(machine) ? machine : undefined;
}

/**
 * Whether the droid still runs a turn on its template computer, read before
 * archiving it: its daemon stops listing archived sessions, turn or not.
 * Unreadable counts as running, so the computer is kept.
 */
async function isWorkingBeforeArchive(
  sessionId: string,
  machineId: string | undefined
): Promise<boolean> {
  if (!machineId || !findTaskTemplateMachine(machineId)) return false;
  try {
    return await isAnySessionWorking([sessionId], machineId);
  } catch (error) {
    logWarn('[DroidsView] Could not read whether the droid still runs', {
      sessionId,
      cause: error,
    });
    return true;
  }
}

/**
 * Whether Cloud Sync holds the session's transcript up to its newest message
 * on the machine. A backend without the session has none of it.
 */
async function isTranscriptSynced(
  sessionId: string,
  machineId: string
): Promise<boolean> {
  const controller = await getMachineInventory().getController(machineId);
  // The session is archived by now, and the daemon refuses to load it.
  const { messages } = await controller.getSessionMessages(
    { sessionId, limit: 1 },
    { skipBeforeRequest: true }
  );
  const newestMessageId = messages[0]?.id;
  if (newestMessageId === undefined) return true;
  try {
    const synced = await listBackendSessionMessages({
      sessionId,
      limit: TEMPLATE_COMPUTER_SYNC_CHECK_MESSAGES,
    });
    return synced.some(({ id }) => id === newestMessageId);
  } catch (error) {
    if (isFetchErrorWithStatus(error, [HttpStatusCode.NotFound])) return false;
    throw error;
  }
}

/**
 * Deletes an archived droid's computer when it is a template computer
 * launched for it alone: unlisted, made from a template, not this machine,
 * still so on the backend, and holding no other session in the view or on
 * its daemon. Nothing else reaches such a computer, so it would keep running
 * until the backend's cleanup. It is kept while Cloud Sync lacks the droid's
 * latest messages, or when that can't be read, since the computer may hold
 * the only copy, or while it, a subagent or a side question still runs a
 * turn; `workingBeforeArchive` is the droid's own, read before archiving.
 */
async function deleteTaskTemplateComputer(
  droid: DroidActionTarget,
  workingBeforeArchive: boolean
): Promise<ArchivedComputer> {
  const machineId = getRemoteDaemonMachineId(droid.machineId);
  const inventory = getMachineInventory();
  const machine = findTaskTemplateMachine(machineId);
  if (!machineId || !machine) {
    return { outcome: ArchivedComputerOutcome.None };
  }
  const computerName = machine.name;
  if (hasOtherListedDroids(droid.sessionId, machineId)) {
    return { outcome: ArchivedComputerOutcome.Kept, computerName };
  }
  try {
    // The inventory's record may be stale; the backend's decides.
    const [current, sessions, row] = await Promise.all([
      getComputerById(machineId),
      readComputerSessions(droid.sessionId, machineId),
      readBackendSession(droid.sessionId),
    ]);
    if (!current) {
      inventory.forgetComputer(machineId);
      return { outcome: ArchivedComputerOutcome.None };
    }
    if (!isTaskTemplateComputer(current)) {
      return { outcome: ArchivedComputerOutcome.None };
    }
    if (sessions.holdsOthers) {
      return { outcome: ArchivedComputerOutcome.Kept, computerName };
    }
    // A turn still settling may not have written its last messages yet.
    if (
      workingBeforeArchive ||
      (await isAnySessionWorking(sessions.own, machineId))
    ) {
      return { outcome: ArchivedComputerOutcome.Running, computerName };
    }
    if (!row) {
      return { outcome: ArchivedComputerOutcome.Unsynced, computerName };
    }
    // Each subagent syncs through its own queue, so each is checked.
    const synced = await Promise.all(
      sessions.own.map((id) => isTranscriptSynced(id, machineId))
    );
    if (!synced.every(Boolean)) {
      return { outcome: ArchivedComputerOutcome.Unsynced, computerName };
    }
    // The daemon's archive may not have reached the backend yet, and no
    // daemon is left to send it once the computer is gone.
    if (!row.archivedAt) await archiveBackendSession(droid.sessionId);
    await deleteComputer(machineId).catch((error: unknown) => {
      if (!isFetchErrorWithStatus(error, [HttpStatusCode.NotFound])) {
        throw error;
      }
    });
  } catch (error) {
    return {
      outcome: ArchivedComputerOutcome.DeleteFailed,
      computerName,
      error,
    };
  }
  inventory.forgetComputer(machineId);
  return { outcome: ArchivedComputerOutcome.Deleted, computerName };
}

/**
 * Archives a droid: it leaves the list and moves to the Archived tab of
 * /sessions. Archiving only hides a session, so a running droid is stopped
 * first. A droid its remote machine no longer has, such as one whose session
 * files were deleted after Cloud Sync recorded it, is archived on the backend
 * alone. Once archived, a template computer launched for the droid alone is
 * deleted (see {@link deleteTaskTemplateComputer}).
 */
export async function archiveDroid(
  droid: DroidActionTarget,
  { running }: { running: boolean }
): Promise<ArchivedComputer> {
  if (running) await stopDroid(droid);
  const machineId = getRemoteDaemonMachineId(droid.machineId);
  const workingBeforeArchive = await isWorkingBeforeArchive(
    droid.sessionId,
    machineId
  );
  try {
    // A stopped droid's working state can still be settling in the daemon.
    await getTuiDaemonAdapter().archiveSession(droid.sessionId, {
      force: running,
      machineId,
    });
  } catch (error) {
    // The remote daemon has no transcript for the session, so only the
    // backend record keeps it listed and no daemon state is left to diverge.
    // This machine's daemon and a template launch's placeholder are left to
    // fail, as on the desktop.
    if (
      machineId === undefined ||
      !(error instanceof JsonRpcRequestError) ||
      !error.isSessionNotFound
    ) {
      throw error;
    }
    try {
      await archiveBackendSession(droid.sessionId);
    } catch (backendError) {
      throw new MetaError('Could not archive the droid on the backend', {
        sessionId: droid.sessionId,
        cause: backendError,
        errorMessage: error.message,
      });
    }
    getTuiDaemonAdapter().forgetJoinedDroid(droid.sessionId);
    getRemoteDroidCatalog()?.markArchived(droid.sessionId);
  }
  return deleteTaskTemplateComputer(droid, workingBeforeArchive);
}

/**
 * Archives a droid whose computer was deleted, on the backend, since no
 * daemon is left to ask. A backend without the session has nothing left to
 * archive. The computer stops being listed with its last droid.
 */
export async function archiveDroidOnDeletedComputer(
  droid: DroidActionTarget
): Promise<ArchivedComputer> {
  try {
    await archiveBackendSession(droid.sessionId);
  } catch (error) {
    if (!isFetchErrorWithStatus(error, [HttpStatusCode.NotFound])) throw error;
  }
  getTuiDaemonAdapter().forgetDroidOnDeletedComputer(droid.sessionId);
  getRemoteDroidCatalog()?.markArchived(droid.sessionId);
  if (!hasOtherListedDroids(droid.sessionId, droid.machineId)) {
    getMachineInventory().forgetComputer(droid.machineId);
  }
  return { outcome: ArchivedComputerOutcome.None };
}

/**
 * Renames a droid on its daemon, then on the backend, as the desktop and web
 * apps do: the daemon only rewrites the session file. A mission session's
 * title goes to the backend with Prem or Cloud Sync on, as other machines list
 * mission sessions from there, under the user's Cloud Sync consent. Any other droid on this machine syncs its title
 * under its own Cloud Sync eligibility, like SessionService's own renames; a
 * droid on another machine is left to that machine. A failed backend write is
 * logged by Cloud Sync and does not undo the rename.
 */
export async function renameDroid(
  droid: DroidActionTarget,
  title: string,
  { missionSession = false }: { missionSession?: boolean } = {}
): Promise<void> {
  const machineId = getRemoteDaemonMachineId(droid.machineId);
  const adapter = getTuiDaemonAdapter();
  const { success } = await adapter.renameSession(
    droid.sessionId,
    title,
    machineId
  );
  if (!success) {
    throw new MetaError('The droid could not be renamed', {
      sessionId: droid.sessionId,
    });
  }
  if (
    missionSession &&
    (await syncMissionSessionTitle(droid.sessionId, title))
  ) {
    return;
  }
  // The daemon routes a remote droid listed in the Droids view to its own
  // machine even when the caller passes this machine.
  const owningMachineId =
    machineId ?? adapter.getRemoteDroidMachineId(droid.sessionId);
  if (owningMachineId === undefined) {
    await getSessionService().syncManualSessionTitleToCloud(
      droid.sessionId,
      title
    );
  }
}

/**
 * What exiting now would stop and leave running, from every droid the view
 * knows. Null with the Droids view off or no droid working or waiting.
 * Remote droids another client started come from the catalog's last listing,
 * so a TUI that never opened the view leaves them out rather than delaying
 * exit for a relist; exiting doesn't affect them.
 */
export function readDroidsExitImpact(): DroidsExitImpact | null {
  if (!isDroidsViewEnabled()) return null;
  return getDroidsExitImpact(
    listKnownDroids(),
    getMachineInventory().getState().machines,
    getUnclaimedTemplateLaunchSessionIds()
  );
}

let exitImpact: DroidsExitImpact | null = null;

/**
 * Keeps the impact of the exit under way, so the notice printed after the
 * TUI closes names the remote droids the user saw when they chose to exit.
 */
export function rememberDroidsExitImpact(
  impact: DroidsExitImpact | null
): void {
  exitImpact = impact;
}

export function getRememberedDroidsExitImpact(): DroidsExitImpact | null {
  return exitImpact;
}

/**
 * Connects to a machine to act on a droid there through
 * `MachineInventory.ensureReady`. Resolves to why it can't be reached,
 * or undefined once connected. `machine` is its inventory entry.
 */
export async function connectRemoteMachine(
  machineId: string,
  machine: MachineEntry | undefined,
  templateNames: ReadonlyMap<string, string>
): Promise<string | undefined> {
  if (machineId === LOCAL_MACHINE_ID) return undefined;
  const name = getDroidMachineName(machineId, machine, templateNames);
  try {
    await getMachineInventory().ensureReady(machineId);
    return undefined;
  } catch (error) {
    logWarn('[DroidsView] Could not connect to a machine', {
      machineId,
      cause: error,
    });
    return error instanceof MachineReadinessError
      ? getMachineReadinessErrorMessage(error, name)
      : getMachineOfflineMessage(machine?.kind, name, error);
  }
}

/**
 * Counts an open of a droid, picked in the Droids view or resumed at launch.
 * `startedAt` is the `performance.now()` the open started at.
 */
export function recordDroidOpen(
  outcome: DroidOpenOutcome,
  executionLocation: DroidExecutionLocation,
  startedAt: number
): void {
  Metrics.addToCounter(Metric.DROIDS_VIEW_DROID_OPEN_COUNT, 1, {
    outcome,
    executionLocation,
    totalDurationMs: Math.round(performance.now() - startedAt),
  });
}

/**
 * Routes a droid on another machine to that machine before it opens: a
 * mission agent is registered on its machine, and a droid another client
 * started is joined. True when it was joined, so a droid that then doesn't
 * open can be forgotten again.
 */
export function prepareDroidToOpen(droid: Droid): boolean {
  const adapter = getTuiDaemonAdapter();
  const { sessionId } = droid;
  if (droid.mission?.kind === MissionV2SessionKind.Agent) {
    // The mission's roster lists the agent, so it is never joined; its
    // listing may have forgotten it since, and an unrouted session opens
    // on this machine's daemon.
    adapter.registerMissionSession(sessionId, droid.machineId);
    return false;
  }
  if (droid.source !== DroidSource.Elsewhere || adapter.ownsDroid(sessionId)) {
    return false;
  }
  adapter.joinDroid(droid);
  return true;
}
