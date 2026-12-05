import { ToolDisplayGroup } from '@/components/tools/ToolDisplayShell';
import { UnifiedToolDisplay } from '@/components/UnifiedToolDisplay';
import type { AssociatedHooksByPlacement, ToolExecution } from '@/types/types';
import { drawsNoTranscriptRow } from '@/utils/transcriptLiveness';

interface ToolExecutionItemProps {
  toolExecution: ToolExecution;
  contentWidth: number;
  suppressProposalBody?: boolean;
  associatedHooks?: AssociatedHooksByPlacement;
  isAwaitingPermission?: boolean;
  hideHeader?: boolean;
  renderRegion?: 'static' | 'dynamic';
  drawProposalBody?: boolean;
}

export function ToolExecutionItem({
  toolExecution,
  contentWidth,
  suppressProposalBody = false,
  associatedHooks,
  isAwaitingPermission = false,
  hideHeader = false,
  renderRegion,
  drawProposalBody,
}: ToolExecutionItemProps) {
  if (drawsNoTranscriptRow(toolExecution.toolName)) {
    return (
      <ToolDisplayGroup
        associatedHooks={associatedHooks}
        contentWidth={contentWidth}
      >
        {null}
      </ToolDisplayGroup>
    );
  }

  return (
    <UnifiedToolDisplay
      toolUseId={toolExecution.id}
      toolName={toolExecution.toolName}
      toolInput={toolExecution.toolInput}
      status={toolExecution.status}
      result={toolExecution.result}
      images={toolExecution.images}
      isError={toolExecution.isError}
      executionPhase={toolExecution.executionPhase}
      _startTime={toolExecution.startTime}
      _endTime={toolExecution.endTime}
      progressUpdates={toolExecution.progressUpdates}
      contentWidth={contentWidth}
      suppressProposalBody={suppressProposalBody}
      associatedHooks={associatedHooks}
      isAwaitingPermission={isAwaitingPermission}
      hideHeader={hideHeader}
      renderRegion={renderRegion}
      drawProposalBody={drawProposalBody}
    />
  );
}
