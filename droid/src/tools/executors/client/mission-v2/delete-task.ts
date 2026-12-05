import { DeleteTaskInputSchema } from '@factory/droid-core/tools/definitions';
import { TOOL_LLM_ID_DELETE_TASK } from '@factory/droid-sdk-core/protocol/tools';
import { ToolAbortError } from '@factory/logging/errors';

import { requireMissionSpaceId } from '@/services/mission-v2/space';
import {
  deleteWorkstreamTask,
  requireWorkstreamTasks,
} from '@/services/mission-v2/tasks';
import { trackTaskWrite } from '@/services/mission-v2/telemetry';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  DeleteTaskInput,
  DeleteTaskResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class DeleteTaskExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  DeleteTaskResult,
  never,
  DeleteTaskInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: DeleteTaskInput
  ): AsyncGenerator<DraftToolFeedback<DeleteTaskResult>> {
    return runMissionTool(dependencies, {
      toolName: TOOL_LLM_ID_DELETE_TASK,
      action: async () => {
        requireWorkstreamTasks();
        // Input validation passes the raw parameters on, so only this parse
        // applies the schema's trimming.
        const { taskId } = DeleteTaskInputSchema.parse(parameters);
        const deletedPaths = await trackTaskWrite(
          {
            toolName: TOOL_LLM_ID_DELETE_TASK,
            taskId,
            signal: dependencies.abortSignal,
          },
          async () => {
            const spaceId = await requireMissionSpaceId(dependencies.sessionId);
            if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
            return deleteWorkstreamTask(spaceId, taskId);
          },
          () => undefined
        );
        dependencies.onSideEffectCommitted?.();
        return { taskId, deletedPaths };
      },
    });
  }
}
