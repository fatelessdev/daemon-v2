import { convertMessageEventToFactoryDroidMessage } from '@factory/common/session';
import {
  AgentTurnCompletionReason,
  type ToolStreamingUpdate,
} from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { readTurnMessageRecordsFromTail } from '@factory/runtime/session-paths';
import {
  isTranscriptTurnAnchor,
  projectTranscriptMessageRecord,
  readSessionTurnFromTail,
} from '@factory/runtime/session-paths/turn';
import {
  buildSessionToolProgressUpdates,
  getLatestSessionAssistantText,
  getSessionTurnFinalText,
  getSubagentCallingMetadata,
  isSessionTurnUserMessage,
  summarizeSessionToolUsage,
} from '@factory/utils/session';

import { getSessionService } from '@/services/SessionService';
import {
  getTaskInvocationForChildTurn,
  updateTaskInvocationResultById,
} from '@/services/task-invocations/taskInvocationStore';

import type { MultiSessionStateManager } from '@factory/daemon-sdk/session';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

const MAX_PROGRESS_UPDATES = 12;

type SessionStateParams = {
  sessionId: string;
  sessionStateManager?: MultiSessionStateManager | null;
};

type NewSessionStateProgressUpdatesParams = SessionStateParams & {
  seenProgressKeys: Set<string>;
};

function getMessagesFromState({
  sessionId,
  sessionStateManager,
}: SessionStateParams): FactoryDroidMessage[] | null {
  try {
    return (
      sessionStateManager?.getSessionManager(sessionId)?.getMessages() ?? null
    );
  } catch (error) {
    logWarn('[sessionStateProgress] Failed to read session messages', {
      sessionId,
      cause: error,
    });
    return null;
  }
}

function getSessionProgressDedupeKey(update: ToolStreamingUpdate): string {
  return [
    update.type,
    update.toolName,
    update.text,
    update.details,
    update.error,
    update.timestamp,
  ].join('|');
}

/** Whether a stable message anchor is present in the current session state. */
export function hasSessionMessageInState({
  sessionId,
  sessionStateManager,
  messageId,
}: SessionStateParams & { messageId: string }): boolean {
  const messages = getMessagesFromState({ sessionId, sessionStateManager });
  return messages?.some((message) => message.id === messageId) ?? false;
}

function getCurrentTurnMessages(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  const latestUserMessageIndex = messages.findLastIndex(
    isSessionTurnUserMessage
  );
  return latestUserMessageIndex === -1
    ? messages
    : messages.slice(latestUserMessageIndex + 1);
}

/** Read final assistant text from messages after an optional stable anchor. */
function readSessionFinalTextFromMessages(
  messages: FactoryDroidMessage[],
  afterMessageId?: string
): string {
  const anchorIndex = afterMessageId
    ? messages.findIndex((message) => message.id === afterMessageId)
    : -1;
  if (afterMessageId && anchorIndex === -1) {
    return '';
  }
  const scopedMessages = afterMessageId
    ? messages.slice(anchorIndex + 1)
    : messages;

  return getLatestSessionAssistantText(scopedMessages);
}

/**
 * Read final assistant text for one exact user-message turn.
 *
 * Unlike the "after anchor" helper, this stops at the next user message so a
 * later resume of the same child cannot replace the recovered turn's result.
 */
export function readSessionTurnFinalTextFromMessages(
  messages: FactoryDroidMessage[],
  turnMessageId: string
): string {
  return getSessionTurnFinalText(messages, turnMessageId);
}

/**
 * Read the latest final assistant text from a persisted session.
 *
 * When `afterMessageId` is provided, only messages appended after that stable
 * user-message anchor are considered. Numeric indexes are unsafe here because
 * compaction can replace the earlier transcript while a resumed turn runs.
 */
export function readSessionFinalTextFromState({
  sessionId,
  sessionStateManager,
  afterMessageId,
}: SessionStateParams & { afterMessageId?: string }): string {
  const messages = getMessagesFromState({ sessionId, sessionStateManager });
  if (!messages) return '';

  return readSessionFinalTextFromMessages(messages, afterMessageId);
}

/** Convert persisted session messages into Task progress updates. */
export function readSessionProgressFromState({
  sessionId,
  sessionStateManager,
}: SessionStateParams): ToolStreamingUpdate[] | null {
  const messages = getMessagesFromState({ sessionId, sessionStateManager });
  if (!messages) return null;
  if (messages.length === 0) return null;

  return buildSessionToolProgressUpdates(messages, {
    maxUpdates: MAX_PROGRESS_UPDATES,
    includeResultParameters: true,
    includeResultFullOutput: true,
  });
}

/**
 * Persist a subagent's completion metadata (reason and cumulative tool-use
 * stats) to the durable invocation store from its own on-disk transcript.
 * The output itself is never copied into the store; it stays only in the
 * session `.jsonl`, which `readSessionFinalTextFromTranscript` reads back.
 *
 * Runs inside the subagent's process at turn completion (before the
 * AgentTurnCompleted notification is emitted), so the durable record always
 * exists regardless of whether the parent client is still connected. The
 * parent's in-memory SSM summary (for the live render) is seeded separately by
 * `DaemonSessionController` on the AgentTurnCompleted notification.
 *
 * Returns true for non-subagent sessions or after confirming the applicable
 * invocation record was durably updated. Failures are reported as false so a
 * caller does not write stronger completion evidence afterward.
 */
export async function persistSubagentTurnCompletion(params: {
  sessionId: string;
  turnId: string;
  completionReason: AgentTurnCompletionReason;
}): Promise<boolean> {
  const { sessionId, turnId, completionReason } = params;
  try {
    const { callingSessionId, callingToolUseId } = getSubagentCallingMetadata(
      getSessionService().getCurrentSessionTags()
    );
    if (!callingSessionId || !callingToolUseId) {
      return true;
    }
    const invocation = getTaskInvocationForChildTurn({
      childSessionId: sessionId,
      promptMessageId: turnId,
    });
    if (!invocation) {
      logWarn('[sessionStateProgress] Missing subagent invocation record', {
        sessionId,
      });
      return false;
    }
    if (
      invocation.completionReason === completionReason &&
      invocation.toolUseCount !== undefined
    ) {
      return true;
    }

    const events = await getSessionService().getAllMessageEvents(sessionId);
    const messages = events.map(convertMessageEventToFactoryDroidMessage);
    const summary = summarizeSessionToolUsage(messages);

    const persisted = await updateTaskInvocationResultById({
      taskInvocationId: invocation.taskInvocationId,
      completionReason,
      toolUseCount: summary.toolUseCount,
      durationMs: summary.durationMs,
    });
    if (!persisted) {
      logWarn(
        '[sessionStateProgress] Subagent invocation disappeared before result persistence',
        { sessionId }
      );
    }
    return persisted;
  } catch (error) {
    logWarn('[sessionStateProgress] Failed to persist subagent turn result', {
      sessionId,
      cause: error,
    });
    return false;
  }
}

/**
 * Read the latest turn's messages from the transcript tail without parsing the
 * whole file, stopping at the latest real prompt. Records whose payload the
 * message model cannot read are dropped.
 */
async function readLatestTurnMessagesFromTranscriptTail(
  sessionId: string
): Promise<FactoryDroidMessage[]> {
  const sessionPath =
    getSessionService().getSessionTranscriptPath(sessionId) ?? '';
  if (!sessionPath) return [];
  const records = await readTurnMessageRecordsFromTail({
    sessionPath,
    isTurnAnchor: isTranscriptTurnAnchor,
  });
  return records.flatMap((record) => {
    const message = projectTranscriptMessageRecord(record);
    return message ? [message] : [];
  });
}

/**
 * Read a session's latest final assistant text from its on-disk `.jsonl`
 * transcript. Serves TaskOutput/TaskStop reads for children whose client-side
 * session state is gone (the session was closed): the transcript is the sole
 * durable home of the output, and the invocation store deliberately holds
 * metadata only. Best-effort: returns '' when the transcript is missing (e.g.
 * a child that failed to launch) or unreadable.
 */
export async function readSessionFinalTextFromTranscript(
  sessionId: string
): Promise<string> {
  try {
    return getLatestSessionAssistantText(
      getCurrentTurnMessages(
        await readLatestTurnMessagesFromTranscriptTail(sessionId)
      )
    );
  } catch (error) {
    logWarn('[sessionStateProgress] Failed to read transcript final text', {
      sessionId,
      cause: error,
    });
    return '';
  }
}

/**
 * Read one exact prompt turn's final assistant text from its transcript.
 * Returns '' when the transcript cannot attribute an answer to the turn (its
 * prompt is missing or a message inside it is unreadable), so a neighbouring
 * turn's text is never reported as this one's.
 */
export async function readSessionTurnFinalTextFromTranscript(
  sessionId: string,
  turnMessageId: string
): Promise<string> {
  try {
    const sessionPath =
      getSessionService().getSessionTranscriptPath(sessionId) ?? '';
    if (!sessionPath) return '';
    const { finalOutput } = await readSessionTurnFromTail({
      sessionPath,
      turnMessageId,
    });
    return finalOutput ?? '';
  } catch (error) {
    logWarn(
      '[sessionStateProgress] Failed to read transcript turn final text',
      {
        sessionId,
        cause: error,
      }
    );
    return '';
  }
}

/** Read progress updates not yet seen by a polling caller. */
export function readNewSessionStateProgressUpdates({
  sessionId,
  sessionStateManager,
  seenProgressKeys,
}: NewSessionStateProgressUpdatesParams): ToolStreamingUpdate[] | null {
  const progressUpdates = readSessionProgressFromState({
    sessionId,
    sessionStateManager,
  });
  if (!progressUpdates) return null;

  const newUpdates: ToolStreamingUpdate[] = [];
  for (const update of progressUpdates) {
    const progressUpdate = {
      ...update,
      subagentSessionId: update.subagentSessionId ?? sessionId,
    };
    const key = getSessionProgressDedupeKey(progressUpdate);
    if (seenProgressKeys.has(key)) continue;
    seenProgressKeys.add(key);
    newUpdates.push(progressUpdate);
  }
  return newUpdates;
}
