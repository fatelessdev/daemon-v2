import { StartSessionInputSchema } from '@factory/droid-core/tools/definitions';
import { TOOL_LLM_ID_START_SESSION } from '@factory/droid-sdk-core/protocol/tools';

import { startSessionForUser } from '@/services/mission-v2/startWork';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  StartSessionInput,
  StartedWorkResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class StartSessionExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  StartedWorkResult,
  never,
  StartSessionInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: StartSessionInput
  ): AsyncGenerator<DraftToolFeedback<StartedWorkResult>> {
    return runMissionTool(dependencies, {
      toolName: TOOL_LLM_ID_START_SESSION,
      action: async (identity) =>
        await startSessionForUser({
          identity,
          dependencies,
          // Input validation passes the raw parameters on, so only this
          // parse applies the schema's trimming and defaults.
          parameters: StartSessionInputSchema.parse(parameters),
        }),
    });
  }
}
