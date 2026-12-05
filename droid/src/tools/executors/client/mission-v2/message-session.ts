import { MessageSessionInputSchema } from '@factory/droid-core/tools/definitions';
import { DROID_TOOL_NAMES } from '@factory/droid-sdk-core/protocol/tools';

import { messageSession } from '@/services/mission-v2/work';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  MessageSessionInput,
  MessageSessionResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class MessageSessionExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  MessageSessionResult,
  never,
  MessageSessionInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: MessageSessionInput
  ): AsyncGenerator<DraftToolFeedback<MessageSessionResult>> {
    return runMissionTool(dependencies, {
      toolName: DROID_TOOL_NAMES.MessageSession,
      action: async (identity) => {
        // Input validation passes the raw parameters on, so only this parse
        // applies the schema's trimming.
        const { sessionId, message, userRequested } =
          MessageSessionInputSchema.parse(parameters);
        const result = await messageSession({
          topLevelSessionId: identity.missionId,
          sessionId,
          message,
          userRequested,
          signal: dependencies.abortSignal,
        });
        dependencies.onSideEffectCommitted?.();
        return result;
      },
    });
  }
}
