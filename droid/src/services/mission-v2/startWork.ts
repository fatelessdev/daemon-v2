import { SessionPrivacyLevel } from '@factory/common/session';
import {
  buildStartedByTopLevelTag,
  MissionMachineTargetKind,
} from '@factory/droid-sdk-core/protocol/session';
import { DroidInteractionMode } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getComputerStartFolder } from '@factory/utils/computers';
import {
  buildMissionOrchestratorTags,
  getAmbientModeSessionTags,
  isAmbientModeOffForSession,
} from '@factory/utils/session';

import { getComputerById } from '@/api/computer';
import { getMissionApiErrorMessage, setSessionWatch } from '@/api/missions';
import { SESSION_WATCHES_UNAVAILABLE } from '@/constants/constants';
import { relayClientCapabilities } from '@/services/askUser/queuedAskUser';
import {
  getMissionComputer,
  getMissionLocalComputerId,
} from '@/services/mission-v2/machines';
import {
  readCallerRunSettings,
  startDelegatedSession,
} from '@/services/mission-v2/startSession';
import type { MissionV2ToolCaller } from '@/services/mission-v2/types';
import type { CliClientToolDependencies } from '@/tools/types';
import { generateUUID } from '@/utils/uuid';

import type { Computer } from '@factory/common/api/v0/computers';
import type {
  StartSessionInput,
  StartedWorkResult,
  StartWorkstreamInput,
} from '@factory/droid-core/tools/definitions';
import type {
  MissionMachine,
  SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
import type { TOOL_LLM_ID_START_SESSION } from '@factory/droid-sdk-core/protocol/tools';

type TopLevelCaller = MissionV2ToolCaller<typeof TOOL_LLM_ID_START_SESSION>;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The computer new work runs on: the top-level session's own unless the
 * model names another. The backend reads a computer only for a caller who
 * may use it, so a computer that is not the user's reads as missing.
 */
async function resolveStartComputer(computerId: string | undefined): Promise<{
  computer: Computer | undefined;
  computerId: string | null;
}> {
  const localComputerId = await getMissionLocalComputerId();
  if (computerId === undefined || computerId === localComputerId) {
    return { computer: undefined, computerId: localComputerId ?? null };
  }
  try {
    return { computer: await getMissionComputer(computerId), computerId };
  } catch (error) {
    throw new MetaError(
      `Computer ${computerId} can't take new work: ${errorText(error)}`,
      { computerId, reason: 'start_computer_unavailable', cause: error }
    );
  }
}

/** The machines a workstream may run agents on, as its orchestrator tag stores them. */
async function toWorkstreamMachines(
  machines: StartWorkstreamInput['machines']
): Promise<MissionMachine[] | undefined> {
  if (!machines) return undefined;
  return await Promise.all(
    machines.map(
      async ({ label, target, description }): Promise<MissionMachine> => {
        if (
          target.kind === MissionMachineTargetKind.Computer &&
          !(await getComputerById(target.computerId))
        ) {
          throw new MetaError(
            `A workstream machine names computer ${target.computerId}, which is not one of the user's computers.`,
            {
              computerId: target.computerId,
              reason: 'unknown_machine_computer',
            }
          );
        }
        return { label, target, ...(description && { description }) };
      }
    )
  );
}

/**
 * Puts work on the top-level session's watch list, unless the model opted
 * out, before its opening prompt is sent, so the watch hears its first turn
 * end. Best-effort: the work starts either way, so a failed watch is
 * reported, not thrown.
 */
export async function watchStartingWork(
  identity: TopLevelCaller,
  sessionId: string,
  watch: boolean | undefined
): Promise<Pick<StartedWorkResult, 'watching' | 'watchNote'>> {
  if (watch === false) return { watching: false };
  try {
    await setSessionWatch({
      topLevelSessionId: identity.missionId,
      sessionId,
      watching: true,
    });
    return { watching: true };
  } catch (error) {
    logWarn("[Tool] Couldn't watch started work", { cause: error });
    const reason = getMissionApiErrorMessage(error);
    return {
      watching: false,
      // Watch would be refused the same way, so there is nothing to retry.
      watchNote:
        reason === SESSION_WATCHES_UNAVAILABLE
          ? "It started, but this deployment can't watch sessions; tell the user."
          : `It started, but couldn't be watched (${reason.replace(/\.$/, '')}). Call Watch to try again.`,
    };
  }
}

/** Takes back the watch of work that was never created; best-effort. */
export async function unwatchFailedWork(
  identity: TopLevelCaller,
  sessionId: string
): Promise<void> {
  try {
    await setSessionWatch({
      topLevelSessionId: identity.missionId,
      sessionId,
      watching: false,
    });
  } catch (error) {
    logWarn("[Tool] Couldn't remove the watch of work that failed to start", {
      cause: error,
    });
  }
}

/**
 * Starts a session the user owns on behalf of their top-level session. It
 * is not the top-level session's child: no calling session links them, and
 * only the started-by marker records where it came from.
 */
async function startOwnedSession({
  identity,
  dependencies,
  computerId: requestedComputerId,
  workingDirectory,
  title,
  prompt,
  interactionMode,
  privacyLevel,
  tags,
  watch,
}: {
  identity: TopLevelCaller;
  dependencies: CliClientToolDependencies;
  computerId: string | undefined;
  workingDirectory: string | undefined;
  title: string | undefined;
  prompt: string;
  interactionMode: DroidInteractionMode;
  privacyLevel: SessionPrivacyLevel | undefined;
  tags: (sessionId: string) => SessionTag[];
  watch: boolean | undefined;
}): Promise<StartedWorkResult> {
  const settings = readCallerRunSettings(dependencies);
  const { computer, computerId } =
    await resolveStartComputer(requestedComputerId);
  const sessionId = generateUUID();
  const where = computerId ? `computer ${computerId}` : 'this computer';
  const watched = await watchStartingWork(identity, sessionId, watch);
  let created = false;
  try {
    await startDelegatedSession({
      computer,
      dependencies,
      session: {
        sessionId,
        cwd:
          workingDirectory ??
          (computer
            ? getComputerStartFolder(computer)
            : dependencies.workingDirectoryFullPath),
        ...(title !== undefined && { title }),
        tags: [
          ...tags(sessionId),
          buildStartedByTopLevelTag(identity.missionId),
          ...getAmbientModeSessionTags(
            !isAmbientModeOffForSession(settings.callerTags)
          ),
        ],
        ...(privacyLevel !== undefined && { privacyLevel }),
        interactionMode,
        autonomyLevel: settings.autonomyLevel,
        autoRejectPermissionRequests: settings.autoRejectPermissionRequests,
        ...(settings.disableBuiltinSkills !== undefined && {
          disableBuiltinSkills: settings.disableBuiltinSkills,
        }),
        sessionSource: settings.sessionSource,
        sessionLocation: settings.sessionLocation,
        clientCapabilities: relayClientCapabilities(identity.missionId),
      },
      openingPrompt: prompt,
      onCreated: () => {
        created = true;
      },
      errors: {
        hostResourcesExhausted: (cause, createdSessionId) =>
          new MetaError(
            createdSessionId
              ? `Session ${createdSessionId} was created on ${where}, but its opening prompt was not delivered because the computer ran out of disk space, memory, or another host resource. Do not start it again.`
              : `Nothing was started: ${where} ran out of disk space, memory, or another host resource. Free resources there or pick another computer.`,
            {
              computerId: computerId ?? undefined,
              sessionId,
              reason: 'host_resources_exhausted',
              cause,
            }
          ),
        openingPromptUndelivered: (cause) =>
          new MetaError(
            `Session ${sessionId} was created on ${where}, but its opening prompt was not delivered: ${errorText(cause)}. Do not start it again; it is listed by ListSessions.`,
            {
              computerId: computerId ?? undefined,
              sessionId,
              reason: 'opening_prompt_undelivered',
              cause,
            }
          ),
      },
    });
  } catch (error) {
    // A created session may be running even when its opening prompt failed,
    // and the error says to follow it rather than start it again.
    if (watched.watching && !created) {
      await unwatchFailedWork(identity, sessionId);
    }
    throw error;
  }
  return { sessionId, computerId, ...watched };
}

export async function startSessionForUser({
  identity,
  dependencies,
  parameters,
}: {
  identity: TopLevelCaller;
  dependencies: CliClientToolDependencies;
  parameters: StartSessionInput;
}): Promise<StartedWorkResult> {
  return await startOwnedSession({
    identity,
    dependencies,
    computerId: parameters.computerId,
    workingDirectory: parameters.workingDirectory,
    title: parameters.title,
    prompt: parameters.prompt,
    interactionMode: DroidInteractionMode.Auto,
    // Left to the organization's default visibility, as a session the user
    // starts is.
    privacyLevel: undefined,
    tags: () => [],
    watch: parameters.watch,
  });
}

export async function startWorkstreamForUser({
  identity,
  dependencies,
  parameters,
}: {
  identity: TopLevelCaller;
  dependencies: CliClientToolDependencies;
  parameters: StartWorkstreamInput;
}): Promise<StartedWorkResult> {
  const machines = await toWorkstreamMachines(parameters.machines);
  return await startOwnedSession({
    identity,
    dependencies,
    computerId: parameters.target?.computerId,
    workingDirectory: parameters.target?.workingDirectory,
    title: parameters.title,
    prompt: parameters.brief,
    interactionMode: DroidInteractionMode.Mission,
    // Workstreams are always private, whoever starts them.
    privacyLevel: SessionPrivacyLevel.Private,
    tags: (sessionId) => buildMissionOrchestratorTags({ sessionId, machines }),
    watch: parameters.watch,
  });
}
