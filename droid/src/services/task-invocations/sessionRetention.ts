import { logInfo, logWarn } from '@factory/logging';

import { getParentTaskHandoffs } from '@/repl/ScriptRuns';
import { getSessionService } from '@/services/SessionService';
import {
  isTerminalTaskDeliverySettled,
  readDeliveredTaskInvocationIds,
} from '@/services/task-invocations/BackgroundTaskCompletionInjector';
import { getTaskInvocationOutcomeService } from '@/services/task-invocations/TaskInvocationOutcomeService';
import {
  getBackgroundTaskCompletionCandidatesForParent,
  getNewestTaskInvocationsByChildTurn,
  hasLiveTaskInvocationDescendant,
  isFinishedTask,
} from '@/services/task-invocations/taskInvocationStore';
import type { TaskInvocationState } from '@/services/task-invocations/types';

interface SessionRetentionDeps {
  reconcileStaleInvocations: (
    parentSessionId: string,
    localActiveSessionIds: ReadonlySet<string>
  ) => Promise<void>;
  hasLiveDescendant: (
    sessionId: string,
    hostedSessionIds: ReadonlySet<string>
  ) => boolean;
  getBackgroundCompletionCandidates: (
    parentSessionId: string
  ) => TaskInvocationState[];
  getTaskHandoffs: (
    parentSessionId: string,
    invocations: readonly TaskInvocationState[]
  ) => ReturnType<typeof getParentTaskHandoffs>;
  /** Only consulted for rows that recorded no parent transcript path. */
  resolveSessionTranscriptPath: (parentSessionId: string) => string | undefined;
  /** Resolves to undefined when none of the named transcripts exists. */
  readDeliveredInvocationIds: (params: {
    sessionPaths: readonly string[];
    taskInvocationIds: readonly string[];
  }) => Promise<ReadonlySet<string> | undefined>;
}

/**
 * Receipts for each invocation, read from the parent transcript that
 * invocation itself was recorded against.
 *
 * A parent can accumulate several transcripts across its history, and a
 * receipt only ever lands in the one its invocation was recorded under, so an
 * invocation whose own transcript is gone has no evidence either way even if
 * a sibling's transcript still exists. Those invocations come back as
 * `unprovable` instead of being mistaken for undelivered. Rows with no
 * recorded path fall back to resolving the session, which is deferred until
 * needed because the daemon host has no loaded session and that lookup scans
 * every project directory.
 */
async function readDeliveryEvidence(
  deps: SessionRetentionDeps,
  parentSessionId: string,
  invocations: readonly TaskInvocationState[]
): Promise<{
  delivered: ReadonlySet<string>;
  unprovable: ReadonlySet<string>;
}> {
  const idsByTranscriptPath = new Map<string, string[]>();
  const unprovable = new Set<string>();
  let fallbackPath: string | undefined;
  let fallbackResolved = false;
  for (const invocation of invocations) {
    let sessionPath = invocation.parentTranscriptPath;
    if (!sessionPath) {
      if (!fallbackResolved) {
        fallbackPath = deps.resolveSessionTranscriptPath(parentSessionId);
        fallbackResolved = true;
      }
      sessionPath = fallbackPath;
    }
    if (!sessionPath) {
      unprovable.add(invocation.taskInvocationId);
      continue;
    }
    const ids = idsByTranscriptPath.get(sessionPath) ?? [];
    ids.push(invocation.taskInvocationId);
    idsByTranscriptPath.set(sessionPath, ids);
  }

  const delivered = new Set<string>();
  for (const [sessionPath, taskInvocationIds] of idsByTranscriptPath) {
    const deliveredIds = await deps.readDeliveredInvocationIds({
      sessionPaths: [sessionPath],
      taskInvocationIds,
    });
    if (!deliveredIds) {
      for (const taskInvocationId of taskInvocationIds) {
        unprovable.add(taskInvocationId);
      }
      continue;
    }
    for (const taskInvocationId of deliveredIds) {
      delivered.add(taskInvocationId);
    }
  }
  return { delivered, unprovable };
}

function buildDefaultDeps(): SessionRetentionDeps {
  return {
    reconcileStaleInvocations: (parentSessionId, localActiveSessionIds) =>
      getTaskInvocationOutcomeService().reconcileStaleInvocations(
        parentSessionId,
        undefined,
        { localActiveSessionIds }
      ),
    hasLiveDescendant: (sessionId, hostedSessionIds) =>
      hasLiveTaskInvocationDescendant({ sessionId, hostedSessionIds }),
    getBackgroundCompletionCandidates:
      getBackgroundTaskCompletionCandidatesForParent,
    getTaskHandoffs: getParentTaskHandoffs,
    resolveSessionTranscriptPath: (parentSessionId) =>
      getSessionService().getSessionTranscriptPath(parentSessionId) ??
      undefined,
    readDeliveredInvocationIds: readDeliveredTaskInvocationIds,
  };
}

/** Records why a session was held so a long retention can be traced to its work. */
function logRetention(
  sessionId: string,
  reason: 'live_descendant' | 'pending_script_handoff' | 'awaiting_receipt',
  taskInvocationIds?: readonly string[]
): void {
  logInfo('[Agent] Retaining session for task work', {
    sessionId,
    reason,
    ...(taskInvocationIds ? { taskInvocationIds } : {}),
  });
}

/**
 * Whether the daemon still owes this session Task work, and so must not
 * unload it on inactivity.
 *
 * Two independent obligations keep a session loaded, both derived from the
 * durable ledger and transcripts rather than any one process's memory:
 *
 * 1. A live invocation somewhere below it is still running. Delegation is
 *    silent from the parent's side, so the parent looks idle for the whole
 *    time its tree works, foreground or background, at any depth.
 * 2. A background child has finished but its completion has not reached the
 *    parent yet. The handoff only counts as done once the parent's own
 *    durable turn outcome for that exact invocation exists, so an unloaded
 *    parent cannot drop a result that was already produced.
 *
 * Resolves true for either obligation, false for a finished Task whose ledger
 * it can read whole, and undefined when it cannot tell (any other session, a
 * failed check, a receipt whose transcript is gone).
 */
export async function shouldRetainSessionForTaskWork(
  params: {
    sessionId: string;
    activeSessionIds: readonly string[];
  },
  depsOverrides?: Partial<SessionRetentionDeps>
): Promise<boolean | undefined> {
  const deps: SessionRetentionDeps = {
    ...buildDefaultDeps(),
    ...depsOverrides,
  };
  const { sessionId } = params;
  const hostedSessionIds = new Set(params.activeSessionIds);
  const nothingOwed = () => (isFinishedTask(sessionId) ? false : undefined);

  try {
    // Settle this session's own stale generations first so a child whose
    // process is authoritatively gone releases the parent on this same pass
    // instead of holding it for the rest of the process lease.
    await deps.reconcileStaleInvocations(sessionId, hostedSessionIds);

    if (deps.hasLiveDescendant(sessionId, hostedSessionIds)) {
      logRetention(sessionId, 'live_descendant');
      return true;
    }

    const candidates = getNewestTaskInvocationsByChildTurn(
      deps.getBackgroundCompletionCandidates(sessionId)
    );
    // A completion can only be owed once it exists and was recorded under the
    // durable contract; a pre-ledger row has no receipt to wait for.
    const terminal = candidates.filter(
      (invocation) =>
        invocation.completionReason !== undefined &&
        invocation.completionEvidenceVersion !== undefined
    );
    if (terminal.length === 0) {
      return nothingOwed();
    }

    const { deliveryEligible: deliveryEligibleInvocationIds, pendingHandoff } =
      await deps.getTaskHandoffs(sessionId, terminal);
    // A terminal Script has not published these yet. The child's own hook
    // claim does not settle them: the handoff still has to reach the parent.
    const pendingHandoffIds = terminal
      .map((invocation) => invocation.taskInvocationId)
      .filter((taskInvocationId) => pendingHandoff.has(taskInvocationId));
    if (pendingHandoffIds.length > 0) {
      logRetention(sessionId, 'pending_script_handoff', pendingHandoffIds);
      return true;
    }
    // Drop the abandoned ones before touching the transcript: they are
    // settled without a receipt, so reading for them would be wasted work.
    const awaitingReceipt = terminal.filter(
      (invocation) =>
        !isTerminalTaskDeliverySettled({
          invocation,
          deliveredInvocationIds: new Set(),
          deliveryEligibleInvocationIds,
        })
    );
    if (awaitingReceipt.length === 0) {
      return nothingOwed();
    }

    const { delivered: deliveredInvocationIds, unprovable } =
      await readDeliveryEvidence(deps, sessionId, awaitingReceipt);
    // Pinning on debt no readable transcript can prove would keep the session
    // loaded forever.
    const owedIds = awaitingReceipt
      .filter(
        (invocation) =>
          !unprovable.has(invocation.taskInvocationId) &&
          !isTerminalTaskDeliverySettled({
            invocation,
            deliveredInvocationIds,
            deliveryEligibleInvocationIds,
          })
      )
      .map((invocation) => invocation.taskInvocationId);
    if (owedIds.length === 0) {
      return unprovable.size > 0 ? undefined : nothingOwed();
    }
    logRetention(sessionId, 'awaiting_receipt', owedIds);
    return true;
  } catch (error) {
    logWarn('[Agent] Task retention check failed', {
      sessionId,
      cause: error,
    });
    return undefined;
  }
}
