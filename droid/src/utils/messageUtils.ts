import {
  LocallyPersistedTextBlock,
  LocallyPersistedToolUseBlock,
  LocallyPersistedToolResultBlock,
} from '@factory/common/session';
import { QueuePlacement } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { getClientMessageWindow } from '@factory/utils/messages';

import { MessageRole, ToolCallStatus } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { DroidMessageEvent } from '@/services/types';
import type { ToolExecution } from '@/types/types';
import { findLogicalBoundaryIndex } from '@/utils/uiProjection';

export function resolveQueuePlacement(
  queuePlacement?: QueuePlacement
): QueuePlacement {
  return queuePlacement ?? QueuePlacement.EndOfTurn;
}

export function getHistoryMessageSourceId(
  message: Pick<HistoryMessage, 'id' | 'sourceMessageId'>
): string {
  return message.sourceMessageId ?? message.id;
}

/**
 * Calculates session metrics from message events.
 * Converts raw message events to UI messages format and calculates logical boundary.
 */
export function calculateSessionMetrics(
  messageEvents: DroidMessageEvent[]
): { staticBoundaryIndex: number; totalMessages: number } | null {
  try {
    const uiMessages: Array<HistoryMessage | ToolExecution> = [];
    const pendingToolCalls = new Map<string, ToolExecution>();

    for (const event of messageEvents) {
      const message = event.message;
      let textContent = '';

      if (typeof message.content === 'string') {
        textContent = message.content;
      } else if (Array.isArray(message.content)) {
        textContent = message.content
          .filter((block) => block.type === 'text')
          .map((block) => (block as LocallyPersistedTextBlock).text || '')
          .join('\n');

        if (message.role === MessageRole.Assistant) {
          const toolUseBlocks = message.content.filter(
            (block) => block.type === 'tool_use'
          );
          for (const block of toolUseBlocks) {
            const toolBlock = block as LocallyPersistedToolUseBlock;
            const toolExec: ToolExecution = {
              id: toolBlock.id,
              toolName: toolBlock.name,
              toolInput: toolBlock.input || {},
              status: ToolCallStatus.Completed,
            };
            pendingToolCalls.set(toolBlock.id, toolExec);
            uiMessages.push(toolExec);
          }
        }

        const toolResultBlocks = message.content.filter(
          (block) => block.type === 'tool_result'
        );
        for (const block of toolResultBlocks) {
          const resultBlock = block as LocallyPersistedToolResultBlock;
          const toolExec = pendingToolCalls.get(resultBlock.tool_use_id);
          if (toolExec) {
            if (typeof resultBlock.content === 'string') {
              toolExec.result = resultBlock.content;
            } else if (Array.isArray(resultBlock.content)) {
              toolExec.result = resultBlock.content
                .filter((b) => b.type === 'text')
                .map((b) => (b as LocallyPersistedTextBlock).text || '')
                .join('\n');
            }
            toolExec.isError = resultBlock.is_error || false;
          }
        }
      }

      if (textContent || message.role === MessageRole.User) {
        const historyMessage: HistoryMessage = {
          id: event.id,
          role: message.role,
          content: textContent,
          visibility: message.visibility,
        };
        uiMessages.push(historyMessage);
      }
    }

    const staticBoundaryIndex = findLogicalBoundaryIndex(uiMessages);
    const totalMessages = uiMessages.length;

    return { staticBoundaryIndex, totalMessages };
  } catch {
    logWarn('Failed to calculate session metrics');
    return null;
  }
}

/**
 * Maximum number of most-recent messages included in a session snapshot sent to
 * a client on load. Long-running sessions can accumulate thousands of messages;
 * serializing the full history produces a payload too large to deliver over the
 * relay WebSocket in a single frame, which surfaces to the user as a spurious
 * "computer disconnected" (relay close code 4001). The client renders history
 * only, so a trailing window is sufficient; the agent's context is loaded
 * separately into the ConversationStateManager.
 */
const MAX_CLIENT_SESSION_MESSAGES = 100;

type ClientMessageLike = { role: string; content: unknown };

/**
 * Caps a session's messages to the trailing {@link MAX_CLIENT_SESSION_MESSAGES}
 * for delivery to a client, snapping to a clean message boundary.
 */
export function getClientSessionMessageWindow<T extends ClientMessageLike>(
  messages: T[],
  maxCount: number = MAX_CLIENT_SESSION_MESSAGES
): { messages: T[]; hasOlderMessages: boolean } {
  return getClientMessageWindow(messages, maxCount);
}

export function limitClientSessionMessages<T extends ClientMessageLike>(
  messages: T[],
  maxCount: number = MAX_CLIENT_SESSION_MESSAGES
): T[] {
  return getClientSessionMessageWindow(messages, maxCount).messages;
}

/**
 * Caps persisted message events to the trailing
 * {@link MAX_CLIENT_SESSION_MESSAGES} for replay to a client, snapping to a
 * clean message boundary.
 */
export function limitClientMessageEvents(
  events: DroidMessageEvent[],
  maxCount: number = MAX_CLIENT_SESSION_MESSAGES
): DroidMessageEvent[] {
  const window = getClientMessageWindow(
    events.map((event) => event.message),
    maxCount
  );
  return events.slice(events.length - window.messages.length);
}
