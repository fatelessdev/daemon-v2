import {
  MissionV2SessionKind,
  ToolExecutionErrorType,
} from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { findErrorCause } from '@factory/utils/errors';
import { matchMissionSessionIds } from '@factory/utils/mission';
import { getMissionV2SessionTagMetadata } from '@factory/utils/session';

import { getMissionApiErrorMessage } from '@/api/missions';
import { MISSION_V2_TOOL_CALLERS } from '@/services/mission-v2/constants';
import {
  MissionToolError,
  MissionToolInputError,
} from '@/services/mission-v2/errors';
import {
  isTopLevelSessionAgent,
  mayCallMissionV2Tool,
} from '@/services/mission-v2/session';
import type {
  MissionV2ToolCaller,
  MissionV2ToolName,
} from '@/services/mission-v2/types';
import { getSessionService } from '@/services/SessionService';
import type { CliClientToolDependencies } from '@/tools/types';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type { DraftToolFeedback } from '@factory/droid-core/tools/types';
import type {
  MissionV2LeadTagMetadata,
  SessionTag,
} from '@factory/droid-sdk-core/protocol/session';

function errorFeedback<TResult>(
  errorType: ToolExecutionErrorType,
  message: string
): DraftToolFeedback<TResult> {
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType,
    userError: message,
    llmError: message,
  };
}

/**
 * The tags of the session the tool runs in. Prefers the context the caller
 * captured at launch so an asynchronous program never reads a different
 * ambient session's tags.
 */
export function readMissionSessionTags(
  dependencies: CliClientToolDependencies
): SessionTag[] | undefined {
  return dependencies.sessionExecutionContext
    ? dependencies.sessionExecutionContext.sessionTags
    : getSessionService().getCurrentSessionTags();
}

function isTopLevelOnlyTool(toolName: MissionV2ToolName): boolean {
  const callers: readonly MissionV2SessionKind[] =
    MISSION_V2_TOOL_CALLERS[toolName];
  return callers.every((kind) => kind === MissionV2SessionKind.TopLevel);
}

export function readMissionIdentity(
  dependencies: CliClientToolDependencies
): MissionV2SessionTagMetadata | undefined {
  return getMissionV2SessionTagMetadata(readMissionSessionTags(dependencies));
}

/**
 * The live placement and model settings of a session that leads agents, a
 * workstream's orchestrator or the user's top-level session, read from its
 * own session: a Script keeps running after another session becomes the
 * ambient one, so only the lead's session id says whose settings apply.
 */
export function readLiveMissionLeadIdentity(
  identity: MissionV2LeadTagMetadata
): MissionV2LeadTagMetadata {
  const liveIdentity = getMissionV2SessionTagMetadata(
    getSessionService().getSessionTags(identity.missionId)
  );
  if (
    liveIdentity?.kind === identity.kind &&
    liveIdentity.missionId === identity.missionId
  ) {
    return liveIdentity;
  }
  throw identity.kind === MissionV2SessionKind.Orchestrator
    ? new MetaError("The workstream orchestrator's settings can't be read", {
        missionId: identity.missionId,
        reason: 'orchestrator_settings_unreadable',
      })
    : new MetaError("The Personal Partner's settings can't be read", {
        missionId: identity.missionId,
        reason: 'top_level_settings_unreadable',
      });
}

/**
 * Runs one mission tool body against the session's mission identity. The
 * catalog already hides these tools outside missions; this is the execution
 * gate, so a stale catalog or a forged call still cannot reach the API.
 */
export async function* runMissionTool<TName extends MissionV2ToolName, TResult>(
  dependencies: CliClientToolDependencies,
  options: {
    toolName: TName;
    /** The session the tool addresses; agents may only address their orchestrator. */
    recipientSessionId?: string;
    /** Called when the gate refuses `recipientSessionId`. */
    onRecipientRejected?: () => void;
    action: (identity: MissionV2ToolCaller<TName>) => Promise<TResult>;
  }
): AsyncGenerator<DraftToolFeedback<TResult>> {
  if (dependencies.abortSignal?.aborted) {
    throw new ToolAbortError();
  }
  const identity = readMissionIdentity(dependencies);
  if (!identity) {
    yield errorFeedback(
      ToolExecutionErrorType.InvalidParameterLLMError,
      'This session is not part of a workstream, so workstream tools are unavailable here.'
    );
    return;
  }
  // Read before the caller check narrows `identity` to a type that hides `kind`.
  const caller: MissionV2SessionTagMetadata = identity;
  const tags = readMissionSessionTags(dependencies);
  if (!mayCallMissionV2Tool(options.toolName, identity, tags)) {
    yield errorFeedback(
      ToolExecutionErrorType.InvalidParameterLLMError,
      identity.kind === MissionV2SessionKind.TopLevel
        ? 'This tool is not available in a Personal Partner session.'
        : isTopLevelOnlyTool(options.toolName)
          ? 'This tool is only available in a Personal Partner session.'
          : isTopLevelSessionAgent(identity, tags)
            ? 'The Personal Partner that started you hears each turn you finish, so there is no SendMessage here. End your turn with a short summary of what changed, where, how it was verified and what remains.'
            : 'Only the workstream orchestrator can use this tool; report to the orchestrator with SendMessage instead.'
    );
    return;
  }
  if (
    caller.kind === MissionV2SessionKind.Agent &&
    options.recipientSessionId !== undefined &&
    matchMissionSessionIds(options.recipientSessionId, [caller.missionId])
      .length === 0
  ) {
    options.onRecipientRejected?.();
    yield errorFeedback(
      ToolExecutionErrorType.InvalidParameterLLMError,
      `Workstream agents may only send messages to their orchestrator (session ${caller.missionId}).`
    );
    return;
  }
  try {
    const value = await options.action(identity);
    yield { type: DraftToolFeedbackType.Result, isError: false, value };
  } catch (error) {
    if (error instanceof ToolAbortError) throw error;
    const missionError = findErrorCause(
      error,
      (cause) => cause instanceof MissionToolError
    );
    yield errorFeedback(
      missionError instanceof MissionToolInputError
        ? ToolExecutionErrorType.InvalidParameterLLMError
        : ToolExecutionErrorType.ToolInternalError,
      missionError instanceof MissionToolError
        ? missionError.toolMessage
        : getMissionApiErrorMessage(error)
    );
  }
}
