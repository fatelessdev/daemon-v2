import { Box, Text } from 'ink';

import { AssociatedHooksSummary } from '@/components/AssociatedHooksSummary';
import { ABORT_NOTICE_DISPLAY_TEXT } from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import { NeverRunRowKind, ToolHeaderState } from '@/components/enums';
import { getHookStopText } from '@/components/toolHeaderState';
import type { ToolCallPresentation } from '@/components/tools/registry/types';
import { ToolHeader } from '@/components/tools/ToolHeader';
import { ProfiledRegion } from '@/profiling/ProfiledRegion';
import type { AssociatedHooksByPlacement } from '@/types/types';
import { TOOL_RESULT_INDENT } from '@/utils/constants';

import type { ReactNode } from 'react';

interface ToolDisplayShellProps {
  presentation: ToolCallPresentation;
  contentWidth: number;
  isApprovalPreview?: boolean;
  hideHeader?: boolean;
  /** Under `hideHeader`, still draws the header's input, muted. */
  showHeaderInput?: boolean;
  preview?: ReactNode;
  children?: ReactNode;
}

const SHELL_MARGIN_LEFT = 3;

/** The width of the header row the shell draws for a tool `contentWidth` wide. */
export function getToolDisplayHeaderWidth(contentWidth: number): number {
  return Math.max(0, contentWidth - SHELL_MARGIN_LEFT);
}

/** The columns a result may fill inside the shell of a tool `contentWidth` wide. */
export function getToolDisplayResultWidth(contentWidth: number): number {
  return Math.max(0, contentWidth - TOOL_RESULT_INDENT);
}

/** Shared invocation layout and lifecycle presentation, including per-file rows. */
export function ToolDisplayShell({
  presentation,
  isApprovalPreview = false,
  hideHeader = false,
  showHeaderInput = false,
  contentWidth,
  preview,
  children,
}: ToolDisplayShellProps) {
  const {
    toolName,
    label: headerLabel,
    parts: headerParts,
    overflowText,
    badge,
    headerState,
    animate,
    neverRunRow,
  } = presentation;
  const notice =
    neverRunRow?.kind === NeverRunRowKind.Interrupted
      ? ABORT_NOTICE_DISPLAY_TEXT
      : neverRunRow?.kind === NeverRunRowKind.HookStop
        ? `⎿ ${getHookStopText(neverRunRow.reason, 'notice')}`
        : undefined;
  const headerWidth = getToolDisplayHeaderWidth(contentWidth);

  return (
    <ProfiledRegion id={`ToolDisplay:${toolName}`}>
      <Box flexDirection="row" marginLeft={SHELL_MARGIN_LEFT}>
        <Box flexGrow={1} flexDirection="column">
          {hideHeader &&
          showHeaderInput &&
          (headerLabel || headerParts?.length) ? (
            <ToolHeader
              toolName={toolName}
              headerLabel={headerLabel}
              headerParts={headerParts}
              isPending={false}
              paramColor={COLORS.text.muted}
              contentWidth={headerWidth}
              hideName
            />
          ) : null}
          {!hideHeader && (
            <ToolHeader
              toolName={toolName}
              headerLabel={headerLabel}
              headerParts={headerParts}
              overflowText={overflowText}
              badge={badge}
              isPending={animate}
              nameColor={
                !isApprovalPreview &&
                headerState === ToolHeaderState.NotExecuted
                  ? COLORS.text.muted
                  : undefined
              }
              contentWidth={headerWidth}
            />
          )}
          {!hideHeader && preview}
          {(notice !== undefined ||
            (children != null && children !== false)) && (
            <Box
              flexDirection="column"
              marginLeft={TOOL_RESULT_INDENT - SHELL_MARGIN_LEFT}
              marginTop={0}
            >
              {notice !== undefined ? (
                <Text color={COLORS.text.muted}>{notice}</Text>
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
  contentWidth: number;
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
