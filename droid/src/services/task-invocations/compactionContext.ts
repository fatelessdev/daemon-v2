import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';

import { readParentDeliveryEligibleTaskInvocationIds } from '@/repl/ScriptRuns';
import {
  ACTIVE_SUBAGENT_UNAVAILABLE_LABEL,
  ACTIVE_SUBAGENTS_REMINDER_HEADER,
  ACTIVE_SUBAGENTS_UNAVAILABLE,
} from '@/services/task-invocations/constants';
import { getUnfinishedTaskInvocationsForParent } from '@/services/task-invocations/taskInvocationStore';
import type {
  ActiveSubagentsRead,
  TaskInvocationState,
} from '@/services/task-invocations/types';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';

/**
 * Summary id of the compaction or serialization boundary whose unfinished
 * subagents and Script runs still owe the session an announcement.
 *
 * Module scope because the boundary is committed by the compaction and
 * serialization writers while a fresh AgentLoop is built for every turn, and
 * in memory only: a session reopened in a new process must not announce for a
 * boundary it did not write.
 */
const pendingCompactionRosterAnnouncementBySession = new Map<string, string>();

/**
 * Record that `summaryId` dropped the session's running subagents and Script
 * runs from the transcript it leaves behind. A boundary committed while an
 * earlier one is still unannounced replaces it: only the newest boundary is in
 * force.
 */
export function markPendingCompactionRosterAnnouncement(
  sessionId: string,
  summaryId: string
): void {
  pendingCompactionRosterAnnouncementBySession.set(sessionId, summaryId);
}

/** Consume the owed announcement, so each boundary is attempted once. */
export function takePendingCompactionRosterAnnouncement(
  sessionId: string
): string | undefined {
  const summaryId = pendingCompactionRosterAnnouncementBySession.get(sessionId);
  if (summaryId !== undefined) {
    pendingCompactionRosterAnnouncementBySession.delete(sessionId);
  }
  return summaryId;
}

/** Clears the module-global pending announcements so they cannot leak between tests. */
export function resetPendingCompactionRosterAnnouncementsForTests(): void {
  pendingCompactionRosterAnnouncementBySession.clear();
}

/**
 * The compacting session's own Task invocations that the ledger still records
 * as unfinished, restricted to the ones whose completion is delivered to this
 * conversation.
 *
 * Recorded state only: no child inspection, no lifecycle or recovery calls.
 * Never throws — a ledger or eligibility failure resolves to
 * {@link ACTIVE_SUBAGENTS_UNAVAILABLE} so a read failure can never disturb the
 * compaction that asked for it.
 */
export async function readUnfinishedSubagents(
  parentSessionId: string
): Promise<ActiveSubagentsRead> {
  try {
    const unfinished = getUnfinishedTaskInvocationsForParent(parentSessionId);
    if (unfinished.length === 0) return [];
    // Script-private children stay private: reuse the existing delivery
    // eligibility rule through its recorded-state read rather than the
    // coordinator accessor, which would register process-wide shutdown and
    // sandbox-reinitialization hooks as a side effect of a read.
    const { eligibleIds, evidenceComplete } =
      await readParentDeliveryEligibleTaskInvocationIds(
        parentSessionId,
        unfinished
      );
    // Undecidable ownership is rejected wholesale rather than per invocation:
    // the lost evidence is a transcript, and which of the candidates it would
    // have claimed for a Script is exactly what cannot be recovered.
    if (!evidenceComplete) return ACTIVE_SUBAGENTS_UNAVAILABLE;
    return unfinished.filter((invocation) =>
      eligibleIds.has(invocation.taskInvocationId)
    );
  } catch (error) {
    logWarn('[Agent] Failed to read unfinished subagents for compaction', {
      cause: error,
    });
    return ACTIVE_SUBAGENTS_UNAVAILABLE;
  }
}

function formatEntry(invocation: TaskInvocationState): string {
  const type =
    escapeUserMessageSystemTags(invocation.subagentType?.trim() ?? '') ||
    ACTIVE_SUBAGENT_UNAVAILABLE_LABEL;
  const description =
    escapeUserMessageSystemTags(invocation.description?.trim() ?? '') ||
    ACTIVE_SUBAGENT_UNAVAILABLE_LABEL;
  return `- ${type}: ${description} [status: ${invocation.status}, child session: ${invocation.childSessionId}, invocation: ${invocation.taskInvocationId}]`;
}

/**
 * Render the read as a system reminder, or `undefined` when there is nothing
 * to say. An empty read is silent; an unavailable one is not, because silence
 * there would claim that nothing was running.
 */
export function formatActiveSubagentsReminder(
  read: ActiveSubagentsRead
): string | undefined {
  if (read === ACTIVE_SUBAGENTS_UNAVAILABLE) {
    return `${SYSTEM_REMINDER_START}
${ACTIVE_SUBAGENTS_REMINDER_HEADER}

The list could not be read; do not assume any finished or is still running.
${SYSTEM_REMINDER_END}`;
  }
  if (read.length === 0) return undefined;

  return `${SYSTEM_REMINDER_START}
${ACTIVE_SUBAGENTS_REMINDER_HEADER}

${read.map(formatEntry).join('\n')}

This is not live status. Their results will arrive as messages when they finish; do not poll, wake, cancel, or resume them based on this list.
${SYSTEM_REMINDER_END}`;
}
