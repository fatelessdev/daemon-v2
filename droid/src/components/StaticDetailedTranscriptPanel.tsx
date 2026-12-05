import { Box, Static, Text, useIsScreenReaderEnabled } from 'ink';
import React from 'react';

import { ToolOutputDisplay } from '@factory/common/cli';

import {
  AskedQuestionMessage,
  claimAskedQuestionImages,
} from '@/components/askUser/AskUserContext';
import { ASSISTANT_MESSAGE_INSET } from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import { renderDetailedUnit } from '@/components/DetailedTranscriptUnit';
import type { LeadChatToolGroups } from '@/components/fullscreen-chat/types';
import {
  getMainChatToolGrouping,
  stacksUnderUnitsAbove,
} from '@/components/fullscreen-chat/utils';
import { Header } from '@/components/Header';
import {
  ImageCellsProvider,
  mentionedImageScope,
  useImageScopeVersion,
} from '@/components/InlineImages';
import { LeadChatUnitBody } from '@/components/transcript-rows/LeadChatSegmentRows';
import type { LeadChatUnit } from '@/components/transcript-rows/types';
import {
  getOpenTranscriptFolds,
  getTranscriptOpenIds,
  planMainChatUnits,
  withGroupHookDetails,
} from '@/components/transcript-rows/utils';
import { filterMainChatMessages } from '@/components/useUiMessages';
import { MessageType } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { areSearchToolsRolledIntoExecute } from '@/services/ExecRuntimeConfigService';
import { getSettingsService } from '@/services/SettingsService';
import { getThemeEngine } from '@/theme/ThemeEngine';
import type { ToolExecution } from '@/types/types';
import { TranscriptViewLevel } from '@/utils/enums';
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
  collectAssociatedHooks,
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
import type { ShellSearchDialect } from '@factory/utils/shell';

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
  /**
   * The chat's tool output mode. Under Concise and Minimal, the two-level
   * view draws the chat's groups, opened as far as its level opens them.
   */
  toolOutputMode?: ToolOutputDisplay;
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

/** A Detailed entry, its tool or hook body wrapping at the terminal's width. */
function toDetailedEntry(
  unit: TranscriptRenderUnit,
  contentWidth: number,
  viewportWidth: number
): DetailedEntry | undefined {
  const renderedUnit = renderDetailedUnit(unit, contentWidth);
  if (!renderedUnit) return undefined;
  return {
    element: printsToolOrHook(unit) ? (
      // Ink sizes a Static item by what it draws, so a tool's or a hook's
      // body wraps only at a width its item sets.
      <Box key={unit.unitId} width={viewportWidth} flexDirection="column">
        {renderedUnit}
      </Box>
    ) : (
      renderedUnit
    ),
    claims: getUnitMentionClaims(unit),
  };
}

/** An Expanded entry, drawn as the Expanded chat draws the unit. */
function toExpandedEntry(
  unit: TranscriptRenderUnit,
  contentWidth: number,
  showThinking: boolean
): DetailedEntry | undefined {
  const renderedUnit = renderTranscriptUnit(unit, {
    contentWidth,
    showThinking,
    renderRegion: 'static',
  });
  return renderedUnit
    ? { element: renderedUnit, claims: getUnitMentionClaims(unit) }
    : undefined;
}

/**
 * A group's drawn units as the chat draws them, set apart as it sets them.
 * At the Detailed level they print each hook whole; see
 * `withGroupHookDetails`.
 */
function drawGroupUnits(
  drawn: readonly LeadChatUnit[],
  width: number
): React.ReactElement[] {
  return drawn.map((groupUnit, index) => (
    <Box
      key={groupUnit.key}
      flexDirection="column"
      marginTop={index > 0 && groupUnit.gapBefore ? 1 : 0}
    >
      <LeadChatUnitBody
        unit={groupUnit}
        width={width}
        awaitingApproval={false}
        printed
      />
    </Box>
  ));
}
/**
 * A Concise or Minimal chat's entries in the two-level view, planned as the
 * chat plans them, with its groups and run lines opened as the fullscreen
 * chat's Ctrl+O opens them: the Expanded level is its first press, and the
 * Detailed level its second, which also opens each call that has a body. A
 * printed view has no click to open a search, so there each finished one
 * opens to what it found too. The rest draws as the level draws it.
 */
function buildGroupedEntries(
  messages: Array<HistoryMessage | ToolExecution>,
  {
    mode,
    level,
    contentWidth,
    viewportWidth,
    showThinking,
    images,
    hookRowsShown,
    shellSearchDialect,
  }: {
    mode: LeadChatToolGroups['mode'];
    level: TranscriptViewLevel;
    contentWidth: number;
    viewportWidth: number;
    showThinking: boolean;
    images: ImageScope | undefined;
    hookRowsShown: boolean;
    shellSearchDialect: ShellSearchDialect;
  }
): DetailedEntry[] {
  const detailed = level === TranscriptViewLevel.Detailed;
  const folds = detailed
    ? getOpenTranscriptFolds(mode)
    : { level: 1, clicked: new Map<string, boolean>() };
  const groupUnits: LeadChatUnit[] = [];
  const hookPlacements = detailed
    ? collectAssociatedHooks(filterMainChatMessages([...messages])).byToolId
    : undefined;
  const { chatUnits, drawGroup } = planMainChatUnits({
    items: messages,
    includeHeader: false,
    toolOutputMode: mode,
    groupTools: getMainChatToolGrouping(mode, {
      folds,
      addingCalls: false,
      waitingToolIds: new Set(),
      promptActive: false,
      printed: true,
    }),
    units: groupUnits,
    expandedIds: getTranscriptOpenIds(folds, mode),
    measure: undefined,
    showThinking,
    hookRowsShown,
    quietHooks: detailed,
    // No row of a printed view opens while a step forms around it, so its
    // Script steps draw as the chat's do.
    scriptRows: true,
    images,
    shellSearchDialect,
  });
  // The lead chat's units take the chat's inset off themselves, so this
  // wraps them where the chat's own rows wrap.
  const groupWidth = contentWidth + ASSISTANT_MESSAGE_INSET;
  const entries: DetailedEntry[] = [];
  // The units of the group entry just above, which a joining row stacks under
  // as the chat decides.
  let drawnAbove: LeadChatUnit[] = [];
  for (const unit of chatUnits) {
    if (unit.kind === 'summary-group' || unit.kind === 'run-line') {
      drawGroup?.(unit, entries.length === 0);
      const drawn = groupUnits.splice(0);
      // A run of thoughts alone draws nothing, as in the chat.
      if (drawn.length === 0) continue;
      const stacks =
        unit.kind === 'summary-group' &&
        unit.joinsPreviousRow &&
        stacksUnderUnitsAbove(drawnAbove);
      drawnAbove = drawn;
      entries.push({
        element: (
          <Box
            key={unit.unitId}
            width={groupWidth}
            flexDirection="column"
            // Set apart as the chat sets its group rows, or at the Detailed
            // level as its other entries are.
            marginTop={detailed || stacks ? 0 : 1}
            marginBottom={detailed ? 1 : 0}
          >
            {drawGroupUnits(
              hookPlacements
                ? withGroupHookDetails(drawn, {
                    key: unit.unitId,
                    calls: unit.items,
                    placements: hookPlacements,
                    measure: undefined,
                  })
                : drawn,
              groupWidth
            )}
          </Box>
        ),
        claims: getUnitMentionClaims(unit),
      });
      continue;
    }
    const entry = detailed
      ? toDetailedEntry(unit, contentWidth, viewportWidth)
      : toExpandedEntry(unit, contentWidth, showThinking);
    if (entry) {
      entries.push(entry);
      drawnAbove = [];
    }
  }
  return entries;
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
    toolOutputMode,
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
    const grouped =
      level !== undefined &&
      (toolOutputMode === ToolOutputDisplay.Concise ||
        toolOutputMode === ToolOutputDisplay.Minimal)
        ? { level, mode: toolOutputMode }
        : undefined;
    const cacheScopeKey = [
      'static-detailed-transcript',
      `level=${level ?? 'single'}`,
      // Group rows name a search by how the session runs searches.
      `groups=${grouped ? `${grouped.mode}:${areSearchToolsRolledIntoExecute() ? 1 : 0}` : ''}`,
      `width=${contentWidth}`,
      `printedWidth=${expanded ? '' : viewportWidth}`,
      `theme=${getThemeEngine().getActiveThemeName()}`,
      `showThinking=${(expanded || grouped) && !showThinking ? 0 : 1}`,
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

        if (grouped) {
          items.push(
            ...buildGroupedEntries(messages, {
              ...grouped,
              contentWidth,
              viewportWidth,
              showThinking,
              images,
              hookRowsShown,
              shellSearchDialect,
            })
          );
          return items;
        }

        if (expanded) {
          // As the Expanded chat draws the same rows.
          buildLanedTranscriptUnits(filterMainChatMessages(messages), {
            includeHeader: false,
            reskin: true,
            view: { kind: 'chat', showThinking },
            images,
            toolOutputMode: ToolOutputDisplay.Expanded,
            hookRowsShown,
            shellSearchDialect,
          }).forEach((unit) => {
            const entry = toExpandedEntry(unit, contentWidth, showThinking);
            if (entry) items.push(entry);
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
          const entry = toDetailedEntry(unit, contentWidth, viewportWidth);
          if (entry) items.push(entry);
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
