import { convertMessageEventToFactoryDroidMessage } from '@factory/common/session';
import {
  FactoryDroidMessage,
  isWorkstreamSetupMessage,
  MessageContentBlockType,
  MessageVisibility,
  TextBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import {
  parseCompactionNoticeMessageId,
  stripSystemReminders,
} from '@factory/utils/messages';
import { mentionsToText } from '@factory/utils/text';

import { MessageRole } from '@/hooks/enums';
import { getConversationStateManager } from '@/services/ConversationStateManager';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';
import type { ConversationTurn } from '@/utils/types';

const TURN_PREVIEW_LENGTH = 80;

/**
 * Extract plain text from a FactoryDroidMessage. Concatenates all text blocks
 * with newlines, each mention link of an assistant reply as its label;
 * non-text blocks (tool calls, images, thinking) are ignored.
 */
export function extractMessageText(message: FactoryDroidMessage): string {
  if (typeof message.content === 'string') {
    return stripSystemReminders(message.content);
  }

  if (!Array.isArray(message.content)) {
    return '';
  }

  return message.content
    .filter(
      (block): block is TextBlock =>
        block.type === MessageContentBlockType.Text &&
        typeof block.text === 'string'
    )
    .map((block) => {
      const text = stripSystemReminders(block.text);
      return message.role === MessageRole.Assistant
        ? mentionsToText(text)
        : text;
    })
    .filter((text) => text.length > 0)
    .join('\n');
}

/**
 * Count non-empty lines in a block of text (treating the trailing newline as
 * not a line of its own).
 */
export function countLines(text: string): number {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n+$/g, '');
  if (!normalized) {
    return 0;
  }
  return normalized.split('\n').length;
}

/**
 * Load a session's conversation history for copy operations: `sessionId`'s,
 * or else the main chat's. Prefers the daemon's SessionStateManager, and for
 * the main chat falls back to the local ConversationStateManager.
 */
export function getConversationHistoryForCopy(
  sessionId?: string | null
): FactoryDroidMessage[] {
  const mainSessionId = getSessionService().getCurrentSessionId();
  const currentSessionId = sessionId ?? mainSessionId;
  if (currentSessionId) {
    try {
      const adapter = getTuiDaemonAdapter();
      const ssm = adapter.getSessionStateManager();
      const mgr = ssm.getSessionManager(currentSessionId);
      if (mgr) {
        const msgs = mgr.getStore().getMessages();
        if (msgs.length > 0) {
          return msgs;
        }
      }
    } catch {
      // Fall through to ConversationStateManager
    }
  }
  // The local conversation is only ever the main chat's.
  return currentSessionId === mainSessionId
    ? getConversationStateManager().getConversationHistory()
    : [];
}

/**
 * Load the full session transcript for copy operations that must include
 * compaction-hidden turns (e.g. "Full transcript"). Reads the durable
 * persisted message events from disk (the session file is authoritative),
 * mirroring rewind, since the in-memory store prunes pre-compaction messages
 * under CLI progressive rendering. Falls back to the in-memory history when
 * there is no session or the persisted read fails/returns nothing.
 */
export async function loadFullConversationHistoryForCopy(
  sessionId?: string | null
): Promise<FactoryDroidMessage[]> {
  const mainSessionId = getSessionService().getCurrentSessionId();
  const currentSessionId = sessionId ?? mainSessionId;
  if (currentSessionId) {
    try {
      // The main chat's file is the one SessionService tracks; another
      // session's, if this machine has it, is found by its id.
      const sessionService = getSessionService();
      const events =
        currentSessionId === mainSessionId
          ? await sessionService.getAllMessageEvents()
          : await sessionService.getAllMessageEvents(currentSessionId);
      const fromDisk = events.map(convertMessageEventToFactoryDroidMessage);
      if (fromDisk.length > 0) {
        return fromDisk;
      }
    } catch (error) {
      logWarn('[ConversationCopy] Failed to load full conversation history', {
        cause: error,
      });
      // Fall through to the in-memory history.
    }
  }
  return getConversationHistoryForCopy(currentSessionId);
}

/**
 * A session's history for the copy selector: the daemon's copy once this
 * client loaded the session, else its file. A Workstream Control tab can show
 * a session from its stored transcript without ever loading it.
 */
export async function loadConversationHistoryForCopy(
  sessionId: string
): Promise<FactoryDroidMessage[]> {
  const loaded = getConversationHistoryForCopy(sessionId);
  return loaded.length > 0
    ? loaded
    : await loadFullConversationHistoryForCopy(sessionId);
}

/**
 * Return true if the message is user-facing (not LLM-only) and carries a
 * role that should appear in copyable transcripts.
 */
function isVisibleCopyableMessage(message: FactoryDroidMessage): boolean {
  if (message.visibility === MessageVisibility.LLMOnly) {
    return false;
  }
  // A compaction notice and a workstream's setup row read back from disk as
  // user messages, but neither is a prompt that starts a turn.
  if (
    parseCompactionNoticeMessageId(message.id) !== undefined ||
    isWorkstreamSetupMessage(message)
  ) {
    return false;
  }
  return (
    message.role === MessageRole.User || message.role === MessageRole.Assistant
  );
}

/**
 * Find the last non-empty text from a message matching the given role.
 */
export function findLastTextByRole(
  history: FactoryDroidMessage[],
  role: MessageRole
): string | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i];
    if (message.role !== role || !isVisibleCopyableMessage(message)) {
      continue;
    }
    const text = extractMessageText(message);
    if (text.trim()) {
      return text;
    }
  }
  return null;
}

function truncateInline(text: string, max: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return '';
  }
  if (normalized.length <= max) {
    return normalized;
  }
  return `${normalized.slice(0, max - 1)}…`;
}

/**
 * Group visible user/assistant messages into turns. A turn starts with a user
 * prompt and includes the subsequent assistant responses (up to the next user
 * prompt). An assistant-only tail (no preceding user prompt) is dropped.
 */
export function buildConversationTurns(
  history: FactoryDroidMessage[]
): ConversationTurn[] {
  const visible = history.filter(isVisibleCopyableMessage);
  const turns: ConversationTurn[] = [];

  let currentUserTexts: string[] = [];
  let currentAssistantTexts: string[] = [];
  let hasUser = false;

  const pushTurn = () => {
    if (!hasUser) {
      return;
    }
    const userText = currentUserTexts.join('\n').trim();
    const assistantText = currentAssistantTexts.join('\n').trim();
    if (!userText && !assistantText) {
      return;
    }
    turns.push({
      turnNumber: turns.length + 1,
      userText,
      assistantText,
      userPreview: truncateInline(userText, TURN_PREVIEW_LENGTH),
      assistantPreview: truncateInline(assistantText, TURN_PREVIEW_LENGTH),
    });
  };

  for (const message of visible) {
    const text = extractMessageText(message);
    if (message.role === MessageRole.User) {
      // Starting a new turn; flush the previous one
      pushTurn();
      currentUserTexts = text ? [text] : [];
      currentAssistantTexts = [];
      hasUser = true;
    } else if (message.role === MessageRole.Assistant) {
      if (!hasUser) {
        // Ignore assistant output with no prior user prompt (e.g. greeter).
        continue;
      }
      if (text) {
        currentAssistantTexts.push(text);
      }
    }
  }
  pushTurn();

  return turns;
}

/**
 * Format a single turn or inclusive range of turns as a human-readable
 * transcript. Turn numbers reference `ConversationTurn.turnNumber` and the
 * range is ordered chronologically regardless of input order.
 */
export function formatTurnRangeTranscript(
  turns: ConversationTurn[],
  anchorTurn: number,
  cursorTurn: number
): string {
  if (turns.length === 0) {
    return '';
  }
  const lo = Math.min(anchorTurn, cursorTurn);
  const hi = Math.max(anchorTurn, cursorTurn);
  const sections: string[] = [];
  for (const turn of turns) {
    if (turn.turnNumber < lo || turn.turnNumber > hi) {
      continue;
    }
    const blocks: string[] = [];
    blocks.push(`Turn ${turn.turnNumber}`);
    if (turn.userText) {
      blocks.push(`User:\n${turn.userText}`);
    }
    if (turn.assistantText) {
      blocks.push(`Assistant:\n${turn.assistantText}`);
    }
    sections.push(blocks.join('\n\n'));
  }
  return sections.join('\n\n---\n\n');
}
