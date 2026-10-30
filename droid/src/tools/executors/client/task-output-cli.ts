import { ToolExecutionErrorType } from '@factory/common/session';
import { TaskOutputParams } from '@factory/droid-core/tools/definitions/cli/taskOutputCli';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
  SessionNotificationType,
  type ToolStreamingUpdate,
} from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';

import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { BackgroundTaskStatus } from '@/hooks/enums';
import { TOOL_EXECUTION_HEARTBEAT_INTERVAL_MS } from '@/services/constants';
import { DelegationCore } from '@/services/delegation/DelegationCore';
import { getSessionService } from '@/services/SessionService';
import {
  describeAgentTurnCompletionReason,
  getTaskCompletionCategoryFromReason,
} from '@/services/task-invocations/completion';
import {
  TASK_OUTCOME_RECOVERY_INITIAL_DELAY_MS,
  TASK_OUTCOME_RECOVERY_MAX_DELAY_MS,
} from '@/services/task-invocations/constants';
import {
  TaskCompletionCategory,
  TaskOutcomeRecoveryPolicy,
  TaskOutcomeRecoveryUnavailableReason,
} from '@/services/task-invocations/enums';
import { getTaskInvocationOutcomeService } from '@/services/task-invocations/TaskInvocationOutcomeService';
import {
  getTaskInvocationByChildSessionId,
  isResumableTaskInvocationStatus,
} from '@/services/task-invocations/taskInvocationStore';
import type {
  DurableTurnRecoveryResult,
  TaskInvocationState,
} from '@/services/task-invocations/types';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import {
  getSessionBackedTaskFromState,
  getSessionBackedTaskFromInvocation,
  getDiscoverableSessionBackedTaskIds,
  listSessionBackedTaskIds,
  readSessionBackedTaskFinalOutput,
  readSessionBackedTaskProgress,
  readSessionBackedTaskRejectedToolNames,
  resolveSessionBackedTaskId,
} from '@/utils/sessionBackedTaskState';
import {
  readNewSessionStateProgressUpdates,
  readSessionFinalTextFromTranscript,
} from '@/utils/sessionStateProgress';

const MAX_TIMEOUT = 1200000;
const TASK_POLL_INTERVAL_MS = 500;
// Long enough to connect to or wake the owning computer, short enough that an
// unreachable one does not stall the tool call.
const REMOTE_TASK_RECOVERY_BUDGET_MS = 10_000;
// Only these mean the owning computer never answered. Any other unavailable
// answer came from a reachable computer without a result for the turn, so the
// child may still be running and relaunching it could duplicate its work.
const REMOTE_TASK_UNREACHABLE_REASONS: ReadonlySet<TaskOutcomeRecoveryUnavailableReason> =
  new Set([
    TaskOutcomeRecoveryUnavailableReason.RemoteUnreachable,
    TaskOutcomeRecoveryUnavailableReason.ReadFailed,
    TaskOutcomeRecoveryUnavailableReason.DeadlineExceeded,
    TaskOutcomeRecoveryUnavailableReason.Canceled,
  ]);

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function buildTaskOutputMetadataUpdate(task: {
  sessionId?: string;
  subagentType?: string;
  description?: string;
}): ToolStreamingUpdate | undefined {
  if (!task.subagentType && !task.description) {
    return undefined;
  }
  return {
    type: 'status',
    text: 'Reading task output',
    timestamp: Date.now(),
    ...(task.sessionId ? { subagentSessionId: task.sessionId } : {}),
    parameters: {
      ...(task.subagentType ? { subagent_type: task.subagentType } : {}),
      ...(task.description ? { description: task.description } : {}),
    },
  };
}

async function recoverRemoteTaskTurn(
  invocation: TaskInvocationState,
  machineId: string,
  signal: AbortSignal | undefined
): Promise<DurableTurnRecoveryResult | undefined> {
  const { promptMessageId } = invocation;
  if (!promptMessageId) {
    return undefined;
  }
  return await getTaskInvocationOutcomeService()
    .recoverDurableTurnOutcome({
      parentSessionId: invocation.parentSessionId,
      taskInvocationId: invocation.taskInvocationId,
      childSessionId: invocation.childSessionId,
      promptMessageId,
      machineId,
      policy: TaskOutcomeRecoveryPolicy.ConnectRemote,
      deadlineAtMs: Date.now() + REMOTE_TASK_RECOVERY_BUDGET_MS,
      ...(signal && { signal }),
    })
    .catch((error) => {
      // Recovery answers `unavailable` for every failure it owns, so a throw
      // is a defect; report the computer as unreachable rather than failing.
      logWarn('[Tool] Remote task recovery threw', {
        sessionId: invocation.parentSessionId,
        taskId: invocation.childSessionId,
        machineId,
        cause: error,
      });
      return undefined;
    });
}

function buildRemoteTaskUnavailableResult(
  invocation: TaskInvocationState,
  machineId: string,
  recovery: DurableTurnRecoveryResult | undefined
): DraftToolFeedback<string, ToolStreamingUpdate> {
  const taskId = invocation.childSessionId;
  const reason =
    recovery?.status === 'unavailable' ? recovery.reason : undefined;
  logWarn('[Tool] Remote task result unavailable', {
    sessionId: invocation.parentSessionId,
    taskId,
    machineId,
    state: invocation.status,
    outcome: recovery?.status,
    reason,
    ...(recovery?.status === 'unavailable' &&
      recovery.cause !== undefined && { cause: recovery.cause }),
  });
  if (reason !== undefined && !REMOTE_TASK_UNREACHABLE_REASONS.has(reason)) {
    return {
      type: DraftToolFeedbackType.Result,
      isError: true,
      errorType: ToolExecutionErrorType.ToolInternalError,
      llmError: `Task ${taskId} runs on remote computer ${machineId}, which has no result for it yet, so it may still be running there. TaskOutput cannot follow its progress from that computer. Call TaskOutput again later; do not launch the task again unless you know it stopped.`,
      userError: `Task "${taskId}" on remote computer ${machineId} has no result yet`,
    };
  }
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.ToolInternalError,
    llmError: `Task ${taskId} ran on remote computer ${machineId}, and its result has not reached this session (it is still recorded as ${invocation.status}). TaskOutput could not fetch it from that computer. If the result arrives later, TaskOutput will return it; launch the task again if you need it now.`,
    userError: `Task "${taskId}" on remote computer ${machineId} is unreachable`,
  };
}

export class TaskOutputCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  ToolStreamingUpdate,
  TaskOutputParams
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: TaskOutputParams
  ): AsyncGenerator<DraftToolFeedback<string, ToolStreamingUpdate>> {
    const { task_id: rawTaskId, block = true, timeout = 30000 } = parameters;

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

    const clampedTimeout = Math.min(Math.max(timeout, 0), MAX_TIMEOUT);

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
    // A completed background child is closed and its client-side state wiped,
    // so fall back to the durable invocation record (metadata only) the child
    // persisted at turn completion; the output itself is read from the
    // child's transcript below.
    const readDurableTask = () =>
      getSessionBackedTaskFromInvocation(
        getTaskInvocationByChildSessionId(taskId)
      );
    let sessionTask =
      getSessionBackedTaskFromState(sessionStateManager, taskId) ??
      readDurableTask();
    // A remote child reports its completion over a live connection that is
    // not reattached after this session reloads, so ask its computer for the
    // turn's outcome once; a recovered outcome lands on the durable record.
    const remoteInvocation = sessionTask
      ? undefined
      : getTaskInvocationByChildSessionId(taskId);
    const remoteMachineId = remoteInvocation?.machineId;
    if (
      remoteInvocation &&
      remoteMachineId &&
      remoteInvocation.parentSessionId === dependencies.sessionId &&
      isResumableTaskInvocationStatus(remoteInvocation.status)
    ) {
      const recovery = await recoverRemoteTaskTurn(
        remoteInvocation,
        remoteMachineId,
        dependencies.abortSignal
      );
      sessionTask =
        recovery?.status === 'recovered' ? readDurableTask() : undefined;
      if (!sessionTask) {
        yield buildRemoteTaskUnavailableResult(
          remoteInvocation,
          remoteMachineId,
          recovery
        );
        return;
      }
    }
    if (!sessionTask) {
      const availableIds = listSessionBackedTaskIds(sessionStateManager).filter(
        (availableTaskId) => discoverableTaskIds.has(availableTaskId)
      );
      const hint =
        availableIds.length > 0
          ? ` Available task IDs: ${availableIds.join(', ')}`
          : ' No session-backed tasks found.';
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: `No task found with ID: ${taskId}.${hint}`,
        userError: `Task "${taskId}" not found`,
      };
      return;
    }

    const metadataUpdate = buildTaskOutputMetadataUpdate(sessionTask);
    if (metadataUpdate) {
      yield {
        type: DraftToolFeedbackType.Update,
        value: metadataUpdate,
      };
    }

    let reconciledOwedTurn = false;
    if (block && sessionTask.status === BackgroundTaskStatus.Running) {
      const startTime = Date.now();
      const seenProgressKeys = new Set<string>();
      let unsubscribeCompletionListener: () => void = () => {};
      // Tracks whether the child is parked on user input (a relayed
      // permission or AskUser request). While it is, the whole tree is
      // waiting on the user and the parent must stay reapable, so keep-alive
      // heartbeats are suppressed below. Seeded from the client-side state
      // snapshot because notification subscriptions do not replay the
      // current working state, so blocking on an already-parked child would
      // otherwise miss it.
      let childWaitingOnUser =
        sessionStateManager
          .getSessionManager(taskId)
          ?.getDroidWorkingState() ===
        DroidWorkingState.WaitingForToolConfirmation;
      const completionPromise = new Promise<void>((resolve) => {
        unsubscribeCompletionListener = adapter.subscribeToSessionNotifications(
          taskId,
          (notification) => {
            if (
              notification.type ===
              SessionNotificationType.DROID_WORKING_STATE_CHANGED
            ) {
              childWaitingOnUser =
                notification.newState ===
                DroidWorkingState.WaitingForToolConfirmation;
              return;
            }
            if (
              notification.type ===
                SessionNotificationType.AGENT_TURN_COMPLETED ||
              notification.type === SessionNotificationType.ERROR
            ) {
              unsubscribeCompletionListener();
              resolve();
            }
          }
        );
      });
      // The parent session emits no notifications of its own while it blocks
      // on the child task, so keep-alive heartbeats refresh the daemon's
      // parent-session inactivity timer; the daemon consumes them without
      // forwarding to clients. Heartbeats are withheld while the child waits
      // on user input: keeping the parent alive then would block the daemon's
      // coordinated inactivity pause, which must reap the parent so a later
      // resume can re-issue the pending request.
      // The live snapshot above can say Running forever: a remote child's
      // terminal notification is lost for good when the relay drops it across
      // an agent-side reconnect, and nothing then updates that snapshot. Ask
      // the child's durable outcome instead of blocking until timeout. Kicked
      // off without awaiting, because the same gap that loses a notification
      // also makes this lookup fail or hang, and neither may stall the poll
      // loop's abort checks or progress updates. Exact-outcome reads start
      // immediately, then use bounded exponential backoff.
      let owedTurnProbeInFlight = false;
      let owedTurnProbeDelayMs = TASK_OUTCOME_RECOVERY_INITIAL_DELAY_MS;
      let nextOwedTurnProbeAt = 0;
      const probeOwedTurn = (): void => {
        if (
          owedTurnProbeInFlight ||
          reconciledOwedTurn ||
          Date.now() < nextOwedTurnProbeAt
        ) {
          return;
        }
        // A turn parked on a human has not ended, so it has no durable outcome
        // to find, and reloading its session while an approval is pending
        // disturbs the restore of that request: the BYOM pending-approval e2e
        // fails whenever this path probes a parked child. Read the working
        // state live rather than trusting `childWaitingOnUser`, which only
        // moves on DROID_WORKING_STATE_CHANGED while the state manager
        // advances on any notification the child produces, so the live read is
        // the less stale of the two. Residual gap: a child whose approval is
        // answered elsewhere and whose later notifications are all lost stays
        // unreconciled — acceptable because the parent is normally the
        // approver, so its own state advances when it answers.
        if (
          sessionStateManager
            .getSessionManager(taskId)
            ?.getDroidWorkingState() ===
          DroidWorkingState.WaitingForToolConfirmation
        ) {
          return;
        }
        const owedInvocation = getTaskInvocationByChildSessionId(taskId);
        if (!owedInvocation) {
          return;
        }
        owedTurnProbeInFlight = true;
        void getTaskInvocationOutcomeService()
          .reconcileOwedTurn(owedInvocation)
          .then((reason) => {
            if (reason) {
              reconciledOwedTurn = true;
            }
          })
          .catch((error) => {
            logWarn('[Tool] Failed to reconcile an owed Task turn', {
              sessionId: taskId,
              cause: error,
            });
          })
          .finally(() => {
            owedTurnProbeInFlight = false;
            nextOwedTurnProbeAt = Date.now() + owedTurnProbeDelayMs;
            owedTurnProbeDelayMs = Math.min(
              owedTurnProbeDelayMs * 2,
              TASK_OUTCOME_RECOVERY_MAX_DELAY_MS
            );
          });
      };

      const heartbeatInterval = setInterval(() => {
        if (childWaitingOnUser) {
          return;
        }
        agentEventBus.emit(AgentEvent.ToolExecutionHeartbeat, {
          toolUseId: dependencies.toolCallId,
          toolName: 'TaskOutput',
          sessionId: dependencies.sessionId,
        });
      }, TOOL_EXECUTION_HEARTBEAT_INTERVAL_MS);
      heartbeatInterval.unref?.();
      try {
        while (Date.now() - startTime < clampedTimeout) {
          if (dependencies.abortSignal?.aborted) {
            yield {
              type: DraftToolFeedbackType.Result,
              isError: true,
              errorType: ToolExecutionErrorType.ToolInternalError,
              llmError: `Task output retrieval cancelled while waiting for task "${taskId}"`,
              userError: 'Task output retrieval cancelled',
            };
            return;
          }
          const current = getSessionBackedTaskFromState(
            sessionStateManager,
            taskId
          );
          if (!current || current.status !== BackgroundTaskStatus.Running) {
            break;
          }
          const progressUpdates =
            readNewSessionStateProgressUpdates({
              sessionId: taskId,
              sessionStateManager,
              seenProgressKeys,
            }) ?? [];
          for (const update of progressUpdates) {
            yield {
              type: DraftToolFeedbackType.Update,
              value: update,
            };
          }
          const waitResult = await Promise.race([
            completionPromise.then(() => 'completed' as const),
            sleep(TASK_POLL_INTERVAL_MS).then(() => 'poll' as const),
          ]);
          if (waitResult === 'completed') {
            break;
          }
          probeOwedTurn();
          if (reconciledOwedTurn) {
            break;
          }
        }
      } finally {
        clearInterval(heartbeatInterval);
        unsubscribeCompletionListener();
      }
    }

    // The child may have completed and closed while the poll above blocked;
    // its state is gone then, so prefer the durable record over the stale
    // (still Running) snapshot taken before the poll. A reconciled turn makes
    // the durable record authoritative outright: the live snapshot was just
    // proven stale by the outcome that settled it.
    const finalTask =
      (reconciledOwedTurn ? readDurableTask() : undefined) ??
      getSessionBackedTaskFromState(sessionStateManager, taskId) ??
      readDurableTask() ??
      sessionTask;
    if (finalTask.status !== BackgroundTaskStatus.Running) {
      getSessionService().applyChildInclusiveTokenUsageFromSession(
        finalTask.sessionId,
        finalTask.parentSessionId
      );
    }

    const durationMs = finalTask.endTime
      ? finalTask.endTime - finalTask.startTime
      : Date.now() - finalTask.startTime;

    const durationSec = (durationMs / 1000).toFixed(1);
    const durableInvocation = getTaskInvocationByChildSessionId(taskId);

    const parts: string[] = [
      `Task ID: ${finalTask.taskId}`,
      ...(finalTask.subagentType
        ? [`Subagent Type: ${finalTask.subagentType}`]
        : []),
      ...(finalTask.description
        ? [`Description: ${finalTask.description}`]
        : []),
      `Status: ${finalTask.status}`,
      `Duration: ${durationSec}s`,
    ];

    if (
      durableInvocation?.completionReason &&
      getTaskCompletionCategoryFromReason(
        durableInvocation.completionReason
      ) === TaskCompletionCategory.Failed
    ) {
      parts.push(
        `Reason: ${durableInvocation.completionReason}`,
        `Failure: ${describeAgentTurnCompletionReason(
          durableInvocation.completionReason
        )}`
      );
    }
    // Live reads come from client-side state; once the child is closed that
    // state is gone and the output only exists in the child's session .jsonl
    // transcript, so read it from disk for terminal tasks. Remote children
    // have no local transcript (it lives on the owning machine), so fall
    // back to the final output captured on the invocation record at turn
    // completion.
    const finalOutput =
      readSessionBackedTaskFinalOutput({
        sessionStateManager,
        taskId,
        afterMessageId: durableInvocation?.promptMessageId,
      }) ||
      (finalTask.status !== BackgroundTaskStatus.Running
        ? (await readSessionFinalTextFromTranscript(taskId)) ||
          (getTaskInvocationByChildSessionId(taskId)?.finalOutput ?? '')
        : '');
    const permissionRejected =
      finalTask.completionReason ===
      AgentTurnCompletionReason.PermissionRejected;

    if (finalOutput) {
      parts.push('', finalOutput);
    } else if (finalTask.status === BackgroundTaskStatus.Running) {
      const progress = readSessionBackedTaskProgress({
        sessionStateManager,
        taskId,
      });
      const latestProgress =
        progress[progress.length - 1]?.details ??
        progress[progress.length - 1]?.text;
      if (latestProgress) {
        parts.push('', `Latest progress: ${latestProgress}`);
      }
      parts.push(`Task is still running in session "${finalTask.sessionId}".`);
    } else if (permissionRejected) {
      const rejectedToolNames = readSessionBackedTaskRejectedToolNames({
        sessionStateManager,
        taskId,
      });
      const target =
        rejectedToolNames.length > 0
          ? `the ${rejectedToolNames.join(', ')} tool call(s)`
          : 'a required tool call';
      parts.push(
        '',
        `The user rejected the permission request for ${target}, so the task stopped before completing.`
      );
    } else {
      parts.push('No output available.');
    }

    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: parts.join('\n'),
    };
  }
}
