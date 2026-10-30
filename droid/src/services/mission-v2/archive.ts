import { MissionV2SessionKind } from '@factory/common/session';
import { logWarn } from '@factory/logging';
import {
  HttpStatusCode,
  isFetchErrorWithStatus,
} from '@factory/logging/errors';
import { getMissionV2SessionTagPointer } from '@factory/utils/session';

import { getMissionApiErrorMessage } from '@/api/missions';
import {
  archiveBackendSession,
  readBackendSession,
  unarchiveBackendSession,
} from '@/api/sessions';
import {
  createMissionMachineResolver,
  listDaemonMissionV2Sessions,
  matchMissionSessionIds,
  resolveMissionAgentTarget,
} from '@/services/mission-v2/agents';
import { MissionStorageMode } from '@/services/mission-v2/enums';
import { MissionTargetError } from '@/services/mission-v2/errors';
import { getMissionStorageMode } from '@/services/mission-v2/mode';
import type {
  MissionAgentArchiveSync,
  MissionAgentTarget,
} from '@/services/mission-v2/types';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';

/**
 * A mission agent the roster leaves out because its session is archived, as
 * a server that predates archived listings does: this machine's daemon,
 * which lists archived sessions, else the agent's own server record.
 * Undefined when neither knows the session as one of this mission's agents.
 */
async function findArchivedMissionAgent(
  identity: MissionV2SessionTagMetadata,
  sessionId: string
): Promise<MissionAgentTarget | undefined> {
  const isMissionAgent = (
    tags: Parameters<typeof getMissionV2SessionTagPointer>[0]
  ) => {
    const pointer = getMissionV2SessionTagPointer(tags);
    return (
      pointer?.kind === MissionV2SessionKind.Agent &&
      pointer.missionId === identity.missionId
    );
  };
  const sessions = await listDaemonMissionV2Sessions();
  const [archivedHere, ...others] = matchMissionSessionIds(
    sessionId,
    sessions
      .filter(
        ({ archived, identity: owner }) =>
          archived &&
          owner?.kind === MissionV2SessionKind.Agent &&
          owner.missionId === identity.missionId
      )
      .map(({ entry }) => entry.sessionId)
  );
  if (archivedHere !== undefined && others.length === 0) {
    return { sessionId: archivedHere, computerId: null };
  }
  const local = sessions.find(({ entry }) => entry.sessionId === sessionId);
  if (local?.archived && local.identity?.kind === MissionV2SessionKind.Agent) {
    return undefined;
  }
  if (
    getMissionStorageMode(identity) === MissionStorageMode.SyncOffSingleMachine
  ) {
    return undefined;
  }
  const [row, resolveMachine] = await Promise.all([
    readBackendSession(sessionId),
    createMissionMachineResolver(),
  ]);
  if (!row?.archivedAt || !isMissionAgent(row.tags)) return undefined;
  return { sessionId, computerId: resolveMachine(row) ?? null };
}

/**
 * The session a SendMessage addresses. The orchestrator can also reach an
 * archived agent the roster leaves out, so the message can restore it;
 * `archived` says it was found that way, archived on this machine or on
 * the server.
 */
export async function resolveMissionRecipient(
  identity: MissionV2SessionTagMetadata,
  sessionId: string
): Promise<MissionAgentTarget & { archived: boolean }> {
  try {
    return {
      ...(await resolveMissionAgentTarget({ identity, sessionId })),
      archived: false,
    };
  } catch (error) {
    // An id several agents match names none of them, archived or not.
    if (
      !(error instanceof MissionTargetError) ||
      error.metadata?.reason !== 'unknown_agent' ||
      identity.kind !== MissionV2SessionKind.Orchestrator
    ) {
      throw error;
    }
    const archived = await findArchivedMissionAgent(identity, sessionId);
    if (!archived) throw error;
    return { ...archived, archived: true };
  }
}

/**
 * Writes an agent's archive or restore to the server where the mission's
 * roster is listed from it, as in every storage mode but a single machine
 * with Cloud Sync off. The agent's daemon mirrors its own archive only while
 * Cloud Sync is on there, which a mission listed from the server can't rely
 * on. A server without the session has nothing to change. Never throws.
 */
export async function syncMissionAgentArchive(
  identity: MissionV2SessionTagMetadata,
  sessionId: string,
  { archived }: { archived: boolean }
): Promise<MissionAgentArchiveSync> {
  if (
    getMissionStorageMode(identity) === MissionStorageMode.SyncOffSingleMachine
  ) {
    return { synced: true };
  }
  try {
    await (archived
      ? archiveBackendSession(sessionId)
      : unarchiveBackendSession(sessionId));
    return { synced: true };
  } catch (error) {
    if (isFetchErrorWithStatus(error, [HttpStatusCode.NotFound])) {
      return { synced: true };
    }
    logWarn("[MissionV2] Couldn't write an agent's archive to the server", {
      missionId: identity.missionId,
      sessionId,
      value: archived,
      cause: error,
    });
    return { synced: false, reason: getMissionApiErrorMessage(error) };
  }
}
