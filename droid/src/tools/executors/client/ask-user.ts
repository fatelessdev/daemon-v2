import { ToolExecutionErrorType } from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { MetaError, ToolAbortError } from '@factory/logging/errors';

import { requestAskUserAnswers } from '@/services/AskUserAnswerStore';
import { emitNotificationHook } from '@/services/hook-utils';
import { withMissionAwaitingUserInput } from '@/services/mission/missionRunnerOperations';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import { parseAskUserQuestionnaire } from '@/utils/askUser/parseQuestionnaire';

import type { AskUserToolInput } from '@factory/droid-core/tools/definitions/cli';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class AskUserExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  AskUserToolInput
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: AskUserToolInput
  ): AsyncGenerator<DraftToolFeedback<string>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    let parsed;
    try {
      parsed = parseAskUserQuestionnaire(parameters.questionnaire);
    } catch (error) {
      let message = 'Invalid questionnaire format';
      if (error instanceof MetaError && error.metadata) {
        const { line, message: expected } = error.metadata as {
          line?: string;
          message?: string;
        };
        message =
          `Invalid AskUser questionnaire format at line ${line || '?'}: ${expected || ''}`.trim();
      } else if (error instanceof Error) {
        message = error.message;
      }
      yield this.error(
        ToolExecutionErrorType.InvalidParameterLLMError,
        message,
        'Invalid AskUser parameters'
      );
      return;
    }

    const toolCallId = dependencies.toolCallId;

    // Notify hooks that the CLI is blocked on user input before showing the
    // questionnaire, matching the permission_prompt emit in ToolExecutor.
    // No question content in the message (CMEK policy).
    await emitNotificationHook({
      message: `Factory CLI is asking the user ${parsed.questions.length} question(s)`,
      notificationType: 'elicitation_dialog',
      sessionId: dependencies.sessionId,
    });

    // Request answers from UI - this will wait until user completes the
    // questionnaire. A mission orchestrator turn flips the mission to
    // AwaitingInput for the duration of the wait so clients surface that the
    // run is blocked on the user.
    let answers;
    try {
      answers = await withMissionAwaitingUserInput(() =>
        requestAskUserAnswers(
          toolCallId,
          parsed.questions,
          dependencies.abortSignal,
          dependencies.sessionId,
          dependencies.onRespondedBy
        )
      );
    } catch (error) {
      if (error instanceof ToolAbortError) {
        throw error;
      }
      yield this.error(
        ToolExecutionErrorType.EnvironmentStateError,
        error instanceof Error ? error.message : 'User cancelled AskUser',
        'AskUser cancelled'
      );
      return;
    }

    if (answers.length !== parsed.questions.length) {
      yield this.error(
        ToolExecutionErrorType.EnvironmentStateError,
        `AskUser collected ${answers.length} answers for ${parsed.questions.length} questions.`,
        'AskUser answers incomplete'
      );
      return;
    }

    const outLines: string[] = [];
    for (const a of answers) {
      outLines.push(`${a.index}. [question] ${a.question}`);
      outLines.push(`[answer] ${a.answer}`);
      outLines.push('');
    }

    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: outLines.join('\n').trim(),
    };
  }

  private error(
    errorType: ToolExecutionErrorType,
    llmError: string,
    userError: string
  ): DraftToolFeedback<string> {
    return {
      type: DraftToolFeedbackType.Result,
      isError: true,
      errorType,
      llmError,
      userError,
    };
  }
}
