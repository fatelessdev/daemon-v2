import { CreateTaskInputSchema } from '@factory/droid-core/tools/definitions';
import { TOOL_LLM_ID_CREATE_TASK } from '@factory/droid-sdk-core/protocol/tools';
import { ToolAbortError } from '@factory/logging/errors';

import { requireMissionSpaceId } from '@/services/mission-v2/space';
import {
  buildWorkstreamTask,
  createWorkstreamTask,
  requireWorkstreamTasks,
  withoutStatusHistory,
} from '@/services/mission-v2/tasks';
import { trackTaskWrite } from '@/services/mission-v2/telemetry';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  CreateTaskInput,
  TaskResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class CreateTaskExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  TaskResult,
  never,
  CreateTaskInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: CreateTaskInput
  ): AsyncGenerator<DraftToolFeedback<TaskResult>> {
    return runMissionTool(dependencies, {
      toolName: TOOL_LLM_ID_CREATE_TASK,
      action: async () => {
        requireWorkstreamTasks();
        // Input validation passes the raw parameters on, so only this parse
        // applies the schema's trimming.
        const input = CreateTaskInputSchema.parse(parameters);
        const task = await trackTaskWrite(
          {
            toolName: TOOL_LLM_ID_CREATE_TASK,
            signal: dependencies.abortSignal,
          },
          async () => {
            const spaceId = await requireMissionSpaceId(dependencies.sessionId);
            if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
            const now = new Date().toISOString();
            return await createWorkstreamTask(
              spaceId,
              (id) =>
                buildWorkstreamTask({
                  id,
                  input,
                  now,
                  createdBySessionId: dependencies.sessionId,
                }),
              dependencies.abortSignal
            );
          },
          (created) => created
        );
        dependencies.onSideEffectCommitted?.();
        return { task: withoutStatusHistory(task) };
      },
    });
  }
}
