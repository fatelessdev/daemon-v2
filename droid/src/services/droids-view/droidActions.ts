import {
  MissionV2SessionKind,
  SESSION_TAG_BTW_FORK,
} from '@factory/common/session';
import { DaemonClient, JsonRpcRequestError } from '@factory/daemon-sdk';
import { ConnectionFailureError } from '@factory/daemon-sdk/session';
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
  findLocalDroidMatches,
  getDroidsExitImpact,
  getRemoteDaemonMachineId,
  isDroidsViewEnabled,
  mergeElsewhereDroids,
  readSubagentInvocation,
  whenDroidsViewFlagLatched,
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
  DroidToOpen,
  DroidsExitImpact,
  StopDroidOptions,
} from '@/services/droids-view/types';
import { MachineReadinessError } from '@/services/machines/errors';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import { getUnclaimedTemplateLaunchSessionIds } from '@/services/machines/TemplateComputerLaunch';
import type { MachineEntry } from '@/services/machines/types';
import {
  describeFailure,
  isTaskTemplateComputer,
  isTaskTemplateMachine,
} from '@/services/machines/utils';
import { syncMissionSessionTitle } from '@/services/mission-v2/session';
import { getSessionService } from '@/services/SessionService';
import { TaskGenerationCloseOutcome } from '@/services/task-invocations/enums';
import {
  cancelActiveTaskDescendants,
  stopTaskInvocation,
} from '@/services/task-invocations/taskCancellation';
import {
  getTaskInvocationDescendantIds,
  isResumableTaskInvocationStatus,
} from '@/services/task-invocations/taskInvocationStore';
import { getSessionStateTaskParentId } from '@/utils/sessionBackedTaskState';

/**
 * Whether the Task ledger lists `id` under `sessionId`'s subagents, finished
 * ones too; true when it cannot be read, so a switch asking is refused.
 */
function isSubagentOf(sessionId: string, id: string): boolean {
  try {
    return getTaskInvocationDescendantIds(sessionId).includes(id);
  } catch (error) {
    logWarn('[DroidsView] Could not read the subagents a stop closes', {
      sessionId,
      cause: error,
    });
    return true;
  }
}

/**
 * This machine's sessions that match a filter's search of older droids, from
 * the session index /sessions lists. Undefined when the index can't be read.
 */
export async function searchLocalDroids(
  query: string
): Promise<Droid[] | undefined> {
  try {
    const sessions = await getSessionService().getAllNonEmptySessions({
      fetchOutsideCWD: true,
    });
    return findLocalDroidMatches(sessions, query);
  } catch (error) {
    logWarn('[DroidsView] Could not search the sessions on this machine', {
      cause: error,
    });
    return undefined;
  }
}

/**
 * Stops a droid and its subagents. On a subagent, stops only that subagent:
 * a background one is closed like TaskStop does, and its parent is told the
 * user stopped it; a foreground one, or a finished one the user went on
 * talking to, is interrupted, and its parent keeps going. Like TaskStop, a
 * subagent that could not be stopped does not keep the droid itself running,
 * but the stop is reported as failed. The Task ledger names this host's
 * subagents; session state names those whose ledger lives on another
 * computer, as the roster lists them, and the Droids view names those another
 * client started. The whole subtree stays off screen until the stop settles,
 * and the screen leaves it first.
 */
export async function stopDroid(
  droid: DroidActionTarget,
  { showSession, handsBackQueue = false }: StopDroidOptions
): Promise<void> {
  const { sessionId } = droid;
  const machineId = getRemoteDaemonMachineId(droid.machineId);
  const adapter = getTuiDaemonAdapter();
  const { keepOffScreen } = adapter.screenSwitches;
  const endStop = adapter.startDroidStop(sessionId, { handsBackQueue });
  try {
    const parentSessionId =
      readSubagentInvocation(sessionId)?.parentSessionId ??
      getSessionStateTaskParentId(
        adapter.getSessionStateManager(),
        sessionId
      ) ??
      adapter.getDroidParentSessionId(sessionId);
    const isSubagent = parentSessionId !== undefined;
    // A top-level droid is only interrupted, so it stays openable. A subagent
    // can start, or a finished one resume, while the stop goes on: read live.
    const closes = (id: string) =>
      (isSubagent && id === sessionId) || isSubagentOf(sessionId, id);
    const getCurrentSessionId = () => getSessionService().getCurrentSessionId();
    await keepOffScreen(closes, getCurrentSessionId, async (onScreen) => {
      // The screen leaves the session on it when the stop closes it; a stop
      // whose screen cannot leave cannot go ahead.
      if (onScreen !== null && closes(onScreen)) {
        let cause: unknown;
        const shown = await showSession(parentSessionId ?? sessionId).catch(
          (error: unknown) => {
            cause = error;
            return false;
          }
        );
        if (!shown) {
          throw new MetaError('The subagent could not be stopped', {
            sessionId,
            cause,
          });
        }
      }
      if (!isSubagent) {
        await adapter.interruptSession(sessionId, machineId);
        const { didAnyStopFail } = await cancelActiveTaskDescendants(sessionId);
        if (didAnyStopFail) {
          throw new MetaError('A subagent could not be stopped', { sessionId });
        }
        return;
      }
      const descendants = await cancelActiveTaskDescendants(sessionId);
      // A resume during that cleanup can replace the generation to stop.
      const latest = readSubagentInvocation(sessionId);
      const stop =
        latest?.runInBackground &&
        isResumableTaskInvocationStatus(latest.status)
          ? await stopTaskInvocation(latest, { stoppedByUser: true })
          : undefined;
      // One not closed as a background generation runs as a conversation.
      if (!stop || stop.outcome === TaskGenerationCloseOutcome.Finished) {
        await adapter.interruptSession(sessionId, machineId);
      }
      if (stop?.didStopFail || descendants.didAnyStopFail) {
        throw new MetaError('The subagent could not be stopped', { sessionId });
      }
    });
  } finally {
    endStop();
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
 * whether the daemon holds any other session, archived ones included. The
 * page is strict, so the sessions checked stay within the limit even when many
 * share its last instant; a listing past it counts as holding others, since
 * the sessions past it are never read.
 */
async function readComputerSessions(
  sessionId: string,
  machineId: string
): Promise<{ own: string[]; holdsOthers: boolean }> {
  const controller = await getMachineInventory().getController(machineId);
  const { sessions, hasMore } = await controller.listAvailableSessions({
    includeArchived: true,
    limit: TEMPLATE_COMPUTER_SESSION_LIMIT,
    strictPage: {},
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
  {
    running,
    showSession,
  }: Pick<StopDroidOptions, 'showSession'> & {
    running: boolean;
  }
): Promise<ArchivedComputer> {
  if (running) await stopDroid(droid, { showSession });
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
        errorMessage: error.telemetryMessage,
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
 * Restores an archived droid on its machine's daemon, which lists it again
 * and syncs the backend row. There is no backend-only path: a droid whose
 * machine can't restore it has nothing to open, so the failure surfaces.
 */
export async function unarchiveDroid(droid: DroidActionTarget): Promise<void> {
  await getTuiDaemonAdapter().unarchiveSession(
    droid.sessionId,
    getRemoteDaemonMachineId(droid.machineId)
  );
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
 * Tells a mission's orchestrator, on its machine, the title a person gave one
 * of its agents. A rename lands on the agent's own machine, and while the
 * server stores no titles, the orchestrator's records are how other clients
 * name the agent. Never fails: the rename stands either way.
 */
export async function recordMissionAgentRename({
  orchestrator,
  agentSessionId,
  title,
}: {
  orchestrator: DroidActionTarget;
  agentSessionId: string;
  title: string;
}): Promise<void> {
  try {
    await getTuiDaemonAdapter().recordMissionAgentTitle(
      { missionId: orchestrator.sessionId, agentSessionId, title },
      getRemoteDaemonMachineId(orchestrator.machineId)
    );
  } catch (error) {
    // A daemon from before agent title records can't keep one.
    if (DaemonClient.isUnsupportedMethodFailure(error)) return;
    logWarn("[DroidsView] Couldn't tell the orchestrator of an agent rename", {
      sessionId: agentSessionId,
      cause: error,
    });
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
    const readiness =
      error instanceof MachineReadinessError ? error : undefined;
    const failure = readiness ? readiness.cause : error;
    logWarn('[DroidsView] Could not connect to a machine', {
      machineId,
      reason: readiness?.reason,
      failureReason:
        failure instanceof ConnectionFailureError ? failure.reason : undefined,
      ...(failure !== undefined && describeFailure(failure)),
    });
    return readiness
      ? getMachineReadinessErrorMessage(readiness, name)
      : getMachineOfflineMessage(machine?.kind, name, error);
  }
}

/**
 * Counts an open of a droid: picked in the Droids view, resumed at launch, or
 * opened in place on another machine. `startedAt` is the
 * `performance.now()` the open started at.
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
 * Readies a droid to load on its machine, once that machine is connected.
 * An archived droid is restored first, since its daemon refuses to load it.
 * The droid is then routed to its machine, once the Droids view flag that
 * routing reads has latched: a mission agent is registered there, and a
 * droid another client started is joined. Routes nothing when `stillWanted`
 * turned false meanwhile. True when it was joined, so a droid that then
 * doesn't open can be forgotten again.
 */
export async function prepareDroidToOpen(
  droid: DroidToOpen,
  stillWanted: () => boolean
): Promise<boolean> {
  if (droid.archivedAt) await unarchiveDroid(droid);
  await whenDroidsViewFlagLatched();
  if (!stillWanted()) return false;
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
