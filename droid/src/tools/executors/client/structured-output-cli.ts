import { ToolExecutionErrorType } from '@factory/common/session';
import { validateStructuredOutput } from '@factory/droid-core/llms/client/structured-output';
import { buildStructuredOutputToolCorrection } from '@factory/droid-core/llms/client/structured-output/prompts';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  SessionNotificationType,
  StructuredOutputErrorCode,
} from '@factory/droid-sdk-core/protocol/droid';
import { ToolAbortError } from '@factory/logging/errors';

import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

const SUCCESS_MESSAGE =
  'Task output recorded for the caller. Stop now without a prose final answer.';

/** Records the schema-validated result for the active child turn. */
export class StructuredOutputCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: Record<string, unknown>
  ): AsyncGenerator<DraftToolFeedback<string>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const obligation = dependencies.structuredOutputObligation;
    if (!obligation) {
      yield this.internalError(
        'StructuredOutput is unavailable because this turn has no configured output contract.'
      );
      return;
    }

    const validation = validateStructuredOutput(
      parameters,
      obligation.outputFormat
    );
    if (!validation.ok) {
      if (validation.code === StructuredOutputErrorCode.InvalidSchema) {
        yield this.internalError(
          'StructuredOutput is unavailable because its output contract is invalid.'
        );
        return;
      }
      const correctionAllowed = obligation.requestCorrection();
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: correctionAllowed
          ? buildStructuredOutputToolCorrection(validation.message)
          : 'StructuredOutput exhausted its correction budget.',
        userError: 'Structured output did not match the required schema',
      };
      return;
    }

    if (obligation.recordResult(validation.value) === 'conflict') {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError:
          'StructuredOutput already recorded a different result for this turn. The first successful result is final.',
        userError: 'A structured result was already recorded',
      };
      return;
    }

    agentEventBus.emit(AgentEvent.ProjectNotification, {
      notification: {
        type: SessionNotificationType.STRUCTURED_OUTPUT,
        messageId: dependencies.toolCallId,
        structuredOutput: validation.value,
      },
    });

    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: SUCCESS_MESSAGE,
    };
  }

  private internalError(message: string): DraftToolFeedback<string> {
    return {
      type: DraftToolFeedbackType.Result,
      isError: true,
      errorType: ToolExecutionErrorType.ToolInternalError,
      llmError: message,
      userError: message,
    };
  }
}
