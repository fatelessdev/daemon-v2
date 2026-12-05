import { UpdateTaskInputSchema } from '@factory/droid-core/tools/definitions';
import { TOOL_LLM_ID_UPDATE_TASK } from '@factory/droid-sdk-core/protocol/tools';
import { MetaError, ToolAbortError } from '@factory/logging/errors';

import { requireMissionSpaceId } from '@/services/mission-v2/space';
import {
  applyTaskUpdate,
  hasTaskChanges,
  requireWorkstreamTasks,
  updateWorkstreamTask,
  withoutStatusHistory,
} from '@/services/mission-v2/tasks';
import { trackTaskWrite } from '@/services/mission-v2/telemetry';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  TaskResult,
  UpdateTaskInput,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class UpdateTaskExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  TaskResult,
  never,
  UpdateTaskInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: UpdateTaskInput
  ): AsyncGenerator<DraftToolFeedback<TaskResult>> {
    return runMissionTool(dependencies, {
      toolName: TOOL_LLM_ID_UPDATE_TASK,
      action: async () => {
        requireWorkstreamTasks();
        // Input validation passes the raw parameters on, so only this parse
        // applies the schema's trimming.
        const input = UpdateTaskInputSchema.parse(parameters);
        if (!hasTaskChanges(input)) {
          throw new MetaError(
            'Nothing to change: set a title, notes, status, stage or fields, or add or remove links.',
            { reason: 'task_update_empty' }
          );
        }
        const task = await trackTaskWrite(
          {
            toolName: TOOL_LLM_ID_UPDATE_TASK,
            taskId: input.taskId,
            signal: dependencies.abortSignal,
          },
          async () => {
            const spaceId = await requireMissionSpaceId(dependencies.sessionId);
            if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
            return updateWorkstreamTask(spaceId, input.taskId, (current) =>
              applyTaskUpdate(current, input)
            );
          },
          (updated) => updated
        );
        dependencies.onSideEffectCommitted?.();
        return { task: withoutStatusHistory(task) };
      },
    });
  }
}
