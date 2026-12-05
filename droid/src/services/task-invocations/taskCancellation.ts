import { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';

import { DelegationCore } from '@/services/delegation/DelegationCore';
import { TaskGenerationCloseOutcome } from '@/services/task-invocations/enums';
import {
  getTaskInvocationDescendantIds,
  getTaskInvocationById,
  getTaskInvocationByChildSessionId,
  closeTaskInvocationIfLatest,
  isActiveTaskInvocationStatus,
} from '@/services/task-invocations/taskInvocationStore';
import type { TaskInvocationState } from '@/services/task-invocations/types';

/**
 * Stop one exact Task generation without racing a resumed generation.
 * `stoppedByUser` records that the user, not an agent, asked for the stop.
 * A generation a resume replaced is a failed stop, since the resumed one
 * keeps running; one that already finished is left as it is.
 */
export async function stopTaskInvocation(
  invocation: TaskInvocationState,
  { stoppedByUser = false }: { stoppedByUser?: boolean } = {}
): Promise<{
  didStopFail: boolean;
  outcome?: TaskGenerationCloseOutcome;
  authoritativeInvocation?: TaskInvocationState;
}> {
  const adapter = new DelegationCore();
  try {
    const outcome = await closeTaskInvocationIfLatest({
      taskInvocationId: invocation.taskInvocationId,
      childSessionId: invocation.childSessionId,
      completionReason: AgentTurnCompletionReason.Cancelled,
      stoppedByUser,
      closeChild: async () => {
        try {
          await adapter.interruptSession(invocation.childSessionId);
        } catch (error) {
          logWarn('[Agent] Failed to interrupt Task session', {
            sessionId: invocation.childSessionId,
            cause: error,
          });
        }
        await adapter.closeSession(invocation.childSessionId);
      },
    });
    return {
      didStopFail: outcome === TaskGenerationCloseOutcome.Superseded,
      outcome,
      authoritativeInvocation: getTaskInvocationById(
        invocation.taskInvocationId
      ),
    };
  } catch (error) {
    logWarn('[Agent] Failed to close Task session', {
      sessionId: invocation.childSessionId,
      cause: error,
    });
    return {
      didStopFail: true,
      authoritativeInvocation: getTaskInvocationById(
        invocation.taskInvocationId
      ),
    };
  }
}

/**
 * Cancel every active Task descendant of a session, leaf-first: interrupt the
 * child, close its session so the daemon releases the process slot, then
 * reconcile the durable invocation as cancelled without replacing stronger
 * terminal evidence. Best-effort per operation so one stuck descendant does
 * not strand the rest. Shared by the foreground completion cleanup and
 * TaskStop so both paths interrupt, close, and terminalize the same graph
 * identically. A successful close is authoritative even if interrupt failed.
 * Returns whether any close failed so callers can decide whether to report
 * success. Records cancellation latency once when at least one descendant was
 * processed.
 */
export async function cancelActiveTaskDescendants(
  parentSessionId: string
): Promise<{ didAnyStopFail: boolean }> {
  let descendantSessionIds: string[];
  try {
    descendantSessionIds = getTaskInvocationDescendantIds(
      parentSessionId,
      isActiveTaskInvocationStatus
    );
  } catch (error) {
    logWarn('[Agent] Failed to resolve Task descendants', {
      sessionId: parentSessionId,
      cause: error,
    });
    return { didAnyStopFail: true };
  }
  if (descendantSessionIds.length === 0) {
    return { didAnyStopFail: false };
  }

  const startedAt = Date.now();
  let didAnyStopFail = false;
  for (const sessionId of descendantSessionIds) {
    let invocation: ReturnType<typeof getTaskInvocationByChildSessionId>;
    try {
      invocation = getTaskInvocationByChildSessionId(sessionId);
    } catch (error) {
      didAnyStopFail = true;
      logWarn('[Agent] Failed to resolve Task descendant', {
        sessionId,
        cause: error,
      });
      continue;
    }
    if (!invocation) {
      didAnyStopFail = true;
      logWarn('[Agent] Task descendant disappeared from ledger', {
        sessionId,
      });
      continue;
    }
    const result = await stopTaskInvocation(invocation);
    if (result.didStopFail) {
      didAnyStopFail = true;
    }
  }
  Metrics.recordHistogram(
    Metric.TASK_INVOCATION_CANCELLATION_LATENCY_MS,
    Date.now() - startedAt
  );
  return { didAnyStopFail };
}
