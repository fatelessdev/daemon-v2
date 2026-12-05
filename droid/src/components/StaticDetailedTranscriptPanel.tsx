import { Box, Static, Text, useIsScreenReaderEnabled } from 'ink';
import React from 'react';

import { ToolOutputDisplay } from '@factory/common/cli';

import {
  AskedQuestionMessage,
  AskUserContextMessage,
  claimAskedQuestionImages,
} from '@/components/askUser/AskUserContext';
import { COLORS } from '@/components/chat/themedColors';
import { Header } from '@/components/Header';
import { HookDisplay } from '@/components/HookDisplay';
import {
  ImageCellsProvider,
  mentionedImageScope,
  useImageScopeVersion,
} from '@/components/InlineImages';
import { MessageItem } from '@/components/MessageItem';
import { ParallelHooksDisplay } from '@/components/ParallelHooksDisplay';
import { UnifiedToolDisplay } from '@/components/UnifiedToolDisplay';
import { filterMainChatMessages } from '@/components/useUiMessages';
import { HookExecutionStatus, MessageType } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { getSettingsService } from '@/services/SettingsService';
import { getThemeEngine } from '@/theme/ThemeEngine';
import type {
  AssociatedHookExecution,
  AssociatedHooksByPlacement,
  ToolExecution,
} from '@/types/types';
import { TranscriptViewLevel } from '@/utils/enums';
import { SEARCH_TOOL_NAMES } from '@/utils/explorationResults';
import { buildLanedTranscriptUnits } from '@/utils/scriptLanes';
import { getOrComputeStaticRenderCache } from '@/utils/staticRenderCache';
import {
  estimateStaticRenderItemsSize,
  getStaticRenderItemsFingerprint,
} from '@/utils/staticRenderCache/staticItemFingerprint';
import { StaticRenderCacheProvider } from '@/utils/staticRenderCacheContext';
import { isToolExecution } from '@/utils/transcriptLiveness';
import {
  awaitsMentionedImages,
  buildTranscriptRenderUnits,
  filterUserVisibleTranscriptItems,
  getUnitMentionClaims,
  renderTranscriptUnit,
  requestMentionedImages,
} from '@/utils/transcriptRenderPlan';
import {
  TranscriptViewLevelContext,
  useTranscriptShellSearchDialect,
} from '@/utils/transcriptView';
import type {
  ImageScope,
  MentionClaims,
  RemoteImageScope,
  TranscriptRenderUnit,
} from '@/utils/types';

import type { AskUserQuestion } from '@factory/droid-sdk-core/protocol/droid';

interface StaticDetailedTranscriptPanelProps {
  messages: Array<HistoryMessage | ToolExecution>;
  contentWidth: number;
  isConversationEmpty?: boolean;
  staticKey: number;
  /** Where the images replies name are read, for a remote transcript. */
  remoteImageScope?: RemoteImageScope;
  /**
   * The two-level view's level. Unset draws the single Detailed view, as it
   * is with the concise tool output gate off.
   */
  level?: TranscriptViewLevel;
  /** The muted line above the rows naming the turns shown. */
  windowHeader?: string;
  /** The Expanded level shows thinking as the chat does. */
  showThinking?: boolean;
  /** The question an open AskUser form shows, drawn last with its context. */
  askedQuestion?: AskUserQuestion;
}

/** One printed entry of the view, and the images it draws. */
interface DetailedEntry {
  element: React.ReactElement;
  claims?: MentionClaims;
}

// Cached rows draw from the scope they were built with, so each remote scope
// object caches apart, even one for a session shown again.
const remoteScopeCacheIds = new WeakMap<RemoteImageScope, number>();
let remoteScopeCount = 0;

function imageScopeCacheKey(scope: ImageScope | undefined): string {
  if (scope?.kind !== 'remote') return scope?.kind ?? 'none';
  let id = remoteScopeCacheIds.get(scope);
  if (id === undefined) {
    id = ++remoteScopeCount;
    remoteScopeCacheIds.set(scope, id);
  }
  return `remote:${id}`;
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

export function renderDetailedTool(
  toolExec: ToolExecution,
  contentWidth: number,
  {
    suppressProposalBody,
    hideHeader,
    showInputOnlyResult,
    showHeaderInput,
    listAllResults,
  }: {
    suppressProposalBody?: boolean;
    /** Only the tool's body, under a row that already names it. */
    hideHeader?: boolean;
    /** A tool whose detailed view draws only its input draws its result too. */
    showInputOnlyResult?: boolean;
    /** Under `hideHeader`, still draws the call's input, for a row that doesn't. */
    showHeaderInput?: boolean;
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

/** Printed tool and hook bodies wrap inside the physical row. */
function printsToolOrHook(unit: TranscriptRenderUnit): boolean {
  switch (unit.kind) {
    case 'collapsed-group':
    case 'associated-hooks':
      return true;
    case 'item':
      return (
        isToolExecution(unit.item) ||
        unit.item.messageType === MessageType.HookExecution
      );
    default:
      return false;
  }
}

/**
 * The question an open AskUser form shows, whole, as the fullscreen chat's
 * Ctrl+O view: the asked question this panel's Ctrl+O entry ends on, with
 * the same images. This panel prints into scrollback, so it holds the entry
 * back until its remote images are read; the fullscreen view draws again as
 * each is read.
 */
export function AskedQuestionReader({
  question,
  remoteImageScope,
  contentWidth,
}: {
  question: AskUserQuestion;
  remoteImageScope: RemoteImageScope | undefined;
  contentWidth: number;
}) {
  const images = mentionedImageScope(
    useIsScreenReaderEnabled(),
    remoteImageScope
  );
  useImageScopeVersion(images);
  const claims = React.useMemo(
    () => claimAskedQuestionImages(question, images),
    [question, images]
  );
  React.useEffect(() => {
    requestMentionedImages([claims]);
  }, [claims]);
  return (
    <ImageCellsProvider scope={images}>
      <AskedQuestionMessage
        question={question}
        claims={claims}
        contentWidth={contentWidth}
      />
    </ImageCellsProvider>
  );
}

export const StaticDetailedTranscriptPanel = React.memo(
  ({
    messages,
    contentWidth,
    isConversationEmpty = false,
    staticKey,
    remoteImageScope,
    level,
    windowHeader,
    showThinking = false,
    askedQuestion,
  }: StaticDetailedTranscriptPanelProps) => {
    const images = mentionedImageScope(
      useIsScreenReaderEnabled(),
      remoteImageScope
    );
    const expanded = level === TranscriptViewLevel.Expanded;
    const { width: viewportWidth } = useTerminalDimensions();
    const hookRowsShown = getSettingsService().getShowHookOutput();
    const shellSearchDialect = useTranscriptShellSearchDialect();
    const cacheScopeKey = [
      'static-detailed-transcript',
      `level=${level ?? 'single'}`,
      `width=${contentWidth}`,
      `printedWidth=${expanded ? '' : viewportWidth}`,
      `theme=${getThemeEngine().getActiveThemeName()}`,
      `showThinking=${expanded && !showThinking ? 0 : 1}`,
      `hookRows=${hookRowsShown ? 1 : 0}`,
      `images=${imageScopeCacheKey(images)}`,
      `shell=${shellSearchDialect}`,
    ].join('|');
    const userVisibleMessages = filterUserVisibleTranscriptItems(messages);
    const staticItems = getOrComputeStaticRenderCache(
      [
        cacheScopeKey,
        `empty=${isConversationEmpty ? 1 : 0}`,
        `header=${windowHeader ?? ''}`,
        getStaticRenderItemsFingerprint(userVisibleMessages),
      ].join('|'),
      estimateStaticRenderItemsSize(userVisibleMessages),
      () => {
        // Build the static items once per render; Ink <Static> will append new ones when the array grows
        // This shows a snapshot of all messages at the time Ctrl+O was pressed
        const items: DetailedEntry[] = [];

        if (isConversationEmpty && messages.length === 0) {
          items.push({
            element: (
              <Box flexDirection="column" key="static-detailed-header">
                <Header width={contentWidth + 6} />
              </Box>
            ),
          });
        }

        if (windowHeader !== undefined) {
          items.push({
            element: (
              <Box
                key="static-detailed-window-header"
                justifyContent="center"
                width={contentWidth}
                marginBottom={expanded ? 0 : 1}
              >
                <Text color={COLORS.text.muted} wrap="truncate-end">
                  {windowHeader}
                </Text>
              </Box>
            ),
          });
        }

        if (expanded) {
          // As the Expanded chat draws the same rows, whatever the chat's mode.
          buildLanedTranscriptUnits(filterMainChatMessages(messages), {
            includeHeader: false,
            reskin: true,
            view: { kind: 'chat', showThinking },
            images,
            toolOutputMode: ToolOutputDisplay.Expanded,
            hookRowsShown,
            shellSearchDialect,
          }).forEach((unit) => {
            const renderedUnit = renderTranscriptUnit(unit, {
              contentWidth,
              showThinking,
              renderRegion: 'static',
            });
            if (renderedUnit) {
              items.push({
                element: renderedUnit,
                claims: getUnitMentionClaims(unit),
              });
            }
          });
          return items;
        }

        const units = buildTranscriptRenderUnits(messages, {
          includeHeader: false,
          reskin: true,
          view: { kind: 'detailed' },
          images,
          hookRowsShown,
          shellSearchDialect,
        });
        units.forEach((unit) => {
          const renderedUnit = renderDetailedUnit(unit, contentWidth);
          if (!renderedUnit) {
            return;
          }
          items.push({
            element: printsToolOrHook(unit) ? (
              // Ink sizes a Static item by what it draws, so a tool's or a
              // hook's body wraps only at a width its item sets.
              <Box
                key={unit.unitId}
                width={viewportWidth}
                flexDirection="column"
              >
                {renderedUnit}
              </Box>
            ) : (
              renderedUnit
            ),
            claims: getUnitMentionClaims(unit),
          });
        });

        return items;
      }
    );
    // The cache key leaves the asked question out, so its entry, the last,
    // joins here.
    const entries = React.useMemo((): readonly DetailedEntry[] => {
      if (!askedQuestion) return staticItems;
      const claims = claimAskedQuestionImages(askedQuestion, images);
      return [
        ...staticItems,
        {
          element: (
            <Box
              key="static-detailed-asked-question"
              marginTop={expanded ? 1 : 0}
            >
              <AskedQuestionMessage
                question={askedQuestion}
                claims={claims}
                contentWidth={contentWidth}
              />
            </Box>
          ),
          claims,
        },
      ];
    }, [staticItems, askedQuestion, images, expanded, contentWidth]);
    React.useEffect(() => {
      requestMentionedImages(entries.map(({ claims }) => claims));
    }, [entries]);
    // Static prints an entry once, so it prints none from the first whose
    // remote images have not settled, which would grow once printed.
    useImageScopeVersion(images);
    const waiting = entries.findIndex(({ claims }) =>
      awaitsMentionedImages(claims)
    );
    const items = (waiting === -1 ? entries : entries.slice(0, waiting)).map(
      ({ element }) => element
    );

    return (
      <StaticRenderCacheProvider scopeKey={cacheScopeKey}>
        <TranscriptViewLevelContext.Provider value={level}>
          <ImageCellsProvider scope={images}>
            <Static
              key={staticKey}
              items={items}
              style={{ maxWidth: viewportWidth }}
            >
              {(item) => item}
            </Static>
          </ImageCellsProvider>
        </TranscriptViewLevelContext.Provider>
      </StaticRenderCacheProvider>
    );
  }
);

StaticDetailedTranscriptPanel.displayName = 'StaticDetailedTranscriptPanel';
