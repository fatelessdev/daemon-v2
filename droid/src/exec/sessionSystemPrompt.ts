import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import { hasExecSessionTag } from '@factory/utils/session';

import { resolveSessionSystemPrompt } from '@/hooks/buildSystemMessageBlocks';
import { MISSION_EXEC_SYSTEM_PROMPT } from '@/hooks/constants';
import { getExecSystemPrompt, getSystemPrompt } from '@/hooks/systemPrompt';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import {
  getOrchestratorSystemPrompt,
  getWorkerSystemPrompt,
} from '@/services/mission/prompts';
import { getDecompSessionTypeFromTags } from '@/services/mission/sessionTags';
import {
  getHackbotHeadlessBasePrompt,
  isHackbotSession,
} from '@/services/mission-v2/profile';
import { getSessionService } from '@/services/SessionService';

/** The base prompt of `droid exec --mission`, the headless orchestrator. */
export function getMissionExecSystemPrompt(): string {
  return `${MISSION_EXEC_SYSTEM_PROMPT}\n\n${getOrchestratorSystemPrompt()}`;
}

/**
 * Resolve a JSON-RPC session's behavioral prompt for the next turn.
 *
 * The base prompt is derived from session tags rather than carried on the
 * wire, so it always matches the running binary and survives resume; only a
 * caller-supplied {@link SystemPromptConfig} (persisted in session settings) can
 * replace or extend it.
 */
export function resolveTurnSystemPrompt(
  sessionId: string | null
): string | undefined {
  const sessionService = getSessionService();
  // Daemon (Hackbot HQ): a Hackbot session runs on its own headless prompt.
  if (isHackbotSession(sessionService)) {
    return resolveSessionSystemPrompt(getHackbotHeadlessBasePrompt());
  }
  const sessionTags = sessionService.getCurrentSessionTags();
  const decompSessionType = getDecompSessionTypeFromTags(sessionTags);
  const missionId =
    decompSessionType === DecompSessionType.Worker
      ? sessionService.getDecompMissionId()
      : undefined;
  const missionFileService = missionId
    ? getMissionFileService(missionId)
    : null;
  const missionDir = missionFileService?.getMissionDir();
  const workerSessionId =
    decompSessionType === DecompSessionType.Worker
      ? (sessionId ?? undefined)
      : undefined;
  const feature = workerSessionId
    ? (missionFileService?.getFeatureForWorkerSessionSync(workerSessionId) ??
      undefined)
    : undefined;
  const override: string | undefined =
    decompSessionType === DecompSessionType.Orchestrator
      ? `${getSystemPrompt()}\n\n${getOrchestratorSystemPrompt()}`
      : decompSessionType === DecompSessionType.Worker
        ? `${getExecSystemPrompt()}\n\n${getWorkerSystemPrompt(missionDir, feature)}`
        : hasExecSessionTag(sessionTags)
          ? getExecSystemPrompt()
          : undefined;

  return resolveSessionSystemPrompt(override);
}
