import {
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException } from '@factory/logging';

import { SYSTEM_REMINDER_MESSAGE_ID_PREFIX } from '@/constants/constants';
import { MessageRole, MessageType } from '@/hooks/enums';
import type { HistoryMessage, StateAction } from '@/hooks/types';
import { getSessionService } from '@/services/SessionService';
import { isStandaloneSystemReminder } from '@/utils/systemReminderUtils';
import { generateUUID } from '@/utils/uuid';

function generatePersistedSystemMessageId(text: string): string {
  const id = generateUUID();
  return isStandaloneSystemReminder(text)
    ? `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}${id}`
    : id;
}

/**
 * Persist a system message locally (UI state) and to the session log for compaction visibility.
 * Returns the HistoryMessage created for UI state.
 */
export function persistSystem(
  updateAction: (action: StateAction) => void,
  text: string,
  visibility?: MessageVisibility,
  meta?: { requestId?: string }
): HistoryMessage {
  const id = generatePersistedSystemMessageId(text);
  const resolvedVisibility = visibility ?? MessageVisibility.Both;

  updateAction({
    type: 'ADD_MESSAGE',
    id,
    role: MessageRole.System,
    content: text,
    options: { messageType: MessageType.Text, visibility: resolvedVisibility },
  });

  try {
    const sessionService = getSessionService();
    const message: FactoryDroidMessage = {
      id,
      role: MessageRole.System,
      content: [{ type: MessageContentBlockType.Text, text }],
      visibility: resolvedVisibility,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const appended = meta
      ? sessionService.appendMessage(message, meta)
      : sessionService.appendMessage(message);
    // Unobserved, a failed append (a full disk) is an unhandled rejection,
    // which shuts the process down instead of just losing the notice.
    void appended.catch((error: unknown) => {
      logException(error, '[Messages] Failed to persist system notice');
    });
  } catch {
    // ignore persistence errors for system notices
  }

  return {
    id,
    role: MessageRole.System,
    content: text,
    messageType: MessageType.Text,
    visibility: resolvedVisibility,
  } as HistoryMessage;
}

/** Persist an LLM-only reminder as user-role history for provider replay. */
export async function persistLlmOnlyReminder(
  updateAction: (action: StateAction) => void,
  text: string,
  meta?: {
    compactionSummaryId?: string;
    /**
     * Caller-chosen id giving the persisted row a stable identity instead of
     * a fresh UUID. Must keep the {@link SYSTEM_REMINDER_MESSAGE_ID_PREFIX}
     * prefix, which marks the row as CLI-authored for compaction sanitization.
     */
    messageId?: string;
  }
): Promise<boolean> {
  const { messageId, ...appendMeta } = meta ?? {};
  const id = messageId ?? generatePersistedSystemMessageId(text);
  const now = Date.now();

  try {
    await getSessionService().appendMessage(
      {
        id,
        role: MessageRole.User,
        content: [{ type: MessageContentBlockType.Text, text }],
        visibility: MessageVisibility.LLMOnly,
        createdAt: now,
        updatedAt: now,
      },
      appendMeta
    );
    updateAction({
      type: 'ADD_MESSAGE',
      id,
      role: MessageRole.System,
      content: text,
      options: {
        messageType: MessageType.Text,
        visibility: MessageVisibility.LLMOnly,
      },
    });
    return true;
  } catch (error) {
    logException(error, '[Messages] Failed to persist local notice');
    return false;
  }
}
