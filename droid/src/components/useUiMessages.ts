import { useMemo } from 'react';

import { TOOL_RESULT_PENDING_MARKER } from '@factory/common/sessionV2';
import {
  ToolExecutionLifecyclePhase,
  mergeToolExecutionLifecyclePhase,
  settleToolExecutionLifecyclePhase,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  isFailedHookResult,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  parseAskUserReceiptMessageId,
  TOOL_LLM_ID_SCRIPT,
} from '@factory/droid-sdk-core/protocol/tools';
import {
  isDirectCallUnavailableResult,
  isScriptLifecycleWrapper,
} from '@factory/utils/messages';

import {
  HookExecutionStatus,
  MessageRole,
  MessageType,
  ToolCallStatus,
} from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { getI18n } from '@/i18n';
import type { ToolExecution } from '@/types/types';
import {
  SPEC_APPROVAL_COMMENT_ID_SUFFIX,
  SPEC_APPROVAL_NOTIFICATION_ID_SUFFIX,
} from '@/utils/constants';
import { getHistoryMessageSourceId } from '@/utils/messageUtils';
import {
  buildSpecApprovalMessage,
  getSpecApprovalComment,
  parseExitSpecModeResult,
} from '@/utils/specApprovalMessage';
import { isHiddenFromUiTool } from '@/utils/transcriptLiveness';

function isHiddenToolExecution(toolExecution: ToolExecution): boolean {
  // The status banner reads a pending Script's streaming source, so keep it;
  // the transcript render plan still hides the wrapper row.
  const isPendingScript =
    toolExecution.toolName === TOOL_LLM_ID_SCRIPT &&
    toolExecution.status === ToolCallStatus.Pending;
  return (
    isHiddenFromUiTool(toolExecution.toolName) ||
    (!isPendingScript &&
      isScriptLifecycleWrapper(
        toolExecution.toolName,
        toolExecution.scriptExecution !== undefined
      )) ||
    isDirectCallUnavailableResult(
      toolExecution.result,
      toolExecution.isError,
      toolExecution.toolName
    )
  );
}

function buildExitSpecModeApprovalNotifications(
  toolExec: ToolExecution
): HistoryMessage[] {
  if (toolExec.status !== ToolCallStatus.Completed || toolExec.isError) {
    return [];
  }

  const parsed = parseExitSpecModeResult(toolExec.result);
  if (!parsed) {
    return [];
  }

  const notifications: HistoryMessage[] = [];
  const approvalMessage = buildSpecApprovalMessage(parsed, getI18n().t);
  if (approvalMessage) {
    notifications.push({
      id: `${toolExec.id}${SPEC_APPROVAL_NOTIFICATION_ID_SUFFIX}`,
      role: MessageRole.System,
      content: approvalMessage,
      messageType: MessageType.SystemNotification,
      visibility: MessageVisibility.UserOnly,
    });
  }

  const approvalComment = getSpecApprovalComment(parsed);
  if (approvalComment) {
    notifications.push({
      id: `${toolExec.id}${SPEC_APPROVAL_COMMENT_ID_SUFFIX}`,
      role: MessageRole.System,
      content: approvalComment,
      messageType: MessageType.ApprovalComment,
      visibility: MessageVisibility.UserOnly,
    });
  }

  return notifications;
}

function preserveTerminalToolStatus(
  currentStatus: ToolCallStatus,
  nextStatus: ToolCallStatus | undefined
): ToolCallStatus {
  if (
    nextStatus === ToolCallStatus.Completed ||
    nextStatus === ToolCallStatus.Error
  ) {
    return nextStatus;
  }

  if (
    currentStatus === ToolCallStatus.Completed ||
    currentStatus === ToolCallStatus.Error
  ) {
    return currentStatus;
  }

  return nextStatus ?? ToolCallStatus.Completed;
}

function hasToolInput(
  toolInput: Record<string, unknown> | undefined
): toolInput is Record<string, unknown> {
  return Boolean(toolInput && Object.keys(toolInput).length > 0);
}

function applyToolResultToExecution(
  toolExec: ToolExecution,
  msg: HistoryMessage
): void {
  toolExec.result = msg.content;
  toolExec.images = msg.images;
  toolExec.status = msg.toolCallStatus ?? ToolCallStatus.Completed;
  toolExec.isError = toolExec.status === ToolCallStatus.Error;
  if (msg.toolExecutionPhase) {
    toolExec.executionPhase = mergeToolExecutionLifecyclePhase(
      toolExec.executionPhase,
      msg.toolExecutionPhase
    );
  } else {
    toolExec.executionPhase = settleToolExecutionLifecyclePhase(
      toolExec.executionPhase
    );
  }

  const toolInput = msg.toolInput;
  if (hasToolInput(toolInput)) {
    toolExec.toolInput = toolInput;
  }

  if (msg.turnId) {
    toolExec.turnId = msg.turnId;
  }

  if (msg.toolBatchId) {
    toolExec.batchId = msg.toolBatchId;
  }

  if (msg.sourceMessageId) {
    toolExec.sourceMessageId = msg.sourceMessageId;
  }

  if (msg.progressUpdates && msg.progressUpdates.length > 0) {
    toolExec.progressUpdates = msg.progressUpdates;
    toolExec.lastUpdateAt =
      msg.progressUpdates[msg.progressUpdates.length - 1].timestamp;
  }
}

function applyPendingToolProgressToExecution(
  toolExec: ToolExecution,
  msg: HistoryMessage
): void {
  const progressUpdates =
    msg.progressUpdates && msg.progressUpdates.length > 0
      ? msg.progressUpdates
      : toolExec.progressUpdates;

  if (progressUpdates && progressUpdates.length > 0) {
    toolExec.progressUpdates = progressUpdates;
    toolExec.lastUpdateAt = progressUpdates.at(-1)?.timestamp;
    if (toolExec.status === ToolCallStatus.Pending) {
      toolExec.status = ToolCallStatus.Executing;
    }
    toolExec.executionPhase = ToolExecutionLifecyclePhase.Executing;
  }

  if (msg.turnId) {
    toolExec.turnId = msg.turnId;
  }

  if (msg.toolBatchId) {
    toolExec.batchId = msg.toolBatchId;
  }

  if (msg.sourceMessageId) {
    toolExec.sourceMessageId = msg.sourceMessageId;
  }
}

/** A receipt shows nothing; the record that follows it shows the answers. */
function isAskUserReceiptMessage(message: HistoryMessage): boolean {
  return (
    parseAskUserReceiptMessageId(getHistoryMessageSourceId(message)) !==
    undefined
  );
}

export function buildUiMessages(
  messages: HistoryMessage[]
): Array<HistoryMessage | ToolExecution> {
  const toolCalls = new Map<string, ToolExecution>();
  const firstToolCallByName = new Map<string, ToolExecution>();
  const pendingToolResultsById = new Map<string, HistoryMessage>();
  const pendingToolResultsByName = new Map<string, HistoryMessage>();

  // First pass: collect all tool calls and their results
  for (const msg of messages) {
    if (
      msg.messageType === MessageType.ToolCall &&
      msg.toolCallId &&
      msg.toolName
    ) {
      const existing = toolCalls.get(msg.toolCallId);
      // If this tool already has a result from a previous match, preserve it.
      // Duplicate ToolCall messages can appear when CREATE_MESSAGE upserts
      // trigger re-derivation; stale pending statuses must not overwrite a
      // result-backed terminal status.
      if (existing?.result !== undefined) {
        existing.status = preserveTerminalToolStatus(
          existing.status,
          msg.toolCallStatus
        );
        if (msg.progressUpdates && msg.progressUpdates.length > 0) {
          existing.progressUpdates = msg.progressUpdates;
          existing.lastUpdateAt = msg.progressUpdates.at(-1)?.timestamp;
        }
        if (msg.turnId) {
          existing.turnId = msg.turnId;
        }
        if (msg.toolBatchId) {
          existing.batchId = msg.toolBatchId;
        }
        if (msg.scriptExecution) {
          existing.scriptExecution = msg.scriptExecution;
        }
        if (msg.scriptOracle) {
          existing.scriptOracle = msg.scriptOracle;
        }
        if (msg.toolExecutionPhase !== undefined) {
          existing.executionPhase = mergeToolExecutionLifecyclePhase(
            existing.executionPhase,
            msg.toolExecutionPhase
          );
        }
      } else {
        const progressUpdates =
          msg.progressUpdates && msg.progressUpdates.length > 0
            ? msg.progressUpdates
            : (existing?.progressUpdates ?? []);
        const toolInput = hasToolInput(msg.toolInput)
          ? msg.toolInput!
          : (existing?.toolInput ?? {});
        const toolExecution: ToolExecution = {
          id: msg.toolCallId,
          ...(msg.sourceMessageId && {
            sourceMessageId: msg.sourceMessageId,
          }),
          ...(msg.awaitsEarlierRows && {
            awaitsEarlierRows: true,
          }),
          toolName: msg.toolName,
          toolInput,
          scriptExecution: msg.scriptExecution ?? existing?.scriptExecution,
          scriptOracle: msg.scriptOracle ?? existing?.scriptOracle,
          status: msg.toolCallStatus || ToolCallStatus.Pending,
          turnId: msg.turnId || existing?.turnId,
          batchId: msg.toolBatchId || existing?.batchId,
          executionPhase: mergeToolExecutionLifecyclePhase(
            existing?.executionPhase,
            msg.toolExecutionPhase
          ),
          startTime: msg.startTime,
          endTime: msg.endTime,
          progressUpdates,
          lastUpdateAt:
            existing?.lastUpdateAt || progressUpdates.at(-1)?.timestamp,
        };
        toolCalls.set(msg.toolCallId, toolExecution);
        // Duplicate pending calls replace the execution object; keep the
        // name index on the live object without changing which id is first.
        const firstToolCall = firstToolCallByName.get(msg.toolName);
        if (!firstToolCall || firstToolCall.id === msg.toolCallId) {
          firstToolCallByName.set(msg.toolName, toolExecution);
        }

        const pendingToolResult =
          pendingToolResultsById.get(msg.toolCallId) ??
          pendingToolResultsByName.get(msg.toolName);
        if (pendingToolResult) {
          if (pendingToolResult.content === TOOL_RESULT_PENDING_MARKER) {
            applyPendingToolProgressToExecution(
              toolExecution,
              pendingToolResult
            );
          } else {
            applyToolResultToExecution(toolExecution, pendingToolResult);
          }
          pendingToolResultsById.delete(msg.toolCallId);
          pendingToolResultsByName.delete(msg.toolName);
        }
      }
    } else if (msg.messageType === MessageType.ToolResult) {
      const toolExec = msg.toolCallId
        ? toolCalls.get(msg.toolCallId)
        : msg.toolName
          ? firstToolCallByName.get(msg.toolName)
          : undefined;

      if (toolExec) {
        if (msg.content === TOOL_RESULT_PENDING_MARKER) {
          applyPendingToolProgressToExecution(toolExec, msg);
        } else {
          applyToolResultToExecution(toolExec, msg);
        }
      } else if (msg.toolCallId) {
        pendingToolResultsById.set(msg.toolCallId, msg);
      } else if (msg.toolName) {
        pendingToolResultsByName.set(msg.toolName, msg);
      }
    }
  }

  // Second pass: build chronologically ordered array
  const grouped: Array<HistoryMessage | ToolExecution> = [];
  const addedToolIds = new Set<string>();

  for (const msg of messages) {
    if (
      msg.messageType === MessageType.ToolCall &&
      msg.toolCallId &&
      msg.toolName
    ) {
      if (!addedToolIds.has(msg.toolCallId)) {
        const toolExecution = toolCalls.get(msg.toolCallId);
        if (toolExecution) {
          addedToolIds.add(msg.toolCallId);
          if (!isHiddenToolExecution(toolExecution)) {
            grouped.push(toolExecution);
            if (toolExecution.toolName === 'ExitSpecMode') {
              grouped.push(
                ...buildExitSpecModeApprovalNotifications(toolExecution)
              );
            }
          }
        }
      }
    } else if (
      msg.messageType === MessageType.ToolResult ||
      isAskUserReceiptMessage(msg)
    ) {
      continue;
    } else {
      grouped.push(msg);
    }
  }

  return grouped;
}

export function useUiMessages(
  messages: HistoryMessage[]
): Array<HistoryMessage | ToolExecution> {
  return useMemo(() => buildUiMessages(messages), [messages]);
}

/**
 * Discovery/bookkeeping tools the main chat hides (an Expanded chat's Ctrl+O
 * detailed transcript still shows them). Failures are hidden too — a tool the model could
 * not load is noise to the user, and the web transcript hides them the same
 * way. A failed hook on a hidden parent still surfaces via isFailedHookMessage.
 */
function isChatHiddenDiscoveryTool(tool: ToolExecution): boolean {
  if (tool.toolName === 'ToolSearch') {
    return true;
  }
  // The Connectors tool's `list_tools` action is the equivalent discovery
  // step. Hide it from the main chat too, but keep actual `call_tool`
  // invocations (including authentication-required prompts) visible.
  if (tool.toolName === 'ConnectorSearch') {
    return tool.toolInput?.action === 'list_tools';
  }
  return false;
}

/**
 * A hook row attached to a chat-hidden parent stays visible only when the
 * hook itself failed: a hook error is user-actionable (a failed PreToolUse
 * hook also errors its tool), whereas successful hook chatter on a hidden
 * discovery tool is noise. The row's results decide once it has any; its
 * status decides only before then.
 */
function isFailedHookMessage({
  hookStatus,
  hookResults = [],
}: HistoryMessage): boolean {
  return hookResults.length > 0
    ? hookResults.some(isFailedHookResult)
    : hookStatus === HookExecutionStatus.Error;
}

export function filterMainChatMessages(
  messages: Array<HistoryMessage | ToolExecution>
): Array<HistoryMessage | ToolExecution> {
  // First pass: collect the ids of chat-hidden discovery tools so dependent
  // hook rows follow their parent's visibility atomically, in the same pass
  // that hides the parent. This is the sole owner of main-chat visibility for
  // a tool and its hooks — collectAssociatedHooks keeps its missing-parent
  // fallback for genuinely orphaned hooks (parent not yet streamed).
  let hiddenDiscoveryToolCallIds: Set<string> | undefined;
  for (const message of messages) {
    if ('status' in message && isChatHiddenDiscoveryTool(message)) {
      (hiddenDiscoveryToolCallIds ??= new Set()).add(message.id);
    }
  }

  if (!hiddenDiscoveryToolCallIds) {
    // Preserve identity when filtering is a no-op to avoid allocating an array.
    return messages;
  }
  const hiddenToolIds = hiddenDiscoveryToolCallIds;

  return messages.filter((message) => {
    if (!('status' in message)) {
      // A hook row on a chat-hidden discovery tool is dropped with it so the
      // missing-parent fallback never renders an orphaned standalone
      // `Hooks PreToolUse → ToolSearch` row. Visibility is re-derived from
      // current state on every render: an executing hook on a pending
      // ToolSearch stays hidden (no mid-turn flash), and if the tool later
      // errors it leaves the hidden set, so the hook row reappears adjacent
      // to the now-visible tool.
      if (
        message.messageType === MessageType.HookExecution &&
        message.hookToolCallId !== undefined &&
        hiddenToolIds.has(message.hookToolCallId)
      ) {
        return isFailedHookMessage(message);
      }
      return true;
    }
    return !hiddenToolIds.has(message.id);
  });
}
