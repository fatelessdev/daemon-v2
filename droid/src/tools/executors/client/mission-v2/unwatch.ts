import { WatchInputSchema } from '@factory/droid-core/tools/definitions';
import { DROID_TOOL_NAMES } from '@factory/droid-sdk-core/protocol/tools';

import { setWorkWatch } from '@/services/mission-v2/work';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  WatchInput,
  WatchResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class UnwatchExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  WatchResult,
  never,
  WatchInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: WatchInput
  ): AsyncGenerator<DraftToolFeedback<WatchResult>> {
    return runMissionTool(dependencies, {
      toolName: DROID_TOOL_NAMES.Unwatch,
      action: async (identity) => {
        // Input validation passes the raw parameters on, so only this parse
        // applies the schema's trimming.
        const { sessionId } = WatchInputSchema.parse(parameters);
        const result = await setWorkWatch({
          topLevelSessionId: identity.missionId,
          sessionId,
          watching: false,
          signal: dependencies.abortSignal,
        });
        if (result.changed) dependencies.onSideEffectCommitted?.();
        return result;
      },
    });
  }
}
