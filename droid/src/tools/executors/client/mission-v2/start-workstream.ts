import { StartWorkstreamInputSchema } from '@factory/droid-core/tools/definitions';
import { TOOL_LLM_ID_START_WORKSTREAM } from '@factory/droid-sdk-core/protocol/tools';

import { startWorkstreamForUser } from '@/services/mission-v2/startWork';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  StartWorkstreamInput,
  StartedWorkResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class StartWorkstreamExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  StartedWorkResult,
  never,
  StartWorkstreamInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: StartWorkstreamInput
  ): AsyncGenerator<DraftToolFeedback<StartedWorkResult>> {
    return runMissionTool(dependencies, {
      toolName: TOOL_LLM_ID_START_WORKSTREAM,
      action: async (identity) =>
        await startWorkstreamForUser({
          identity,
          dependencies,
          // Input validation passes the raw parameters on, so only this
          // parse applies the schema's trimming and defaults.
          parameters: StartWorkstreamInputSchema.parse(parameters),
        }),
    });
  }
}
