import { Box } from 'ink';
import React from 'react';

import { AskUserContextMessage } from '@/components/askUser/AskUserContext';
import { HookDisplay } from '@/components/HookDisplay';
import { MessageItem } from '@/components/MessageItem';
import { ParallelHooksDisplay } from '@/components/ParallelHooksDisplay';
import { UnifiedToolDisplay } from '@/components/UnifiedToolDisplay';
import { HookExecutionStatus } from '@/hooks/enums';
import { getSettingsService } from '@/services/SettingsService';
import type {
  AssociatedHookExecution,
  AssociatedHooksByPlacement,
  ToolExecution,
} from '@/types/types';
import { SEARCH_TOOL_NAMES } from '@/utils/explorationResults';
import { isToolExecution } from '@/utils/transcriptLiveness';
import { renderTranscriptUnit } from '@/utils/transcriptRenderPlan';
import type { TranscriptRenderUnit } from '@/utils/types';

function AssociatedHooksDetails({
  hooks,
  contentWidth,
}: {
  hooks?: readonly AssociatedHookExecution[];
  contentWidth: number;
}) {
  if (!hooks || hooks.length === 0) {
    return null;
  }
  if (!getSettingsService().getShowHookOutput()) {
    return null;
  }

  return (
    <Box flexDirection="column">
      {hooks.map((hook) => {
        if (hook.isParallelExecution && hook.hookCommands.length > 1) {
          return (
            <ParallelHooksDisplay
              key={hook.id}
              hookEventName={hook.hookEventName}
              hookMatcher={hook.hookMatcher}
              hooks={hook.hookCommands.map((cmd, index) => ({
                id: `${hook.id}-${index}`,
                command: cmd.command,
                timeout: cmd.timeout,
                status: hook.hookStatus || HookExecutionStatus.Executing,
                result: hook.hookResults?.[index],
                startTime: hook.startTime,
                endTime: hook.endTime,
              }))}
              contentWidth={contentWidth}
            />
          );
        }

        return (
          <HookDisplay
            key={hook.id}
            hookEventName={hook.hookEventName}
            hookMatcher={hook.hookMatcher}
            hookCommands={hook.hookCommands}
            hookStatus={hook.hookStatus}
            hookResults={hook.hookResults}
            contentWidth={contentWidth}
          />
        );
      })}
    </Box>
  );
}

export function renderDetailedTool(
  toolExec: ToolExecution,
  contentWidth: number,
  {
    suppressProposalBody,
    hideHeader,
    showInputOnlyResult,
    showHeaderInput,
    outputLineLimit,
    listAllResults,
  }: {
    suppressProposalBody?: boolean;
    /** Only the tool's body, under a row that already names it. */
    hideHeader?: boolean;
    /** A tool whose detailed view draws only its input draws its result too. */
    showInputOnlyResult?: boolean;
    /** Under `hideHeader`, still draws the call's input, for a row that doesn't. */
    showHeaderInput?: boolean;
    /** See ToolComponentProps.outputLineLimit. */
    outputLineLimit?: number;
    /** Lists every result a search's value holds, not the first ones and how many more. */
    listAllResults?: boolean;
  } = {}
) {
  return (
    <UnifiedToolDisplay
      toolName={toolExec.toolName}
      toolInput={toolExec.toolInput}
      status={toolExec.status}
      result={toolExec.detailedContent || toolExec.result}
      images={toolExec.images}
      isError={toolExec.isError}
      executionPhase={toolExec.executionPhase}
      _startTime={toolExec.startTime}
      _endTime={toolExec.endTime}
      contentWidth={contentWidth}
      progressUpdates={toolExec.progressUpdates}
      suppressProposalBody={suppressProposalBody}
      hideHeader={hideHeader}
      showInputOnlyResult={showInputOnlyResult}
      isScriptOwned={toolExec.scriptExecution !== undefined}
      listAllResults={listAllResults}
      showHeaderInput={showHeaderInput}
      outputLineLimit={outputLineLimit}
      isDetailedView
    />
  );
}

function getHooksForDetailedTool(
  hooks: AssociatedHooksByPlacement | undefined,
  toolId: string
): AssociatedHooksByPlacement | undefined {
  if (!hooks) {
    return undefined;
  }

  const placedHooks = {
    before: hooks.before.filter((hook) => hook.hookToolCallId === toolId),
    after: hooks.after.filter((hook) => hook.hookToolCallId === toolId),
  };
  return placedHooks.before.length > 0 || placedHooks.after.length > 0
    ? placedHooks
    : undefined;
}

export function renderDetailedUnit(
  unit: TranscriptRenderUnit,
  contentWidth: number
): React.ReactElement | null {
  switch (unit.kind) {
    case 'item': {
      const item = unit.item;
      if (isToolExecution(item)) {
        return (
          <Box
            key={unit.unitId}
            width="100%"
            flexDirection="column"
            marginBottom={1}
          >
            <AssociatedHooksDetails
              hooks={unit.associatedHooks?.before}
              contentWidth={contentWidth}
            />
            {renderDetailedTool(item, contentWidth, {
              suppressProposalBody: unit.suppressProposalBody,
              showInputOnlyResult: SEARCH_TOOL_NAMES.has(item.toolName),
            })}
            <AssociatedHooksDetails
              hooks={unit.associatedHooks?.after}
              contentWidth={contentWidth}
            />
          </Box>
        );
      }

      return (
        <Box key={unit.unitId} marginBottom={1}>
          <MessageItem
            message={item}
            contentWidth={contentWidth}
            isDetailedView
            showThinking
          />
        </Box>
      );
    }

    case 'collapsed-group':
      return (
        <Box key={unit.unitId} width="100%" flexDirection="column">
          {unit.group.tools.map((tool) => {
            const hooks = getHooksForDetailedTool(
              unit.group.associatedHooks,
              tool.id
            );
            return (
              <Box
                key={tool.id}
                width="100%"
                flexDirection="column"
                marginBottom={1}
              >
                <AssociatedHooksDetails
                  hooks={hooks?.before}
                  contentWidth={contentWidth}
                />
                {renderDetailedTool(tool, contentWidth, {
                  // A search's Concise row does not open, so Detailed is
                  // where its list is.
                  showInputOnlyResult: SEARCH_TOOL_NAMES.has(tool.toolName),
                })}
                <AssociatedHooksDetails
                  hooks={hooks?.after}
                  contentWidth={contentWidth}
                />
              </Box>
            );
          })}
        </Box>
      );

    case 'associated-hooks':
      return (
        <Box key={unit.unitId} width="100%" flexDirection="column">
          <AssociatedHooksDetails
            hooks={unit.associatedHooks}
            contentWidth={contentWidth}
          />
        </Box>
      );

    case 'proposal-body':
      return (
        <Box key={unit.unitId} marginBottom={1}>
          {renderTranscriptUnit(unit, {
            contentWidth,
            showThinking: true,
          })}
        </Box>
      );

    case 'ask-user-context':
      return (
        <Box key={unit.unitId} marginBottom={1}>
          <AskUserContextMessage
            question={unit.question}
            opensMessage={unit.opensMessage}
            contentWidth={contentWidth}
            claims={unit.mentionClaims}
          />
        </Box>
      );

    case 'header':
      return null;

    default:
      return null;
  }
}
