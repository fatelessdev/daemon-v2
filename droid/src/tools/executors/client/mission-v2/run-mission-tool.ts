import {
  MissionV2SessionKind,
  ToolExecutionErrorType,
} from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { ToolAbortError } from '@factory/logging/errors';
import { getMissionV2SessionTagMetadata } from '@factory/utils/session';

import { getMissionApiErrorMessage } from '@/api/missions';
import { matchMissionSessionIds } from '@/services/mission-v2/agents';
import { MissionTargetError } from '@/services/mission-v2/errors';
import { getSessionService } from '@/services/SessionService';
import type { CliClientToolDependencies } from '@/tools/types';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type { DraftToolFeedback } from '@factory/droid-core/tools/types';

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
 * The mission identity the executing session carries. Prefers the context the
 * caller captured at launch so an asynchronous program never reads a different
 * ambient session's tags.
 */
export function readMissionIdentity(
  dependencies: CliClientToolDependencies
): MissionV2SessionTagMetadata | undefined {
  const tags = dependencies.sessionExecutionContext
    ? dependencies.sessionExecutionContext.sessionTags
    : getSessionService().getCurrentSessionTags();
  return getMissionV2SessionTagMetadata(tags);
}

/**
 * Runs one mission tool body against the session's mission identity. The
 * catalog already hides these tools outside missions; this is the execution
 * gate, so a stale catalog or a forged call still cannot reach the API.
 */
export async function* runMissionTool<TResult>(
  dependencies: CliClientToolDependencies,
  options: {
    allowedKinds: readonly MissionV2SessionKind[];
    /** The session the tool addresses; agents may only address their orchestrator. */
    recipientSessionId?: string;
    /** Called when the gate refuses `recipientSessionId`. */
    onRecipientRejected?: () => void;
    action: (identity: MissionV2SessionTagMetadata) => Promise<TResult>;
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
  if (!options.allowedKinds.includes(identity.kind)) {
    yield errorFeedback(
      ToolExecutionErrorType.InvalidParameterLLMError,
      'Only the workstream orchestrator can use this tool; report to the orchestrator with SendMessage instead.'
    );
    return;
  }
  if (
    identity.kind === MissionV2SessionKind.Agent &&
    options.recipientSessionId !== undefined &&
    matchMissionSessionIds(options.recipientSessionId, [identity.missionId])
      .length === 0
  ) {
    options.onRecipientRejected?.();
    yield errorFeedback(
      ToolExecutionErrorType.InvalidParameterLLMError,
      `Workstream agents may only send messages to their orchestrator (session ${identity.missionId}).`
    );
    return;
  }
  try {
    const value = await options.action(identity);
    yield { type: DraftToolFeedbackType.Result, isError: false, value };
  } catch (error) {
    if (error instanceof ToolAbortError) throw error;
    yield errorFeedback(
      ToolExecutionErrorType.ToolInternalError,
      error instanceof MissionTargetError
        ? error.toolMessage
        : getMissionApiErrorMessage(error)
    );
  }
}
