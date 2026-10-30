import type { OriginalTaskMeta } from '@/components/tools/implementations/types';
import { backgroundTaskManager } from '@/services/BackgroundTaskManager';
import { getTaskInvocationByChildSessionId } from '@/services/task-invocations/taskInvocationStore';

/**
 * Resolve the original launch metadata (subagent type, description) for a Task
 * identified by its session/task id. Used by resume and stop renderers so they
 * can display the original task's name instead of the follow-up/stop input.
 */
export function getOriginalTaskMeta(
  taskId?: string
): OriginalTaskMeta | undefined {
  if (!taskId) {
    return undefined;
  }

  const invocation = getTaskInvocationByChildSessionId(taskId);
  if (invocation && (invocation.subagentType || invocation.description)) {
    return {
      subagentType: invocation.subagentType,
      description: invocation.description,
    };
  }

  const task = backgroundTaskManager.getTask(taskId);
  if (task && (task.subagentType || task.description)) {
    return {
      subagentType: task.subagentType,
      description: task.description,
    };
  }

  return undefined;
}

export function truncateTaskDescription(description: string): string {
  return description.length > 50
    ? `${description.substring(0, 47)}...`
    : description;
}
