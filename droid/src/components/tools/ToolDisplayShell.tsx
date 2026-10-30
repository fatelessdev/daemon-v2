import { Box, Text } from 'ink';

import { AssociatedHooksSummary } from '@/components/AssociatedHooksSummary';
import { ABORT_NOTICE_DISPLAY_TEXT } from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import { ToolHeaderState } from '@/components/enums';
import { resolveToolHeaderState } from '@/components/toolHeaderState';
import { ToolHeader } from '@/components/tools/ToolHeader';
import { ToolCallStatus } from '@/hooks/enums';
import { ProfiledRegion } from '@/profiling/ProfiledRegion';
import type { AssociatedHooksByPlacement } from '@/types/types';
import { isUserCancellationMessage } from '@/utils/error-messages';

import type { ComponentProps, ReactNode } from 'react';

type ToolDisplayShellProps = Pick<
  ComponentProps<typeof ToolHeader>,
  | 'toolName'
  | 'headerLabel'
  | 'headerParts'
  | 'overflowText'
  | 'badge'
  | 'contentWidth'
> &
  Parameters<typeof resolveToolHeaderState>[0] & {
    toolInput?: Record<string, unknown>;
    hideHeader?: boolean;
    preview?: ReactNode;
    children?: ReactNode;
  };

export function shouldAnimateToolHeader(
  toolName: string,
  status: ToolCallStatus,
  toolInput: Record<string, unknown> = {},
  isAwaitingPermission = false
): boolean {
  const isActiveTool =
    status === ToolCallStatus.Pending || status === ToolCallStatus.Executing;
  if (!isActiveTool || isAwaitingPermission) {
    return false;
  }

  if (toolName === 'ExitSpecMode') {
    return typeof toolInput.plan !== 'string';
  }

  if (toolName === 'AskUser') {
    return typeof toolInput.questionnaire !== 'string';
  }

  return true;
}

/** Shared invocation layout and lifecycle presentation, including per-file rows. */
export function ToolDisplayShell({
  toolName,
  toolInput,
  status,
  result,
  isError = false,
  executionPhase,
  isAwaitingPermission = false,
  renderRegion,
  hideHeader = false,
  headerLabel,
  headerParts,
  overflowText,
  badge,
  contentWidth,
  preview,
  children,
}: ToolDisplayShellProps) {
  const headerState = resolveToolHeaderState({
    status,
    executionPhase,
    result,
    isError,
    isAwaitingPermission,
    renderRegion,
  });
  const shouldRenderAbortNotice =
    isError &&
    typeof result === 'string' &&
    isUserCancellationMessage(result) &&
    toolName !== 'StartMissionRun' &&
    toolName !== 'Task';
  const marginLeft = 3;
  const headerWidth = contentWidth
    ? Math.max(20, contentWidth - marginLeft)
    : undefined;

  return (
    <ProfiledRegion id={`ToolDisplay:${toolName}`}>
      <Box flexDirection="row" marginLeft={marginLeft}>
        <Box flexGrow={1} flexDirection="column">
          {!hideHeader && (
            <ToolHeader
              toolName={toolName}
              headerLabel={headerLabel}
              headerParts={headerParts}
              overflowText={overflowText}
              badge={badge}
              isPending={
                headerState === ToolHeaderState.Active &&
                shouldAnimateToolHeader(
                  toolName,
                  status,
                  toolInput,
                  isAwaitingPermission
                )
              }
              nameColor={
                headerState === ToolHeaderState.NotExecuted
                  ? COLORS.text.muted
                  : undefined
              }
              contentWidth={headerWidth}
            />
          )}
          {!hideHeader && preview}
          {(shouldRenderAbortNotice ||
            (children != null && children !== false)) && (
            <Box flexDirection="column" marginLeft={1} marginTop={0}>
              {shouldRenderAbortNotice ? (
                <Text color={COLORS.text.muted}>
                  {ABORT_NOTICE_DISPLAY_TEXT}
                </Text>
              ) : (
                children
              )}
            </Box>
          )}
        </Box>
      </Box>
    </ProfiledRegion>
  );
}

/** Hooks surround the invocation once, even when it renders several file rows. */
export function ToolDisplayGroup({
  associatedHooks,
  isDetailedView = false,
  contentWidth,
  children,
}: {
  associatedHooks?: AssociatedHooksByPlacement;
  isDetailedView?: boolean;
  contentWidth?: number;
  children: ReactNode;
}) {
  return (
    <Box flexDirection="column">
      {!isDetailedView &&
        associatedHooks &&
        associatedHooks.before.length > 0 && (
          <AssociatedHooksSummary
            hooks={associatedHooks.before}
            contentWidth={contentWidth}
          />
        )}
      {children}
      {!isDetailedView &&
        associatedHooks &&
        associatedHooks.after.length > 0 && (
          <AssociatedHooksSummary
            hooks={associatedHooks.after}
            contentWidth={contentWidth}
          />
        )}
    </Box>
  );
}
