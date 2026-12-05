import { AnswerPromptInputSchema } from '@factory/droid-core/tools/definitions';
import { DROID_TOOL_NAMES } from '@factory/droid-sdk-core/protocol/tools';

import { answerWorkPrompt } from '@/services/mission-v2/work';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  AnswerPromptInput,
  AnswerPromptResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class AnswerPromptExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  AnswerPromptResult,
  never,
  AnswerPromptInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: AnswerPromptInput
  ): AsyncGenerator<DraftToolFeedback<AnswerPromptResult>> {
    return runMissionTool(dependencies, {
      toolName: DROID_TOOL_NAMES.AnswerPrompt,
      action: async () => {
        const result = await answerWorkPrompt({
          ...AnswerPromptInputSchema.parse(parameters),
          signal: dependencies.abortSignal,
        });
        dependencies.onSideEffectCommitted?.();
        return result;
      },
    });
  }
}
