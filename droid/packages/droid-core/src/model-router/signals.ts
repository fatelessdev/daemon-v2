import {
  splitSystemReminders,
  stripSystemReminders,
} from '@factory/utils/messages';
import { isSessionTurnUserMessage } from '@factory/utils/session';

import { RECENT_MESSAGE_COUNT } from './constants';

import type {
  ClassifierSignalsInput,
  ClassifierSignals,
  ConversationMessage,
  RecentMessage,
} from './types';

/** Join all `text` blocks in a message into a single string. */
function extractMessageText(message: ConversationMessage): string {
  return message.content
    .filter((b): b is typeof b & { text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

/**
 * Build {@link ClassifierSignals} from a Droid conversation history.
 *
 * This is the canonical implementation: the CLI calls it before every
 * routing decision and the offline eval harness replays it on saved
 * session JSONL files.  Keep it pure — no side effects, no I/O.
 */
export function buildClassifierSignalsFromHistory(
  args: ClassifierSignalsInput
): ClassifierSignals {
  const {
    conversationHistory,
    surface,
    isSubAgent,
    turnNumber,
    sessionId,
    routerModelId,
    conversationSummary,
    summarySuffixStart = 0,
  } = args;

  let hasImages = false;
  const toolCalls: Array<{ name: string; status: 'success' | 'error' }> = [];

  // Pass 1: scan for tool calls + image flags.
  for (const [index, message] of conversationHistory.entries()) {
    for (const block of message.content) {
      if (block.type === 'image' && index >= summarySuffixStart) {
        hasImages = true;
      }
      if (block.type === 'tool_use') {
        toolCalls.push({ name: block.name ?? 'unknown', status: 'success' });
      }
      if (block.type === 'tool_result') {
        const last = toolCalls[toolCalls.length - 1];
        if (last && block.isError) {
          last.status = 'error';
        }
      }
    }
  }

  // Pass 2: walk forward — first user message + initial system info. A
  // reminder row can carry system info but is never the person's message.
  let systemInfo: string | undefined;
  let firstUserMessage: string | undefined;
  for (const message of conversationHistory) {
    if (message.role !== 'user') continue;
    const { text, bodies } = splitSystemReminders(extractMessageText(message));
    if (!systemInfo) {
      const reminders = bodies.map((body) => body.trim()).filter(Boolean);
      if (reminders.length > 0) {
        systemInfo = reminders.join('\n\n');
      }
    }
    const userText = text.trim();
    if (userText && isSessionTurnUserMessage(message)) {
      firstUserMessage = userText;
      break;
    }
  }

  // Pass 3: walk backward — current user message (latest non-empty
  // user turn after stripping system reminders).
  let currentUserMessage = '';
  for (let i = conversationHistory.length - 1; i >= 0; i -= 1) {
    const message = conversationHistory[i]!;
    if (!isSessionTurnUserMessage(message)) continue;
    const userText = stripSystemReminders(extractMessageText(message));
    if (userText) {
      currentUserMessage = userText;
      break;
    }
  }

  // Pass 4: recent messages (user + assistant) oldest-first, bounded
  // by RECENT_MESSAGE_COUNT. The current user message is excluded.
  const recentMessages: RecentMessage[] = [];
  let skippedCurrent = false;
  for (
    let i = conversationHistory.length - 1;
    i >= 0 && recentMessages.length < RECENT_MESSAGE_COUNT;
    i -= 1
  ) {
    const message = conversationHistory[i]!;
    const isUserTurn = isSessionTurnUserMessage(message);
    if (!isUserTurn && message.role !== 'assistant') continue;
    const text = stripSystemReminders(extractMessageText(message));
    if (!text) continue;
    if (!skippedCurrent && isUserTurn && text === currentUserMessage) {
      skippedCurrent = true;
      continue;
    }
    recentMessages.unshift({ role: isUserTurn ? 'user' : 'assistant', text });
  }

  return {
    sessionId,
    surface,
    isSubAgentSession: isSubAgent,
    routerModelId,
    turnCount: turnNumber,
    hasImages,
    recentToolCalls: toolCalls.slice(-10),
    hasFailedToolCalls: toolCalls.some((t) => t.status === 'error'),
    currentUserMessage,
    firstUserMessage:
      firstUserMessage && firstUserMessage !== currentUserMessage
        ? firstUserMessage
        : undefined,
    systemInfo,
    recentMessages: recentMessages.length > 0 ? recentMessages : undefined,
    conversationSummary,
  };
}
