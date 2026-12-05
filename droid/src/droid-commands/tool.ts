import { ToolExecutionErrorType } from '@factory/common/session';
import { buildDroidCommandTool } from '@factory/droid-core/tools/definitions/cli';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { ToolAbortError } from '@factory/logging/errors';

import { DroidCommandFailureCode } from '@/droid-commands/enums';
import { DroidCommandError } from '@/droid-commands/errors';
import { loadDroidCommands, runDroidCommand } from '@/droid-commands/runner';
import type {
  DroidCommand,
  DroidCommandRespondent,
} from '@/droid-commands/types';
import { requestPickerSelection } from '@/services/AskUserAnswerStore';
import { emitNotificationHook } from '@/services/hook-utils';
import { withMissionAwaitingUserInput } from '@/services/mission/missionRunnerOperations';
import type {
  BuiltinTuiTool,
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
  ShownToolConfirmation,
} from '@/tools/types';
import { canSessionAskUser } from '@/utils/toolAvailability';

import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

/**
 * What each command prompt shown in a session was derived from, keyed by the
 * details the person saw. Those details carry only the prompt's text over the
 * wire; ToolExecutor and Script hand the same object back as the call's
 * `approvedConfirmation`, so each call runs on its own prompt's state.
 */
export const shownCommandApprovals = new WeakMap<
  ShownToolConfirmation,
  unknown
>();

const FAILURE_ERROR_TYPES: Record<
  DroidCommandFailureCode,
  ToolExecutionErrorType
> = {
  [DroidCommandFailureCode.InvalidInput]:
    ToolExecutionErrorType.InvalidParameterLLMError,
  [DroidCommandFailureCode.InputRequired]:
    ToolExecutionErrorType.InvalidParameterLLMError,
  [DroidCommandFailureCode.NotFound]:
    ToolExecutionErrorType.InvalidParameterLLMError,
  [DroidCommandFailureCode.Unavailable]:
    ToolExecutionErrorType.EnvironmentStateError,
  [DroidCommandFailureCode.InProcessCommand]:
    ToolExecutionErrorType.EnvironmentStateError,
  [DroidCommandFailureCode.ConfirmationRequired]:
    ToolExecutionErrorType.EnvironmentStateError,
  [DroidCommandFailureCode.RequestFailed]:
    ToolExecutionErrorType.ExternalAPIError,
  [DroidCommandFailureCode.ResultTooLarge]:
    ToolExecutionErrorType.InvalidParameterLLMError,
  [DroidCommandFailureCode.PermissionDenied]:
    ToolExecutionErrorType.EnvironmentStateError,
  [DroidCommandFailureCode.UnexpectedError]:
    ToolExecutionErrorType.ToolInternalError,
};

/**
 * The person at this call's session answers the asks of a direct call in the
 * picker. A Script's calls share its tool call id, which keys the open
 * picker, so they ask nobody, as AskUser stays out of Script; nor can anyone
 * answer outside a terminal session or when it has no one to ask.
 */
function sessionRespondent(
  dependencies: CliClientToolDependencies,
  sessionId: string | undefined
): DroidCommandRespondent | undefined {
  const { toolCallId, abortSignal } = dependencies;
  if (dependencies.programmaticExecution === true || !canSessionAskUser())
    return undefined;
  return async (picker, { reopened }) => {
    // Hooks learn the CLI is blocked on the user, as for AskUser and
    // permission prompts; a Ctrl+R reopen is the same prompt. No picker
    // content in the message (CMEK policy).
    if (!reopened) {
      await emitNotificationHook({
        message: 'Factory CLI is asking the user to pick',
        notificationType: 'elicitation_dialog',
        sessionId: dependencies.sessionId,
        abortSignal,
      });
    }
    return await withMissionAwaitingUserInput(() =>
      requestPickerSelection(
        toolCallId,
        { ...picker, toolCallId },
        abortSignal,
        sessionId
      )
    );
  };
}

/** Runs one command for its tool's calls and reports the result as feedback. */
function createDroidCommandExecutor(
  command: DroidCommand
): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  Record<string, unknown>
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      input: Record<string, unknown>
    ): AsyncGenerator<DraftToolFeedback<Record<string, unknown>>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      // buildToolDependencies passes 'unknown' when it finds no session. The
      // run and its asks take this one id.
      const sessionId =
        dependencies.sessionId === 'unknown'
          ? undefined
          : dependencies.sessionId;
      const shown = dependencies.approvedConfirmation;
      let data: Record<string, unknown>;
      try {
        data = await runDroidCommand(command, input, {
          sessionId,
          toolCallId: dependencies.toolCallId,
          goalTurnId: dependencies.attribution?.goalTurnId,
          signal: dependencies.abortSignal,
          workingDirectory: dependencies.workingDirectoryFullPath,
          requestPermission: dependencies.requestPermissionFn,
          respond: sessionRespondent(dependencies, sessionId),
          // No `confirm`: shouldConfirmExecution already approved this call
          // from the command's `confirmation` before the executor ran.
          approved: shown && shownCommandApprovals.get(shown),
        });
      } catch (error) {
        if (!(error instanceof DroidCommandError)) throw error;
        // The model and Script programs read the failure object the CLI
        // prints, so details such as an unanswered ask's choices reach them;
        // the person reads the one-line error.
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: FAILURE_ERROR_TYPES[error.code],
          userError: error.message,
          llmError: JSON.stringify(error),
        };
        return;
      }
      // Returned data is what the command did, even if its call was
      // cancelled meanwhile; runDroidCommand turns anything thrown once the
      // call is cancelled into the cancellation.
      yield { type: DraftToolFeedbackType.Result, isError: false, value: data };
    },
  };
}

/** One tool per command, offered while its group's flag is on. */
export async function loadDroidCommandTools(): Promise<BuiltinTuiTool[]> {
  return (await loadDroidCommands()).map(({ command, enabled }) => ({
    tool: buildDroidCommandTool(command, enabled),
    executorFactory: () => createDroidCommandExecutor(command),
  }));
}
