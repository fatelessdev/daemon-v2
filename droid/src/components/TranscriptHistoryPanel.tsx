import { Box, measureElement, Text, type DOMElement } from 'ink';
import React, { useLayoutEffect, useMemo, useRef } from 'react';

import { ToolResultDisplay } from '@factory/common/cli';

import { COLORS } from '@/components/chat/themedColors';
import { buildUiMessages } from '@/components/useUiMessages';
import { MessageRole } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getSettingsService } from '@/services/SettingsService';
import { deriveCliMessages } from '@/utils/deriveCliMessages';
import {
  getTranscriptHistoryPageNumber,
  getTranscriptHistoryViewportOffset,
  hasOlderTranscriptHistoryRows,
} from '@/utils/transcriptHistoryWindow';
import {
  buildTranscriptRenderUnits,
  renderTranscriptUnit,
} from '@/utils/transcriptRenderPlan';
import type {
  TranscriptHistoryDaemonPage,
  TranscriptHistoryWindow,
  TranscriptRenderUnit,
} from '@/utils/types';

const UNMEASURED_PAGE_OFFSET_ROWS = 1_000_000;

/**
 * Reports a page's rendered rows and, ascending, the rows between the page's
 * bottom and the bottom of each user message, and of each message, on it.
 */
type TranscriptHistoryPageMeasureHandler = (
  pageIndex: number,
  height: number,
  userTurnRows: number[],
  messageRows: number[]
) => void;

function isUserMessageUnit(unit: TranscriptRenderUnit): boolean {
  return (
    unit.kind === 'item' &&
    'role' in unit.item &&
    unit.item.role === MessageRole.User
  );
}

interface TranscriptHistoryPanelProps {
  historyWindow?: TranscriptHistoryWindow;
  contentWidth: number;
  maxRows: number;
  error?: string;
  showThinking?: boolean;
  onPageHeight: TranscriptHistoryPageMeasureHandler;
}

interface TranscriptHistoryPageSegmentProps {
  page: TranscriptHistoryDaemonPage;
  isMeasured: boolean;
  contentWidth: number;
  compact: boolean;
  showThinking?: boolean;
  onPageHeight: TranscriptHistoryPageMeasureHandler;
}

/**
 * One daemon page, paired and rendered on its own so its measured height does
 * not depend on its neighbours. Until measured it takes no rows, so a page
 * added above the viewport never shifts what is on screen.
 */
const TranscriptHistoryPageSegment = React.memo(
  ({
    page,
    isMeasured,
    contentWidth,
    compact,
    showThinking = false,
    onPageHeight,
  }: TranscriptHistoryPageSegmentProps) => {
    const contentRef = useRef<DOMElement | null>(null);
    const messageNodesRef = useRef(
      new Map<string, { node: DOMElement; isUser: boolean }>()
    );
    const units = useMemo(
      () =>
        buildTranscriptRenderUnits(
          buildUiMessages(deriveCliMessages(page.messages)),
          {
            includeHeader: false,
            reskin: true,
            view: { kind: 'chat', showThinking },
          }
        ),
      [page.messages, showThinking]
    );

    useLayoutEffect(() => {
      const node = contentRef.current;
      if (!node) return;
      const { height } = measureElement(node);
      const userTurnRows: number[] = [];
      const messageRows: number[] = [];
      for (const message of messageNodesRef.current.values()) {
        const layout = message.node.yogaNode;
        if (!layout) continue;
        const rows =
          height - layout.getComputedTop() - layout.getComputedHeight();
        messageRows.push(rows);
        if (message.isUser) userTurnRows.push(rows);
      }
      onPageHeight(
        page.index,
        height,
        userTurnRows.toSorted((a, b) => a - b),
        messageRows.toSorted((a, b) => a - b)
      );
    });

    // Yoga measures a zero-height box's children as empty, so an unmeasured
    // page is laid out absolutely (full height, no rows taken) far above the
    // clipped viewport instead.
    return (
      <Box
        ref={contentRef}
        flexDirection="column"
        flexShrink={0}
        width="100%"
        position={isMeasured ? 'relative' : 'absolute'}
        marginTop={isMeasured ? 0 : -UNMEASURED_PAGE_OFFSET_ROWS}
      >
        {units.map((unit) => {
          const rendered = renderTranscriptUnit(unit, {
            contentWidth,
            showThinking,
            compact,
            renderRegion: 'dynamic',
          });
          if (!rendered) return rendered;
          const isUser = isUserMessageUnit(unit);
          // A direct child of the page box, so its Yoga top is its row on
          // the page.
          return (
            <Box
              key={unit.unitId}
              ref={(messageNode: DOMElement | null) => {
                if (messageNode) {
                  messageNodesRef.current.set(unit.unitId, {
                    node: messageNode,
                    isUser,
                  });
                } else {
                  messageNodesRef.current.delete(unit.unitId);
                }
              }}
              flexDirection="column"
              flexShrink={0}
            >
              {rendered}
            </Box>
          );
        })}
      </Box>
    );
  }
);

TranscriptHistoryPageSegment.displayName = 'TranscriptHistoryPageSegment';

/**
 * Renders a bounded viewport over the durable-history window while the normal
 * input remains interactive. Messages render through `renderTranscriptUnit`,
 * as in `DynamicMessageList`, so they look identical to live chat output.
 */
export const TranscriptHistoryPanel = React.memo(
  ({
    historyWindow,
    contentWidth,
    maxRows,
    error,
    showThinking,
    onPageHeight,
  }: TranscriptHistoryPanelProps) => {
    const compact =
      getSettingsService().getToolResultDisplay() === ToolResultDisplay.Compact;
    const t = getI18n().t.bind(getI18n());

    let viewport: React.ReactNode = null;
    if (historyWindow) {
      const pages = historyWindow.pages.toReversed();
      const renderedRows = pages.reduce(
        (rows, page) => rows + (historyWindow.pageHeights[page.index] ?? 0),
        0
      );
      const rowsBelow = getTranscriptHistoryViewportOffset(
        historyWindow,
        maxRows
      );
      const visibleRows = Math.max(
        0,
        Math.min(maxRows, renderedRows - rowsBelow)
      );
      // While the page the viewport moved into is still unmeasured, show one
      // blank row rather than none: Yoga measures every child of a zero-height
      // box as empty, which would record zero heights for measured pages.
      const hiddenAbove =
        visibleRows === 0
          ? renderedRows
          : Math.max(0, renderedRows - rowsBelow - maxRows);
      viewport = (
        <Box
          height={Math.max(1, visibleRows)}
          overflow="hidden"
          flexDirection="column"
        >
          <Box flexDirection="column" flexShrink={0} marginTop={-hiddenAbove}>
            {pages.map((page) => (
              <TranscriptHistoryPageSegment
                key={page.index}
                page={page}
                isMeasured={historyWindow.pageHeights[page.index] !== undefined}
                contentWidth={contentWidth}
                compact={compact}
                showThinking={showThinking}
                onPageHeight={onPageHeight}
              />
            ))}
          </Box>
        </Box>
      );
    }

    return (
      <Box flexDirection="column" width="100%">
        {viewport}
        {!historyWindow && !error ? (
          <Box width="100%" paddingX={1} marginTop={1}>
            <Text color={COLORS.text.muted}>
              {t('common:transcriptScroll.loading')}
            </Text>
          </Box>
        ) : null}
        {error ? (
          <Box width="100%" paddingX={1} marginTop={1}>
            <Text color={COLORS.error}>{error}</Text>
          </Box>
        ) : null}
        <Box width="100%" paddingX={1} marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('common:transcriptScroll.header', {
              page: historyWindow
                ? getTranscriptHistoryPageNumber(historyWindow)
                : 1,
            })}
            {' · '}
            {t(
              !historyWindow ||
                hasOlderTranscriptHistoryRows(historyWindow, maxRows)
                ? 'common:transcriptScroll.hint'
                : 'common:transcriptScroll.startHint'
            )}
          </Text>
        </Box>
      </Box>
    );
  }
);

TranscriptHistoryPanel.displayName = 'TranscriptHistoryPanel';
