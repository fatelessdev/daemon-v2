import { SoftwareFactoryWorkstreamProposalAnswerSchema } from '@factory/common/api/software-factory';
import { ToolExecutionErrorType } from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  encodeLegacySandboxEnvironmentTarget,
  normalizeSandboxEnvironmentTarget,
} from '@factory/droid-sdk-core/protocol/shared';
import { ToolAbortError } from '@factory/logging/errors';
import { parseJsonValue } from '@factory/utils/json';

import { requestAskUserAnswers } from '@/services/AskUserAnswerStore';
import { emitNotificationHook } from '@/services/hook-utils';
import { withMissionAwaitingUserInput } from '@/services/mission/missionRunnerOperations';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import type { AskUserParsedQuestion } from '@/utils/askUser/types';

import type { ProposeWorkstreamToolInput } from '@factory/droid-core/tools/definitions/cli';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class ProposeWorkstreamExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  ProposeWorkstreamToolInput
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: ProposeWorkstreamToolInput
  ): AsyncGenerator<DraftToolFeedback<string>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    // LEGACY_TEMPLATE_WIRE(SBX-1533): older proposal readers strip canonical selectors.
    const proposal = encodeLegacySandboxEnvironmentTarget(parameters.proposal);
    if (proposal.sessionId !== dependencies.sessionId) {
      yield this.error(
        ToolExecutionErrorType.InvalidParameterLLMError,
        'A workstream proposal requires this session’s ID.',
        'Invalid workstream proposal'
      );
      return;
    }

    // Clients without the editable proposal card fall back to answering this
    // question with one of its options.
    const question: AskUserParsedQuestion = {
      index: 1,
      topic: 'Workstream',
      question: `Create workstream "${proposal.title}"?`,
      options: ['Approve', 'Request Changes', 'Cancel'],
      multiSelect: false,
      workstreamProposal: proposal,
    };

    // No proposal content in the message (CMEK policy).
    await emitNotificationHook({
      message: 'Factory CLI is asking the user 1 question(s)',
      notificationType: 'elicitation_dialog',
      sessionId: dependencies.sessionId,
    });

    let answers;
    try {
      answers = await withMissionAwaitingUserInput(() =>
        requestAskUserAnswers(
          dependencies.toolCallId,
          [question],
          dependencies.abortSignal,
          dependencies.sessionId
        )
      );
    } catch (error) {
      if (error instanceof ToolAbortError) {
        throw error;
      }
      yield this.error(
        ToolExecutionErrorType.EnvironmentStateError,
        error instanceof Error
          ? error.message
          : 'User cancelled the workstream proposal',
        'Workstream proposal cancelled'
      );
      return;
    }

    const [answer] = answers;
    if (answers.length !== 1 || !answer) {
      yield this.error(
        ToolExecutionErrorType.EnvironmentStateError,
        `ProposeWorkstream collected ${answers.length} answers for 1 question.`,
        'Workstream proposal answer incomplete'
      );
      return;
    }

    let answerText = answer.answer;
    if (answer.answer.trim().startsWith('{')) {
      let value;
      try {
        value = parseJsonValue(answer.answer);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        yield this.error(
          ToolExecutionErrorType.InvalidParameterLLMError,
          'The proposal response was not valid JSON. Ask for confirmation again.',
          'Invalid proposal response'
        );
        return;
      }
      const response =
        SoftwareFactoryWorkstreamProposalAnswerSchema.safeParse(value);
      if (
        !response.success ||
        response.data.proposal.requestId !== proposal.requestId ||
        response.data.proposal.sessionId !== proposal.sessionId
      ) {
        yield this.error(
          ToolExecutionErrorType.InvalidParameterLLMError,
          'The proposal response did not match this creation. Ask for confirmation again.',
          'Invalid proposal response'
        );
        return;
      }
      answerText = JSON.stringify({
        ...response.data,
        proposal: normalizeSandboxEnvironmentTarget(response.data.proposal),
      });
    }

    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: `${answer.index}. [question] ${answer.question}\n[answer] ${answerText}`,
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
