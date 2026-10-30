import { Box, Static } from 'ink';
import React from 'react';

import { Header } from '@/components/Header';
import { HookDisplay } from '@/components/HookDisplay';
import { MessageItem } from '@/components/MessageItem';
import { ParallelHooksDisplay } from '@/components/ParallelHooksDisplay';
import { UnifiedToolDisplay } from '@/components/UnifiedToolDisplay';
import { HookExecutionStatus } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { getSettingsService } from '@/services/SettingsService';
import { getThemeEngine } from '@/theme/ThemeEngine';
import type {
  AssociatedHookExecution,
  AssociatedHooksByPlacement,
  ToolExecution,
} from '@/types/types';
import { getOrComputeStaticRenderCache } from '@/utils/staticRenderCache';
import {
  estimateStaticRenderItemsSize,
  getStaticRenderItemsFingerprint,
} from '@/utils/staticRenderCache/staticItemFingerprint';
import { StaticRenderCacheProvider } from '@/utils/staticRenderCacheContext';
import {
  buildTranscriptRenderUnits,
  filterUserVisibleTranscriptItems,
  renderTranscriptUnit,
} from '@/utils/transcriptRenderPlan';
import type { TranscriptRenderUnit } from '@/utils/types';

interface StaticDetailedTranscriptPanelProps {
  messages: Array<HistoryMessage | ToolExecution>;
  contentWidth: number;
  isConversationEmpty?: boolean;
  staticKey: number;
}

function isToolExecution(
  item: HistoryMessage | ToolExecution
): item is ToolExecution {
  return 'toolName' in item && 'status' in item;
}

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

function renderDetailedTool(
  toolExec: ToolExecution,
  contentWidth: number,
  suppressProposalBody?: boolean
) {
  return (
    <UnifiedToolDisplay
      toolName={toolExec.toolName}
      toolInput={toolExec.toolInput}
      status={toolExec.status}
      result={toolExec.detailedContent || toolExec.result}
      isError={toolExec.isError}
      executionPhase={toolExec.executionPhase}
      _startTime={toolExec.startTime}
      _endTime={toolExec.endTime}
      contentWidth={contentWidth}
      progressUpdates={toolExec.progressUpdates}
      suppressProposalBody={suppressProposalBody}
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

function renderDetailedUnit(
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
            {renderDetailedTool(item, contentWidth, unit.suppressProposalBody)}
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
                {renderDetailedTool(tool, contentWidth)}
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

    case 'header':
      return null;

    default:
      return null;
  }
}

export const StaticDetailedTranscriptPanel = React.memo(
  ({
    messages,
    contentWidth,
    isConversationEmpty = false,
    staticKey,
  }: StaticDetailedTranscriptPanelProps) => {
    const cacheScopeKey = [
      'static-detailed-transcript',
      `width=${contentWidth}`,
      `theme=${getThemeEngine().getActiveThemeName()}`,
      `showThinking=1`,
    ].join('|');
    const userVisibleMessages = filterUserVisibleTranscriptItems(messages);
    const staticItems = getOrComputeStaticRenderCache(
      [
        cacheScopeKey,
        `empty=${isConversationEmpty ? 1 : 0}`,
        getStaticRenderItemsFingerprint(userVisibleMessages),
      ].join('|'),
      estimateStaticRenderItemsSize(userVisibleMessages),
      () => {
        // Build the static items once per render; Ink <Static> will append new ones when the array grows
        // This shows a snapshot of all messages at the time Ctrl+O was pressed
        const items: React.ReactElement[] = [];

        if (isConversationEmpty && messages.length === 0) {
          items.push(
            <Box flexDirection="column" key="static-detailed-header">
              <Header width={contentWidth + 6} />
            </Box>
          );
        }

        const units = buildTranscriptRenderUnits(messages, {
          includeHeader: false,
          reskin: true,
          view: { kind: 'detailed' },
        });
        units.forEach((unit) => {
          const renderedUnit = renderDetailedUnit(unit, contentWidth);
          if (renderedUnit) {
            items.push(renderedUnit);
          }
        });

        return items;
      }
    );

    return (
      <StaticRenderCacheProvider scopeKey={cacheScopeKey}>
        <Static key={staticKey} items={staticItems}>
          {(item) => item}
        </Static>
      </StaticRenderCacheProvider>
    );
  }
);

StaticDetailedTranscriptPanel.displayName = 'StaticDetailedTranscriptPanel';
