import { AgentTurnResultKind } from '@factory/common/session';
import { taskCliTool } from '@factory/droid-core/tools/definitions/cli/taskCli';
import { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import { buildTaskCompletionTurnMessageId } from '@factory/utils/session';

import { ScriptRunStatus } from '@/repl/protocol/enums';
import type {
  ReplInnerToolCall,
  ScriptRunWaitResult,
} from '@/repl/protocol/types';
import { getSessionService } from '@/services/SessionService';
import { getBackgroundTaskCompletionInjector } from '@/services/task-invocations/BackgroundTaskCompletionInjector';
import { getTaskInvocationOutcomeService } from '@/services/task-invocations/TaskInvocationOutcomeService';
import {
  getTaskInvocation,
  getTaskInvocationByChildSessionId,
  getUnfinishedTaskInvocationsForParent,
  isResumableTaskInvocationStatus,
} from '@/services/task-invocations/taskInvocationStore';

type ScriptBackgroundTasks = NonNullable<
  Extract<
    ScriptRunWaitResult,
    { status: `${ScriptRunStatus.Completed}` }
  >['backgroundTasks']
>;

/** Owns foreground waits and durable Task operations for one Script run. */
export class ScriptTasks {
  private readonly detachedController = new AbortController();

  private readonly dispatches = new Set<Promise<unknown>>();

  private readonly pendingToolUseIds = new Set<string>();

  /** Nested calls accepted and not yet settled; a detached Task is not counted. */
  get pendingCalls(): number {
    return this.pendingToolUseIds.size;
  }

  isTaskToolName(toolName: string): boolean {
    return toolName === taskCliTool.llmId;
  }

  accept(call: Pick<ReplInnerToolCall, 'toolUseId' | 'detached'>): void {
    if (call.detached) return;
    this.pendingToolUseIds.add(call.toolUseId);
  }

  settle(call: Pick<ReplInnerToolCall, 'toolUseId'>): void {
    this.pendingToolUseIds.delete(call.toolUseId);
  }

  signalFor(
    call: Pick<ReplInnerToolCall, 'detached'>,
    foregroundSignal: AbortSignal
  ): AbortSignal {
    return call.detached ? this.detachedController.signal : foregroundSignal;
  }

  trackDispatch(
    call: Pick<ReplInnerToolCall, 'toolName'>,
    dispatch: Promise<unknown>
  ): void {
    if (this.isTaskToolName(call.toolName)) this.dispatches.add(dispatch);
  }

  finishDispatch(dispatch: Promise<unknown>): void {
    this.dispatches.delete(dispatch);
  }

  abortDetached(): void {
    this.detachedController.abort();
  }

  async drainAdmissions(): Promise<void> {
    await Promise.allSettled([...this.dispatches]);
  }

  unfinishedToolUseIds(parentSessionId: string): ReadonlySet<string> {
    return new Set(
      getUnfinishedTaskInvocationsForParent(parentSessionId).map(
        ({ parentToolUseId }) => parentToolUseId
      )
    );
  }

  async closeForToolUse(params: {
    parentSessionId: string;
    toolUseId: string;
    includeBackground: boolean;
    seenInvocations: Set<string>;
  }): Promise<string | undefined> {
    const invocation = getTaskInvocation({
      parentSessionId: params.parentSessionId,
      parentToolUseId: params.toolUseId,
    });
    if (!invocation) return undefined;
    if (
      (!params.includeBackground && invocation.runInBackground) ||
      (!isResumableTaskInvocationStatus(invocation.status) &&
        !(
          params.includeBackground &&
          invocation.runInBackground &&
          invocation.completionReason === AgentTurnCompletionReason.Cancelled
        )) ||
      params.seenInvocations.has(invocation.taskInvocationId)
    ) {
      return invocation.childSessionId;
    }
    params.seenInvocations.add(invocation.taskInvocationId);
    const isStillLatest = () =>
      getTaskInvocationByChildSessionId(invocation.childSessionId)
        ?.taskInvocationId === invocation.taskInvocationId;
    const injector = invocation.runInBackground
      ? getBackgroundTaskCompletionInjector()
      : undefined;
    const completionWasOwed =
      injector?.isParentCompletionOwed(invocation.taskInvocationId) ?? false;
    injector?.untrackBackgroundChild({
      childSessionId: invocation.childSessionId,
      taskInvocationId: invocation.taskInvocationId,
    });
    try {
      const cancelled =
        await getTaskInvocationOutcomeService().closeIncompleteInvocation(
          invocation,
          isStillLatest
        );
      if (cancelled && invocation.runInBackground) {
        // Explicit cancellation, including an aborted admission, settles the
        // parent's owed turn. An exact child outcome still owes its normal wake.
        await getSessionService().appendAgentTurnOutcomes({
          sessionId: invocation.parentSessionId,
          outcomes: [
            {
              type: 'agent_turn_outcome',
              turnId: buildTaskCompletionTurnMessageId(
                invocation.taskInvocationId
              ),
              reason: AgentTurnCompletionReason.Cancelled,
              resultKind: AgentTurnResultKind.Null,
            },
          ],
        });
      } else if (completionWasOwed && isStillLatest()) {
        const completed = getTaskInvocationByChildSessionId(
          invocation.childSessionId
        );
        if (completed?.completionReason !== undefined) {
          // Exact completion won cleanup; keep its existing live owner instead
          // of requiring a parent reload to restore the completion wake.
          injector?.trackBackgroundChild({
            parentSessionId: completed.parentSessionId,
            childSessionId: completed.childSessionId,
            parentToolUseId: completed.parentToolUseId,
            taskInvocationId: completed.taskInvocationId,
            deliveryEligible: true,
          });
        }
      }
    } catch (error) {
      injector?.trackBackgroundChild({
        parentSessionId: invocation.parentSessionId,
        childSessionId: invocation.childSessionId,
        parentToolUseId: invocation.parentToolUseId,
        taskInvocationId: invocation.taskInvocationId,
        deliveryEligible: false,
      });
      throw error;
    }
    return invocation.childSessionId;
  }

  prepareHandoff(params: {
    parentSessionId: string;
    taskToolUseIds: readonly string[];
    includeForeground?: boolean;
  }): ScriptBackgroundTasks | undefined {
    const tasks = params.taskToolUseIds.flatMap((toolUseId) => {
      const invocation = getTaskInvocation({
        parentSessionId: params.parentSessionId,
        parentToolUseId: toolUseId,
      });
      if (
        !invocation ||
        (!params.includeForeground && !invocation.runInBackground) ||
        !isResumableTaskInvocationStatus(invocation.status)
      ) {
        return [];
      }
      return [
        {
          taskId: invocation.childSessionId,
          ...(invocation.description
            ? { description: invocation.description }
            : {}),
        },
      ];
    });
    return tasks.length > 0 ? tasks : undefined;
  }

  enableHandoff(params: {
    parentSessionId: string;
    backgroundTasks?: ScriptBackgroundTasks;
  }): void {
    for (const task of params.backgroundTasks ?? []) {
      const invocation = getTaskInvocationByChildSessionId(task.taskId);
      if (
        invocation?.parentSessionId === params.parentSessionId &&
        invocation.runInBackground
      ) {
        getBackgroundTaskCompletionInjector().trackBackgroundChild({
          parentSessionId: invocation.parentSessionId,
          childSessionId: invocation.childSessionId,
          parentToolUseId: invocation.parentToolUseId,
          taskInvocationId: invocation.taskInvocationId,
          deliveryEligible: true,
        });
      }
    }
  }
}
