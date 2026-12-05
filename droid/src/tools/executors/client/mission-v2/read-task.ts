import { ReadTaskInputSchema } from '@factory/droid-core/tools/definitions';
import { TOOL_LLM_ID_READ_TASK } from '@factory/droid-sdk-core/protocol/tools';

import { requireMissionSpaceId } from '@/services/mission-v2/space';
import {
  readWorkstreamTask,
  requireWorkstreamTasks,
  withoutStatusHistory,
} from '@/services/mission-v2/tasks';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  ReadTaskInput,
  TaskResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class ReadTaskExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  TaskResult,
  never,
  ReadTaskInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: ReadTaskInput
  ): AsyncGenerator<DraftToolFeedback<TaskResult>> {
    return runMissionTool(dependencies, {
      toolName: TOOL_LLM_ID_READ_TASK,
      action: async () => {
        requireWorkstreamTasks();
        // Input validation passes the raw parameters on, so only this parse
        // applies the schema's trimming.
        const { taskId } = ReadTaskInputSchema.parse(parameters);
        const spaceId = await requireMissionSpaceId(dependencies.sessionId);
        return {
          task: withoutStatusHistory(await readWorkstreamTask(spaceId, taskId)),
        };
      },
    });
  }
}
