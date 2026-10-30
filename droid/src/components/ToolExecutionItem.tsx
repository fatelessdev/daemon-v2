import { Box } from 'ink';

import { AssociatedHooksSummary } from '@/components/AssociatedHooksSummary';
import { UnifiedToolDisplay } from '@/components/UnifiedToolDisplay';
import type { AssociatedHooksByPlacement, ToolExecution } from '@/types/types';

import type { ReactNode } from 'react';

interface ToolExecutionItemProps {
  toolExecution: ToolExecution;
  contentWidth?: number;
  suppressProposalBody?: boolean;
  associatedHooks?: AssociatedHooksByPlacement;
  isAwaitingPermission?: boolean;
  hideHeader?: boolean;
  renderRegion?: 'static' | 'dynamic';
}

function hasAssociatedHooks(
  hooks: AssociatedHooksByPlacement | undefined
): boolean {
  return Boolean(hooks && (hooks.before.length > 0 || hooks.after.length > 0));
}

export function ToolExecutionItem({
  toolExecution,
  contentWidth,
  suppressProposalBody = false,
  associatedHooks,
  isAwaitingPermission = false,
  hideHeader = false,
  renderRegion,
}: ToolExecutionItemProps) {
  const shouldHoistHookSummary =
    hasAssociatedHooks(associatedHooks) &&
    (toolExecution.toolName === 'Task' ||
      toolExecution.toolName === 'TodoWrite');
  const beforeHooks = shouldHoistHookSummary
    ? (associatedHooks?.before ?? [])
    : [];
  const afterHooks = shouldHoistHookSummary
    ? (associatedHooks?.after ?? [])
    : [];
  const hoistedBeforeHookSummary =
    beforeHooks.length > 0 ? (
      <AssociatedHooksSummary hooks={beforeHooks} contentWidth={contentWidth} />
    ) : null;
  const hoistedAfterHookSummary =
    afterHooks.length > 0 ? (
      <AssociatedHooksSummary hooks={afterHooks} contentWidth={contentWidth} />
    ) : null;
  const wrapWithHoistedHookSummary = (body: ReactNode) =>
    hoistedBeforeHookSummary || hoistedAfterHookSummary ? (
      <Box flexDirection="column">
        {hoistedBeforeHookSummary}
        {body}
        {hoistedAfterHookSummary}
      </Box>
    ) : (
      body
    );

  if (toolExecution.toolName === 'TodoWrite') {
    if (toolExecution.isError) {
      return null;
    }
    return wrapWithHoistedHookSummary(null);
  }

  const display = (
    <UnifiedToolDisplay
      toolUseId={toolExecution.id}
      toolName={toolExecution.toolName}
      toolInput={toolExecution.toolInput}
      status={toolExecution.status}
      result={toolExecution.result}
      isError={toolExecution.isError}
      executionPhase={toolExecution.executionPhase}
      _startTime={toolExecution.startTime}
      _endTime={toolExecution.endTime}
      progressUpdates={toolExecution.progressUpdates}
      contentWidth={contentWidth}
      suppressProposalBody={suppressProposalBody}
      associatedHooks={
        toolExecution.toolName === 'Task' ? undefined : associatedHooks
      }
      isAwaitingPermission={isAwaitingPermission}
      hideHeader={hideHeader}
      renderRegion={renderRegion}
    />
  );

  // Clamp Task (Worker) tool to exactly 2 lines (header + status) to prevent jitter
  if (toolExecution.toolName === 'Task') {
    const taskBody = (
      <Box height={2} overflow="hidden">
        {display}
      </Box>
    );
    return wrapWithHoistedHookSummary(taskBody);
  }

  return display;
}
