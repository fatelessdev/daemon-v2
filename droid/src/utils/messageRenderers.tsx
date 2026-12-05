import { Box, Text } from 'ink';
import React from 'react';

import { ToolExecutionLifecyclePhase } from '@factory/droid-sdk-core/protocol/droid';

import { isAbortNoticeMessage } from '@/components/chat/abortNotice';
import { COLORS } from '@/components/chat/themedColors';
import { CollapsedToolGroupComponent } from '@/components/CollapsedToolGroup';
import {
  drawsHookMessage,
  drawsRowlessCall,
  shouldHideHookMessageFromChatView,
} from '@/components/hookDisplayUtils';
import { MessageItem } from '@/components/MessageItem';
import { ScriptLaneRows } from '@/components/ScriptLaneRows';
import { ToolExecutionItem } from '@/components/ToolExecutionItem';
import { MessageRole, MessageType, ToolCallStatus } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getSettingsService } from '@/services/SettingsService';
import type {
  AssociatedHooksByPlacement,
  GroupedItem,
  ToolExecution,
} from '@/types/types';
import {
  SPEC_APPROVAL_NOTIFICATION_ID_SUFFIX,
  TOOL_RESULT_INDENT,
} from '@/utils/constants';
import { isCollapsedGroup } from '@/utils/toolGrouping';
import { drawsNoTranscriptRow } from '@/utils/transcriptLiveness';
import type { ScriptLane } from '@/utils/types';

interface MessageRenderOptions {
  showThinking?: boolean;
  permissionToolIds?: ReadonlySet<string>;
  pendingPermissionToolIds?: ReadonlySet<string>;
  compact?: boolean;
  suppressProposalBody?: boolean;
  renderRegion?: 'static' | 'dynamic';
  drawProposalBody?: boolean;
  associatedHooks?: AssociatedHooksByPlacement;
  lane?: ScriptLane;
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
    if (
      drawsNoTranscriptRow(toolExec.toolName) &&
      !drawsRowlessCall(
        toolExec,
        options?.associatedHooks,
        getSettingsService().getShowHookOutput()
      )
    ) {
      return null;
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
      <ScriptLaneRows
        key={finalKey}
        lane={options?.lane}
        contentWidth={contentWidth}
      >
        <ToolExecutionItem
          toolExecution={toolExec}
          contentWidth={contentWidth}
          suppressProposalBody={options?.suppressProposalBody}
          associatedHooks={options?.associatedHooks}
          isAwaitingPermission={isPendingPermission}
          hideHeader={hideHeader}
          renderRegion={options?.renderRegion}
          drawProposalBody={options?.drawProposalBody}
        />
      </ScriptLaneRows>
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
    if (!drawsHookMessage(msg, getSettingsService().getShowHookOutput())) {
      return null;
    }
    // Internal hooks and successful suppressed hook rows do not render in chat.
    if (shouldHideHookMessageFromChatView(msg)) {
      return null;
    }
  }

  const isAbortNotice = isAbortNoticeMessage(msg);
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
 * The row sealed at the call of a Script Task the conversation has passed:
 * the Task's header, drawn settled, under the hook rows its card draws
 * above the call and over the mark a Task launched in the background
 * draws. Scrollback cannot repaint, so the row reads the call's input and
 * nothing of the Task's session: no result is handed to the Task's
 * renderer, which would look its invocation up and draw its outcome.
 */
export function renderTaskLaunchRow(
  task: ToolExecution,
  contentWidth: number,
  key: string,
  lane: ScriptLane | undefined,
  associatedHooks: AssociatedHooksByPlacement | undefined
): React.JSX.Element {
  return (
    <ScriptLaneRows key={key} lane={lane} contentWidth={contentWidth}>
      <Box flexDirection="column">
        <ToolExecutionItem
          toolExecution={{
            id: task.id,
            toolName: task.toolName,
            toolInput: task.toolInput,
            status: ToolCallStatus.Completed,
            executionPhase: ToolExecutionLifecyclePhase.SettledAfterExecution,
          }}
          contentWidth={contentWidth}
          associatedHooks={associatedHooks}
        />
        <Box marginLeft={TOOL_RESULT_INDENT}>
          <Text color={COLORS.text.muted}>
            {getI18n().t('common:toolDisplay.task.runningInBackground')}
          </Text>
        </Box>
      </Box>
    </ScriptLaneRows>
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
      <ScriptLaneRows
        key={`collapsed-${item.tools[0]?.id}`}
        lane={renderOptions.lane}
        contentWidth={contentWidth}
      >
        <CollapsedToolGroupComponent
          group={item}
          contentWidth={contentWidth}
          compact={renderOptions.compact}
        />
      </ScriptLaneRows>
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
