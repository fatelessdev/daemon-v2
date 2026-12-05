import {
  MissionAgentArchive,
  MissionAgentAttentionKind,
  MissionV2SessionKind,
} from '@factory/common/session';
import {
  ConnectionFailureError,
  ConnectionFailureReason,
} from '@factory/daemon-sdk/session';
import { logWarn } from '@factory/logging';
import {
  HttpStatusCode,
  isFetchErrorWithStatus,
  MetaError,
} from '@factory/logging/errors';
import { matchMissionSessionIds } from '@factory/utils/mission';
import {
  getMissionV2SessionTagMetadata,
  getMissionV2SessionTagPointer,
} from '@factory/utils/session';

import { getMissionApiErrorMessage } from '@/api/missions';
import {
  archiveBackendSession,
  readBackendSession,
  unarchiveBackendSession,
} from '@/api/sessions';
import { getRemoteComputerDaemonService } from '@/services/daemon/RemoteComputerDaemonService';
import { locateRemoteSessions } from '@/services/machines/locate';
import { isKnownStopped, isPausedDialFailure } from '@/services/machines/utils';
import {
  listDaemonMissionV2Sessions,
  resolveMissionAgentTarget,
} from '@/services/mission-v2/agents';
import {
  MissionAgentMachineReach,
  MissionMachineUnavailableReason,
  MissionMessageDeliveryFailureReason,
  MissionStorageMode,
} from '@/services/mission-v2/enums';
import { MissionTargetError } from '@/services/mission-v2/errors';
import { getMissionDelegationComputer } from '@/services/mission-v2/machines';
import { getMissionStorageMode } from '@/services/mission-v2/mode';
import { isListedMissionAgentInTurn } from '@/services/mission-v2/roster';
import type {
  MissionAgentArchiveSync,
  MissionAgentRosterEntry,
  MissionAgentTarget,
} from '@/services/mission-v2/types';

import type { Computer } from '@factory/common/api/v0/computers';
import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type { LoadSessionResult } from '@factory/droid-sdk-core/protocol/droid';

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
        ({ archivedAt, identity: owner }) =>
          archivedAt !== null &&
          owner?.kind === MissionV2SessionKind.Agent &&
          owner.missionId === identity.missionId
      )
      .map(({ entry }) => entry.sessionId)
  );
  if (archivedHere !== undefined && others.length === 0) {
    const archived = sessions.find(
      ({ entry }) => entry.sessionId === archivedHere
    )?.entry;
    return {
      sessionId: archivedHere,
      computerId: null,
      templateId: archived?.templateId,
      machineLabel: archived?.machineLabel,
    };
  }
  const local = sessions.find(({ entry }) => entry.sessionId === sessionId);
  if (
    local &&
    local.archivedAt !== null &&
    local.identity?.kind === MissionV2SessionKind.Agent
  ) {
    return undefined;
  }
  if (
    getMissionStorageMode(identity) === MissionStorageMode.SyncOffSingleMachine
  ) {
    return undefined;
  }
  const row = await readBackendSession(sessionId);
  if (!row?.archivedAt || !isMissionAgent(row.tags)) return undefined;
  const [placed] = await locateRemoteSessions([row]);
  const tagged = getMissionV2SessionTagMetadata(row.tags);
  return {
    sessionId,
    computerId: placed?.kind === 'remote' ? placed.machineId : null,
    templateId:
      tagged?.kind === MissionV2SessionKind.Agent
        ? tagged.templateId
        : undefined,
    machineLabel:
      tagged?.kind === MissionV2SessionKind.Agent
        ? tagged.machineLabel
        : undefined,
  };
}

/**
 * The session a SendMessage addresses, `archived` set when the agent was
 * archived with its machine kept, so the message can restore it: as the
 * roster lists it, or found archived on this machine or on the server when
 * the roster leaves it out. The orchestrator alone reaches past the roster.
 */
export async function resolveMissionRecipient(
  identity: MissionV2SessionTagMetadata,
  sessionId: string
): Promise<MissionAgentTarget> {
  try {
    return await resolveMissionAgentTarget({ identity, sessionId });
  } catch (error) {
    // An id several agents match names none of them, archived or not.
    if (
      !(error instanceof MissionTargetError) ||
      error.metadata?.reason !==
        MissionMessageDeliveryFailureReason.UnknownAgent ||
      identity.kind !== MissionV2SessionKind.Orchestrator
    ) {
      throw error;
    }
    const archived = await findArchivedMissionAgent(identity, sessionId);
    if (!archived) throw error;
    return { ...archived, archived: MissionAgentArchive.ComputerKept };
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

/**
 * Why the agent can't be archived now, or undefined when it can, from a
 * listing of it and, when its worker was loaded, that fresh load. A machine
 * running an older Droid doesn't report the load's background work count,
 * and the server doesn't keep it.
 */
export function getBusyReason(
  entry: MissionAgentRosterEntry,
  {
    backgroundWork,
    queuedMessages,
  }: Partial<Pick<LoadSessionResult, 'backgroundWork' | 'queuedMessages'>> = {}
): string | undefined {
  if (entry.waitingOn === MissionAgentAttentionKind.Permission) {
    return 'it is waiting for a tool approval';
  }
  if (entry.waitingOn === MissionAgentAttentionKind.AskUser) {
    return 'it is waiting for the user to answer a question';
  }
  if (entry.waitingOn === 'unknown') {
    return "its pending prompts couldn't be read";
  }
  if (isListedMissionAgentInTurn(entry)) {
    return 'it is still working, or a subagent it started is';
  }
  if (queuedMessages?.length) {
    return 'a message sent to it is queued and has not started yet';
  }
  if (backgroundWork !== undefined && backgroundWork > 0) {
    return 'a background command, Script or subagent it started is still running';
  }
  return undefined;
}

/**
 * Whether a computer its provider last reported stopped answers a dial that
 * doesn't wake it: the report lags a wake until the provider's resume lands.
 */
async function answersWithoutWaking(computer: Computer): Promise<boolean> {
  try {
    await getRemoteComputerDaemonService().connectComputerForView(computer, {
      wake: false,
      passive: true,
      forceFresh: false,
    });
    return true;
  } catch (error) {
    if (isPausedDialFailure(error)) return false;
    throw error;
  }
}

/** These failures mean no hosting daemon can still run the agent. */
export function isGoneMissionAgentComputerError(error: unknown): boolean {
  return (
    error instanceof MetaError &&
    (error.metadata?.reason === MissionMachineUnavailableReason.Deleted ||
      error.metadata?.reason ===
        MissionMachineUnavailableReason.ProvisioningFailed)
  );
}

/**
 * The agent's machine for the daemon calls, unless no daemon can run the
 * agent there: its computer is gone, or stopped as its provider reports and
 * a dial that doesn't wake it confirms.
 */
export async function resolveAgentMachine(computerId: string | null): Promise<
  | { reach: MissionAgentMachineReach.Gone }
  | { reach: MissionAgentMachineReach.Stopped }
  | {
      reach: MissionAgentMachineReach.Reachable;
      /** Undefined for this machine, whose daemon is local. */
      computer: Computer | undefined;
    }
> {
  try {
    const computer = await getMissionDelegationComputer(computerId);
    if (
      computer &&
      isKnownStopped(computer) &&
      !(await answersWithoutWaking(computer))
    ) {
      return { reach: MissionAgentMachineReach.Stopped };
    }
    return { reach: MissionAgentMachineReach.Reachable, computer };
  } catch (error) {
    if (isGoneMissionAgentComputerError(error)) {
      return { reach: MissionAgentMachineReach.Gone };
    }
    throw error;
  }
}

/**
 * The relay's answer for a machine whose daemon isn't connected to it. A
 * connection that dropped or a relay that faltered says nothing about what
 * runs on the machine.
 */
export function isMachineOffline(error: unknown): boolean {
  return (
    error instanceof ConnectionFailureError &&
    error.reason === ConnectionFailureReason.ComputerOffline
  );
}
