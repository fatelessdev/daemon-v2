import { ListTasksInputSchema } from '@factory/droid-core/tools/definitions';
import { TOOL_LLM_ID_LIST_TASKS } from '@factory/droid-sdk-core/protocol/tools';

import { requireMissionSpaceId } from '@/services/mission-v2/space';
import {
  listWorkstreamTasks,
  requireWorkstreamTasks,
  withoutStatusHistory,
} from '@/services/mission-v2/tasks';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  ListTasksInput,
  ListTasksResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class ListTasksExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  ListTasksResult,
  never,
  ListTasksInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: ListTasksInput
  ): AsyncGenerator<DraftToolFeedback<ListTasksResult>> {
    return runMissionTool(dependencies, {
      toolName: TOOL_LLM_ID_LIST_TASKS,
      action: async () => {
        requireWorkstreamTasks();
        const { statuses } = ListTasksInputSchema.parse(parameters);
        const spaceId = await requireMissionSpaceId(dependencies.sessionId);
        const { tasks, unreadable } = await listWorkstreamTasks(
          spaceId,
          statuses
        );
        return {
          tasks: tasks.map(withoutStatusHistory),
          ...(unreadable.length > 0 ? { unreadable } : {}),
        };
      },
    });
  }
}
