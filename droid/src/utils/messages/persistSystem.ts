import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { SessionNotificationType } from '@factory/droid-sdk-core/protocol/droid';
import {
  ContentBlock,
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageVisibility,
  systemNoticeMarker,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  getCompactionNoticeMessageId,
  toolResultErrorMessage,
} from '@factory/utils/messages';
import {
  HARNESS_AUTHORED_REMINDER_MESSAGE_ID_PREFIX,
  SYSTEM_REMINDER_MESSAGE_ID_PREFIX,
} from '@factory/utils/session';

import { COMPACTION_SESSION_START_MESSAGE_ID_PREFIX } from '@/constants/constants';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { MessageRole, MessageType } from '@/hooks/enums';
import type { HistoryMessage, StateAction } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getSessionService } from '@/services/SessionService';
import { HarnessReminder } from '@/utils/messages/enums';
import { isStandaloneSystemReminder } from '@/utils/systemReminderUtils';
import type { SystemNoticeVisibility } from '@/utils/types';
import { generateUUID } from '@/utils/uuid';

/**
 * A fresh id under the reminder prefix: the default for an LLM-only reminder
 * row, so a notice in plain words is no more a prompt to transcript turn
 * readers than a reminder block is.
 */
export function generateReminderMessageId(): string {
  return `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}${generateUUID()}`;
}

/**
 * Whether routes with a developer role send each harness-authored reminder
 * in that role, and Claude routes as a system message: the one place that
 * decides it. A reminder still true wherever it is replayed, a mode or a
 * fact about what happened, goes higher. A one-turn instruction stays in the
 * user role, since every later request replays it after it stopped
 * applying. The role is fixed when a row is written, so a change here
 * applies to rows written afterwards.
 */
const SENT_IN_HIGHER_ROLE: Record<HarnessReminder, boolean> = {
  [HarnessReminder.SpecMode]: true,
  [HarnessReminder.RequestInterrupted]: true,
  [HarnessReminder.ScriptInterrupted]: true,
  [HarnessReminder.SteeringContinuity]: true,
  [HarnessReminder.MediaLimit]: true,
  [HarnessReminder.CompressAcknowledgement]: true,
  [HarnessReminder.ContextMeter]: true,
  [HarnessReminder.McpReadinessRecovery]: true,
  [HarnessReminder.AmbientHeld]: true,
  [HarnessReminder.LedgerProgress]: true,
  [HarnessReminder.WorkstreamTasksProgress]: true,
  [HarnessReminder.PluginSetup]: true,
  [HarnessReminder.TodoCompletion]: false,
  [HarnessReminder.Continue]: false,
  [HarnessReminder.IncompleteResponse]: false,
  // Right after a provider refusal, operator authority would read as
  // overriding the stop.
  [HarnessReminder.ProviderFailure]: false,
  [HarnessReminder.IdenticalToolCalls]: false,
  // It can ask for no reply, which a higher role would keep repeating.
  [HarnessReminder.ToolCatalogSettled]: false,
};

/** Whether {@link SENT_IN_HIGHER_ROLE} sends `kind` higher once the rollout is on. */
export function isSentInHigherRole(kind: HarnessReminder): boolean {
  return SENT_IN_HIGHER_ROLE[kind];
}

/**
 * A fresh id for a `kind` reminder: under the harness-authored prefix when
 * {@link SENT_IN_HIGHER_ROLE} sends the kind higher and the
 * `harness_authored_system_reminders` rollout is on, an ordinary reminder id
 * otherwise.
 */
export function generateHarnessReminderMessageId(
  kind: HarnessReminder
): string {
  return isSentInHigherRole(kind) &&
    getFlag(FactoryFeatureFlags.HarnessAuthoredSystemReminders)
    ? `${HARNESS_AUTHORED_REMINDER_MESSAGE_ID_PREFIX}${generateUUID()}`
    : generateReminderMessageId();
}

function generatePersistedSystemMessageId(text: string): string {
  return isStandaloneSystemReminder(text)
    ? generateReminderMessageId()
    : generateUUID();
}

/**
 * The notice a committed compaction leaves where it happened. Clients render
 * the line from its id; the text is for older clients.
 */
export function buildCompactionNotice(
  compactionId: string,
  compactedTokens: number | undefined
): { id: string; text: string; visibility: SystemNoticeVisibility } {
  return {
    id: getCompactionNoticeMessageId(compactionId, compactedTokens),
    text: getI18n().t('common:compaction.notice'),
    visibility: MessageVisibility.UserOnly,
  };
}

/**
 * A row the CLI authored, in both of its shapes: the message persisted or
 * published for it, and the action that adds it to local history. Both carry
 * one id, so they stay the same row.
 */
interface AuthoredRow {
  message: FactoryDroidMessage;
  action: StateAction;
}

export function buildSystemNotice(
  text: string,
  visibility: SystemNoticeVisibility,
  id = generatePersistedSystemMessageId(text)
): AuthoredRow {
  const now = Date.now();
  return {
    action: {
      type: 'ADD_MESSAGE',
      id,
      role: MessageRole.System,
      content: text,
      options: { messageType: MessageType.Text, visibility },
    },
    message: {
      id,
      role: MessageRole.System,
      ...systemNoticeMarker(visibility),
      content: [{ type: MessageContentBlockType.Text, text }],
      visibility,
      createdAt: now,
      updatedAt: now,
    },
  };
}

/**
 * Persist a system message locally (UI state) and to the session log for compaction visibility.
 * Returns the HistoryMessage created for UI state.
 *
 * A notice never carries a request id. On a message row the id means "this
 * request's prompt is this row", so a client retires the pending row it holds
 * for that request; a notice reports on a request instead. A prompt the daemon
 * will not run is returned to its composer by the daemon's hand-back notice,
 * which is the one report that settles the pending row.
 */
export function persistSystem(
  updateAction: (action: StateAction) => void,
  text: string,
  visibility?: SystemNoticeVisibility,
  meta?: {
    /** A caller-chosen id in a namespace clients cannot write, instead of a fresh one. */
    messageId?: string;
  }
): HistoryMessage {
  const resolvedVisibility = visibility ?? MessageVisibility.Both;
  const { action, message } = buildSystemNotice(
    text,
    resolvedVisibility,
    meta?.messageId
  );

  updateAction(action);

  try {
    const appended = getSessionService().appendMessage(message);
    // Unobserved, a failed append (a full disk) is an unhandled rejection,
    // which shuts the process down instead of just losing the notice.
    void appended.catch((error: unknown) => {
      logException(error, '[Messages] Failed to persist system notice');
    });
  } catch {
    // ignore persistence errors for system notices
  }

  return {
    id: message.id,
    role: MessageRole.System,
    content: text,
    messageType: MessageType.Text,
    visibility: resolvedVisibility,
  } as HistoryMessage;
}

/**
 * Show a user-only system notice that is never written to the transcript. A
 * transcript that has just rejected the submitted message cannot hold a notice
 * about it, and clients only learn of a message once its append succeeds, so
 * the notice goes to the local history directly and to remote clients as a
 * CREATE_MESSAGE. It carries no request id: clients read a request-correlated
 * message as that request's prompt confirmed, which would drop a prompt the
 * host hands back unsent. User-only is intrinsic: a message the transcript
 * never stored would otherwise reach the model from live history but never
 * from a replay.
 */
export function showUnstoredSystemNotice(
  updateAction: (action: StateAction) => void,
  text: string
): void {
  const { action, message } = buildSystemNotice(
    text,
    MessageVisibility.UserOnly
  );
  updateAction(action);
  agentEventBus.emit(AgentEvent.ProjectNotification, {
    notification: { type: SessionNotificationType.CREATE_MESSAGE, message },
  });
}

/**
 * An LLM-only reminder: user-role in the transcript, which provider replay
 * needs, and system-role in local history.
 *
 * `id` is stored as given. Left out, the row gets a fresh id under the
 * reminder prefix, so transcript turn readers do not take it for a prompt.
 * A caller's own id for a generated reminder keeps that prefix: an id
 * outside it on text in plain words reads as a prompt. A prompt's hook
 * context row passes its prompt-owned id instead.
 *
 * `harnessReminder` names a reminder the harness wrote in full, and gives a
 * row without its own id one from {@link generateHarnessReminderMessageId}.
 */
export function buildLlmOnlyReminder(
  text: string,
  {
    id: givenId,
    harnessReminder,
  }: {
    id?: string;
    harnessReminder?: HarnessReminder;
  } = {}
): AuthoredRow {
  const id =
    givenId ??
    (harnessReminder === undefined
      ? generateReminderMessageId()
      : generateHarnessReminderMessageId(harnessReminder));
  const now = Date.now();
  return {
    message: {
      id,
      role: MessageRole.User,
      content: [{ type: MessageContentBlockType.Text, text }],
      visibility: MessageVisibility.LLMOnly,
      createdAt: now,
      updatedAt: now,
    },
    action: {
      type: 'ADD_MESSAGE',
      id,
      role: MessageRole.System,
      content: text,
      options: {
        messageType: MessageType.Text,
        visibility: MessageVisibility.LLMOnly,
      },
    },
  };
}

/**
 * An LLM-only context message: user-role content blocks in the transcript,
 * appended to local history as the same blocks.
 */
export function buildLlmOnlyContextRow(
  id: string,
  content: ContentBlock[]
): AuthoredRow {
  const now = Date.now();
  return {
    message: {
      id,
      role: MessageRole.User,
      content,
      visibility: MessageVisibility.LLMOnly,
      createdAt: now,
      updatedAt: now,
    },
    action: { type: 'ADD_CONTEXT_MESSAGE', id, content },
  };
}

type AuthoredRowMeta = {
  compactionSummaryId?: string;
  /**
   * The session the row is for. Nothing is written if another session is
   * current at the call; a row admitted then is written to this session's
   * transcript even if another session becomes current before the write
   * lands.
   */
  sessionId?: string;
};

async function writeThenPublish(
  updateAction: (action: StateAction) => void,
  row: AuthoredRow,
  meta: AuthoredRowMeta,
  refusedWrite: 'drop' | 'reject'
): Promise<boolean> {
  const { message, action } = row;
  const { sessionId, ...appendMeta } = meta;
  const sessionService = getSessionService();
  const owner = sessionService.getCurrentSessionId();
  const sessionPath = sessionService.getSessionTranscriptPath();
  if (owner === null || sessionPath === null) return false;
  if (sessionId !== undefined && sessionId !== owner) return false;

  let appended = false;
  try {
    ({ appended } = await sessionService.appendMessageToSession(message, {
      sessionId: owner,
      sessionPath,
      id: message.id,
      meta: appendMeta,
    }));
    if (appended && sessionService.getCurrentSessionId() === owner) {
      updateAction(action);
    }
  } catch (error) {
    if (appended || refusedWrite === 'drop') {
      logException(error, '[Messages] Failed to persist local notice', {
        sessionId: owner,
        messageId: message.id,
      });
    } else {
      throw error;
    }
  }
  return appended;
}

/**
 * Write a row the CLI authored, for the model or for the user, to the
 * transcript, then publish the action that shows it. Resolves whether the
 * transcript of the session current at the call accepted this write, whatever
 * then becomes of publishing it. `updateAction` writes the current session's
 * history, so an accepted row is published only while that session is still
 * current.
 */
export async function persistThenPublish(
  updateAction: (action: StateAction) => void,
  row: AuthoredRow,
  meta: AuthoredRowMeta
): Promise<boolean> {
  return await writeThenPublish(updateAction, row, meta, 'drop');
}

/**
 * {@link persistThenPublish} for a row the turn cannot go on without: a
 * write the transcript refused rejects with what refused it. It still
 * resolves false, with nothing written, when no session or another session
 * is current, or the transcript is frozen or already holds the id.
 */
export async function persistTurnRow(
  updateAction: (action: StateAction) => void,
  row: AuthoredRow,
  meta: AuthoredRowMeta
): Promise<boolean> {
  return await writeThenPublish(updateAction, row, meta, 'reject');
}

/**
 * Persist an LLM-only reminder as user-role history for provider replay,
 * stored and published as {@link persistThenPublish} decides.
 */
export async function persistLlmOnlyReminder(
  updateAction: (action: StateAction) => void,
  text: string,
  meta?: {
    compactionSummaryId?: string;
    /**
     * Caller-chosen id giving the persisted row a stable identity instead of
     * a fresh reminder id, and unique to this reminder: the transcript accepts
     * an id once. Must keep the {@link SYSTEM_REMINDER_MESSAGE_ID_PREFIX}
     * prefix, which marks the row as CLI-authored for compaction sanitization
     * and as no prompt for transcript turn readers.
     */
    messageId?: string;
    /**
     * The harness-authored reminder the text is, as
     * {@link buildLlmOnlyReminder} describes. Ignored with a `messageId`.
     */
    harnessReminder?: HarnessReminder;
    /**
     * The session the reminder is for, checked as {@link persistThenPublish}
     * describes.
     */
    sessionId?: string;
  }
): Promise<boolean> {
  const { messageId, harnessReminder, ...rowMeta } = meta ?? {};
  return await persistThenPublish(
    updateAction,
    buildLlmOnlyReminder(text, { id: messageId, harnessReminder }),
    rowMeta
  );
}

/**
 * Records the error results of tool calls the loop settled without running
 * them, one per call, as one UserOnly tool message under `messageId`, the id
 * live clients were notified under. On reload pairing repair answers each
 * tool_use with the result the live process sent, so a call whose assistant
 * message never reaches the transcript stays out: its record would answer no
 * tool_use. Persistence is
 * fire-and-forget and reaches storage only (the adapter drops tool
 * MessageCreated without a request id).
 */
export function persistUnrunToolSettlementsInBackground({
  toolIds,
  error,
  messageId,
}: {
  toolIds: readonly string[];
  error: string;
  messageId: string;
}): void {
  if (toolIds.length === 0) return;

  const now = Date.now();
  const toolResultMessage: FactoryDroidMessage = {
    id: messageId,
    role: MessageRole.Tool,
    content: toolIds.map((toolUseId) => ({
      type: MessageContentBlockType.ToolResult,
      toolUseId,
      content: toolResultErrorMessage(error),
      isError: true,
    })),
    visibility: MessageVisibility.UserOnly,
    createdAt: now,
    updatedAt: now,
  };
  const sessionService = getSessionService();
  const sessionId = sessionService.getCurrentSessionId();
  void sessionService
    .appendMessage(toolResultMessage)
    .catch((cause: unknown) => {
      logException(cause, '[Agent] Failed to persist settled tool results', {
        toolIds: [...toolIds],
      });
    })
    .finally(() => {
      if (sessionId) {
        agentEventBus.emit(AgentEvent.ToolMessage, {
          message: toolResultMessage,
          sessionId,
        });
      }
    });
}

/**
 * Persist the context a compaction's SessionStart run returned as an LLM-only
 * reminder filed under the summary, so the request after the compaction
 * carries it after the summary. The id names the summary, as the compaction
 * rosters' ids do.
 */
export function persistCompactionSessionStartContext(
  updateAction: (action: StateAction) => void,
  context: string,
  meta: { compactionSummaryId: string; sessionId: string }
): Promise<boolean> {
  return persistLlmOnlyReminder(updateAction, context, {
    ...meta,
    messageId: `${COMPACTION_SESSION_START_MESSAGE_ID_PREFIX}${meta.compactionSummaryId}`,
  });
}
