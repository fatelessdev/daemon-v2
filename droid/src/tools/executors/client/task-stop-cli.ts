import { ToolExecutionErrorType } from '@factory/common/session';
import { TaskStopParams } from '@factory/droid-core/tools/definitions/cli/taskStopCli';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';

import { BackgroundTaskStatus } from '@/hooks/enums';
import { DelegationCore } from '@/services/delegation/DelegationCore';
import {
  cancelActiveTaskDescendants,
  stopTaskInvocation,
} from '@/services/task-invocations/taskCancellation';
import { getTaskInvocationByChildSessionId } from '@/services/task-invocations/taskInvocationStore';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import {
  getDiscoverableSessionBackedTaskIds,
  getSessionBackedTaskFromInvocation,
  getSessionBackedTaskFromState,
  resolveSessionBackedTaskId,
} from '@/utils/sessionBackedTaskState';

export class TaskStopCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  TaskStopParams
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: TaskStopParams
  ): AsyncGenerator<DraftToolFeedback<string>> {
    const { task_id: rawTaskId } = parameters;

    if (!rawTaskId) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'task_id is required and must be a string',
        userError: 'Invalid task ID provided',
      };
      return;
    }

    const adapter = new DelegationCore();
    const sessionStateManager = adapter.getSessionStateManager();
    const discoverableTaskIds = await getDiscoverableSessionBackedTaskIds(
      dependencies.sessionId
    );
    // Models often echo back a truncated task id; resolve an unambiguous
    // prefix to the full child session id before looking the task up.
    const taskId = resolveSessionBackedTaskId(
      sessionStateManager,
      rawTaskId,
      discoverableTaskIds
    );
    // Terminal background children are closed (their client-side state is
    // wiped), so fall back to the durable invocation record to report the
    // final status instead of "not found".
    const invocation = getTaskInvocationByChildSessionId(taskId);
    const sessionTask =
      getSessionBackedTaskFromState(adapter.getSessionStateManager(), taskId) ??
      getSessionBackedTaskFromInvocation(invocation);
    if (!sessionTask) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: `No task found with ID: ${taskId}. No session-backed tasks found.`,
        userError: `Task "${taskId}" not found`,
      };
      return;
    }

    if (sessionTask.status !== BackgroundTaskStatus.Running) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: `Task "${taskId}" is not running (status: ${sessionTask.status}). No action taken.`,
      };
      return;
    }

    // Interrupt, close, and terminalize active descendants leaf-first through
    // the shared helper: interrupting alone leaves them registered and holding
    // daemon process slots, so each must be closed before reporting success.
    const { didAnyStopFail: didDescendantStopFail } =
      await cancelActiveTaskDescendants(sessionTask.sessionId);

    let didRootStopFail = false;
    let authoritativeInvocation = invocation;
    if (invocation) {
      const result = await stopTaskInvocation(invocation);
      didRootStopFail = result.didStopFail;
      authoritativeInvocation = result.authoritativeInvocation;
    } else {
      try {
        await adapter.interruptSession(sessionTask.sessionId);
      } catch (error) {
        logWarn('[Tool] Failed to interrupt session task', {
          taskId,
          sessionId: sessionTask.sessionId,
          cause: error,
        });
      }
      try {
        await adapter.closeSession(sessionTask.sessionId);
      } catch (error) {
        didRootStopFail = true;
        logWarn('[Tool] Failed to close session task', {
          taskId,
          sessionId: sessionTask.sessionId,
          cause: error,
        });
      }
    }
    if (didDescendantStopFail || didRootStopFail) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: `Failed to stop task "${taskId}".`,
        userError: `Failed to stop task "${taskId}"`,
      };
      return;
    }

    const authoritativeReason =
      authoritativeInvocation?.completionReason ??
      AgentTurnCompletionReason.Cancelled;
    adapter
      .getSessionStateManager()
      .getSessionManager?.(sessionTask.sessionId)
      ?.getStore()
      .setAgentTurnCompletionReason(authoritativeReason);
    if (authoritativeReason !== AgentTurnCompletionReason.Cancelled) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: `Task "${taskId}" finished before it could be stopped (reason: ${authoritativeReason}).`,
      };
      return;
    }
    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: `Task "${taskId}" has been stopped successfully.`,
    };
  }
}
