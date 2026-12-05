import { MessageRole } from '@factory/droid-sdk-core/protocol/sessionV2';

import type {
  CompactMessage,
  TranscriptUIItem,
} from '@/components/mission-control/types';
import { MessageType, ToolCallStatus } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import type { ToolExecution } from '@/types/types';
import { getUserMessageImagesMarker } from '@/utils/messageUtils';
import { filterUserVisibleTranscriptItems } from '@/utils/transcriptRenderPlan';

export function convertHistoryMessagesToUIItems(
  messages: HistoryMessage[]
): TranscriptUIItem[] {
  const items: TranscriptUIItem[] = [];
  const toolExecutions = new Map<string, ToolExecution>();
  // Numbered per id, not across the list, so prepending an older page keeps
  // the ids of the items already shown.
  const idCounts = new Map<string, number>();

  function nextTranscriptItemId(prefix: 'message' | 'tool', baseId: string) {
    const id = `${prefix}:${baseId}`;
    const count = idCounts.get(id) ?? 0;
    idCounts.set(id, count + 1);
    return `${id}:${count}`;
  }

  // As in the main chat: no Script wrapper, whose calls show on their own.
  for (const message of filterUserVisibleTranscriptItems(messages)) {
    if (
      message.messageType === MessageType.ToolCall &&
      message.toolCallId &&
      message.toolName
    ) {
      const toolExecution: ToolExecution = {
        id: nextTranscriptItemId('tool', message.toolCallId),
        toolName: message.toolName,
        toolInput: message.toolInput ?? {},
        scriptExecution: message.scriptExecution,
        status:
          message.toolCallStatus === ToolCallStatus.Error
            ? ToolCallStatus.Error
            : message.toolCallStatus === ToolCallStatus.Completed
              ? ToolCallStatus.Completed
              : ToolCallStatus.Pending,
        result:
          message.progressUpdates && message.progressUpdates.length > 0
            ? message.progressUpdates
                .map(
                  (update) =>
                    update.text ??
                    update.details ??
                    update.valueSnippet ??
                    update.status
                )
                .filter(Boolean)
                .join('\n')
            : undefined,
      };

      toolExecutions.set(message.toolCallId, toolExecution);
      items.push({ kind: 'tool', data: toolExecution });
      continue;
    }

    if (message.messageType === MessageType.ToolResult) {
      const toolExecution = message.toolCallId
        ? toolExecutions.get(message.toolCallId)
        : undefined;
      if (toolExecution) {
        toolExecution.result = message.content;
        toolExecution.isError = message.toolCallStatus === ToolCallStatus.Error;
        toolExecution.status = toolExecution.isError
          ? ToolCallStatus.Error
          : ToolCallStatus.Completed;
      }
      // Results only have a meaningful user-facing representation when paired
      // with their tool call; never reinterpret an orphan as assistant prose.
      continue;
    }

    // A notice the session wrote for the user, the interrupted notice
    // included, is a System message: a prompt or reply that reads as one
    // stays a prompt or reply.
    const isNotice = message.role === MessageRole.System;
    const isUser = !isNotice && message.role === MessageRole.User;
    // A prompt's row with no text but whitespace names its images instead; with
    // no image the marker is empty and the row keeps its text.
    const imagesMarker =
      isUser && !message.content.trim()
        ? getUserMessageImagesMarker(message.images?.length ?? 0)
        : '';
    const compactMessage: CompactMessage = {
      id: nextTranscriptItemId('message', message.id),
      role: isNotice
        ? MessageRole.System
        : isUser
          ? MessageRole.User
          : MessageRole.Assistant,
      content: imagesMarker || message.content,
    };
    items.push({ kind: 'message', data: compactMessage });
  }

  return items;
}
