import { Box } from 'ink';
import React from 'react';

import { isAbortNoticeText } from '@/components/chat/abortNotice';
import { CollapsedToolGroupComponent } from '@/components/CollapsedToolGroup';
import {
  shouldHideHookGroupFromChatView,
  shouldHideHookMessageFromChatView,
} from '@/components/hookDisplayUtils';
import { MessageItem } from '@/components/MessageItem';
import { ToolExecutionItem } from '@/components/ToolExecutionItem';
import { MessageRole, MessageType } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { getSettingsService } from '@/services/SettingsService';
import type {
  AssociatedHooksByPlacement,
  GroupedItem,
  ToolExecution,
} from '@/types/types';
import { SPEC_APPROVAL_NOTIFICATION_ID_SUFFIX } from '@/utils/constants';
import { isCollapsedGroup } from '@/utils/toolGrouping';
import { drawsNoTranscriptRow } from '@/utils/transcriptLiveness';

interface MessageRenderOptions {
  showThinking?: boolean;
  permissionToolIds?: ReadonlySet<string>;
  pendingPermissionToolIds?: ReadonlySet<string>;
  compact?: boolean;
  suppressProposalBody?: boolean;
  renderRegion?: 'static' | 'dynamic';
  associatedHooks?: AssociatedHooksByPlacement;
}

export function isEmptyAssistantMessage(msg: HistoryMessage): boolean {
  return msg.role === MessageRole.Assistant && !msg.content.trim();
}

export function isHiddenThinkingMessage(
  msg: HistoryMessage,
  showThinking: boolean | undefined
): boolean {
  return (
    msg.messageType === MessageType.Thinking &&
    msg.thinkingBlock !== undefined &&
    !showThinking
  );
}

/**
 * Renders a single message or tool execution item.
 */
export function renderMessageItem(
  item: HistoryMessage | ToolExecution,
  contentWidth: number,
  key?: string,
  showThinking?: boolean,
  options?: MessageRenderOptions
): React.JSX.Element | null {
  if ('toolName' in item && 'status' in item) {
    const toolExec = item as ToolExecution;
    if (drawsNoTranscriptRow(toolExec.toolName)) {
      const hooks = options?.associatedHooks;
      const hasVisibleHookSummary =
        getSettingsService().getShowHookOutput() &&
        [hooks?.before ?? [], hooks?.after ?? []].some(
          (group) => group.length > 0 && !shouldHideHookGroupFromChatView(group)
        );
      if (toolExec.isError || !hasVisibleHookSummary) {
        return null;
      }
    }
    const finalKey = key || toolExec.id;
    const isPendingPermission =
      options?.pendingPermissionToolIds?.has(toolExec.id) === true;
    const wasPermissionTool =
      options?.permissionToolIds?.has(toolExec.id) === true;
    const hideHeader =
      toolExec.toolName === 'Execute'
        ? false
        : wasPermissionTool && !isPendingPermission;
    return (
      <Box key={finalKey} width="100%" marginTop={1}>
        <ToolExecutionItem
          toolExecution={toolExec}
          contentWidth={contentWidth}
          suppressProposalBody={options?.suppressProposalBody}
          associatedHooks={options?.associatedHooks}
          isAwaitingPermission={isPendingPermission}
          hideHeader={hideHeader}
          renderRegion={options?.renderRegion}
        />
      </Box>
    );
  }

  const msg = item as HistoryMessage;
  if (
    isEmptyAssistantMessage(msg) ||
    isHiddenThinkingMessage(msg, showThinking)
  ) {
    return null;
  }
  if (msg.messageType === MessageType.HookExecution) {
    if (!msg.hookEventName || !msg.hookCommands || !msg.hookStatus) {
      return null;
    }
    if (!getSettingsService().getShowHookOutput()) {
      return null;
    }
    // Internal hooks and successful suppressed hook rows do not render in chat.
    if (shouldHideHookMessageFromChatView(msg)) {
      return null;
    }
  }

  const isAbortNotice =
    typeof msg.content === 'string' && isAbortNoticeText(msg.content);
  const isSpecApprovalNotification =
    msg.messageType === MessageType.SystemNotification &&
    msg.id.endsWith(SPEC_APPROVAL_NOTIFICATION_ID_SUFFIX);

  const finalKey = key || msg.id;
  return (
    <Box
      key={finalKey}
      marginLeft={isSpecApprovalNotification ? 3 : 0}
      marginTop={isAbortNotice || isSpecApprovalNotification ? 0 : 1}
    >
      <MessageItem
        message={msg}
        contentWidth={contentWidth}
        showThinking={showThinking}
      />
    </Box>
  );
}

/**
 * Renders a grouped item — a message, tool execution, or collapsed tool group.
 */
export function renderGroupedItem(
  item: GroupedItem,
  contentWidth: number,
  showThinkingOrOptions?: boolean | MessageRenderOptions,
  compact?: boolean
): React.JSX.Element | null {
  const renderOptions: MessageRenderOptions =
    typeof showThinkingOrOptions === 'object' && showThinkingOrOptions !== null
      ? showThinkingOrOptions
      : { showThinking: showThinkingOrOptions, compact };

  if (isCollapsedGroup(item)) {
    return (
      <Box key={`collapsed-${item.tools[0]?.id}`} width="100%" marginTop={1}>
        <CollapsedToolGroupComponent
          group={item}
          contentWidth={contentWidth}
          compact={renderOptions.compact}
        />
      </Box>
    );
  }
  return renderMessageItem(
    item,
    contentWidth,
    undefined,
    renderOptions.showThinking,
    renderOptions
  );
}
