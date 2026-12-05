import {
  Box,
  measureElement,
  Text,
  useIsScreenReaderEnabled,
  type DOMElement,
} from 'ink';
import React, { useEffect, useLayoutEffect, useMemo, useRef } from 'react';

import { ToolOutputDisplay } from '@factory/common/cli';

import { COLORS } from '@/components/chat/themedColors';
import {
  ImageCellsProvider,
  mentionedImageScope,
  useImageScopeVersion,
} from '@/components/InlineImages';
import { buildUiMessages } from '@/components/useUiMessages';
import { MessageRole } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getSettingsService } from '@/services/SettingsService';
import { deriveCliMessages } from '@/utils/deriveCliMessages';
import { getWrappedTextRowCount } from '@/utils/displayWidth';
import { getHistoryMessageSourceId } from '@/utils/messageUtils';
import { buildLanedTranscriptUnits } from '@/utils/scriptLanes';
import {
  getTranscriptHistoryPageNumber,
  getTranscriptHistoryViewportOffset,
  hasOlderTranscriptHistoryRows,
} from '@/utils/transcriptHistoryWindow';
import {
  getUnitMentionClaims,
  renderTranscriptUnit,
  requestMentionedImages,
} from '@/utils/transcriptRenderPlan';
import { useTranscriptShellSearchDialect } from '@/utils/transcriptView';
import type {
  ImageScope,
  RemoteImageScope,
  TranscriptHistoryDaemonPage,
  TranscriptHistoryWindow,
  TranscriptRenderUnit,
} from '@/utils/types';

const UNMEASURED_PAGE_OFFSET_ROWS = 1_000_000;
/** The footer's padding on each side. */
const FOOTER_INSET = 1;
/** A page number at least as wide as any a footer shows. */
const WIDEST_FOOTER_PAGE = 9_999;

function getTranscriptHistoryFooterText(page: number, older: boolean): string {
  const t = getI18n().t.bind(getI18n());
  return `${t('common:transcriptScroll.header', { page })} · ${t(
    older ? 'common:transcriptScroll.hint' : 'common:transcriptScroll.startHint'
  )}`;
}

/**
 * The rows under the history's pages at `width`, margins included: the
 * footer, whichever hint it shows, and `error` above it. A narrow terminal
 * wraps them.
 */
export function getTranscriptHistoryFooterRows(
  width: number,
  error?: string
): number {
  const textWidth = Math.max(1, width - 2 * FOOTER_INSET);
  const errorRows = error ? 1 + getWrappedTextRowCount(error, textWidth) : 0;
  return (
    errorRows +
    1 +
    Math.max(
      ...[true, false].map((older) =>
        getWrappedTextRowCount(
          getTranscriptHistoryFooterText(WIDEST_FOOTER_PAGE, older),
          textWidth
        )
      )
    )
  );
}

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

/** The id of the user message a unit draws a text block of, if it does. */
function getUserMessageId(unit: TranscriptRenderUnit): string | undefined {
  return unit.kind === 'item' &&
    'role' in unit.item &&
    unit.item.role === MessageRole.User
    ? getHistoryMessageSourceId(unit.item)
    : undefined;
}

interface TranscriptHistoryPanelProps {
  historyWindow?: TranscriptHistoryWindow;
  contentWidth: number;
  maxRows: number;
  error?: string;
  showThinking?: boolean;
  /** Bumped by a chat repaint; remounts the pages so they reread settings. */
  repaintKey: number;
  onPageHeight: TranscriptHistoryPageMeasureHandler;
  /** Where the images replies name are read, for a remote transcript. */
  remoteImageScope?: RemoteImageScope;
}

interface TranscriptHistoryPageSegmentProps {
  page: TranscriptHistoryDaemonPage;
  isMeasured: boolean;
  contentWidth: number;
  toolOutputMode: ToolOutputDisplay;
  hookRowsShown: boolean;
  showThinking?: boolean;
  images: ImageScope | undefined;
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
    toolOutputMode,
    hookRowsShown,
    showThinking = false,
    images,
    onPageHeight,
  }: TranscriptHistoryPageSegmentProps) => {
    const contentRef = useRef<DOMElement | null>(null);
    const messageNodesRef = useRef(new Map<string, DOMElement>());
    const imagesVersion = useImageScopeVersion(images);
    const shellSearchDialect = useTranscriptShellSearchDialect();
    const units = useMemo(
      () =>
        buildLanedTranscriptUnits(
          buildUiMessages(deriveCliMessages(page.messages)),
          {
            includeHeader: false,
            reskin: true,
            view: { kind: 'chat', showThinking },
            images,
            toolOutputMode,
            hookRowsShown,
            shellSearchDialect,
          }
        ),
      [
        hookRowsShown,
        images,
        imagesVersion,
        page.messages,
        shellSearchDialect,
        showThinking,
        toolOutputMode,
      ]
    );
    useEffect(() => {
      requestMentionedImages(units.map(getUnitMentionClaims));
    }, [units]);

    useLayoutEffect(() => {
      const node = contentRef.current;
      if (!node) return;
      const { height } = measureElement(node);
      // A user message with several text blocks draws a unit per block; its
      // turn ends below the last of them.
      const userTurnRows = new Map<string, number>();
      const messageRows: number[] = [];
      for (const unit of units) {
        const layout = messageNodesRef.current.get(unit.unitId)?.yogaNode;
        if (!layout) continue;
        const rows =
          height - layout.getComputedTop() - layout.getComputedHeight();
        messageRows.push(rows);
        const userMessageId = getUserMessageId(unit);
        if (userMessageId === undefined) continue;
        userTurnRows.set(
          userMessageId,
          Math.min(rows, userTurnRows.get(userMessageId) ?? rows)
        );
      }
      onPageHeight(
        page.index,
        height,
        [...userTurnRows.values()].toSorted((a, b) => a - b),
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
            compact: toolOutputMode !== ToolOutputDisplay.Expanded,
            renderRegion: 'dynamic',
            printed: true,
          });
          if (!rendered) return rendered;
          // A direct child of the page box, so its Yoga top is its row on
          // the page.
          return (
            <Box
              key={unit.unitId}
              ref={(messageNode: DOMElement | null) => {
                if (messageNode) {
                  messageNodesRef.current.set(unit.unitId, messageNode);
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
    repaintKey,
    onPageHeight,
    remoteImageScope,
  }: TranscriptHistoryPanelProps) => {
    const toolOutputMode = getSettingsService().getToolOutputDisplay();
    const hookRowsShown = getSettingsService().getShowHookOutput();
    const images = mentionedImageScope(
      useIsScreenReaderEnabled(),
      remoteImageScope
    );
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
                key={`${repaintKey}:${page.index}`}
                page={page}
                isMeasured={historyWindow.pageHeights[page.index] !== undefined}
                contentWidth={contentWidth}
                toolOutputMode={toolOutputMode}
                hookRowsShown={hookRowsShown}
                showThinking={showThinking}
                images={images}
                onPageHeight={onPageHeight}
              />
            ))}
          </Box>
        </Box>
      );
    }

    return (
      <Box flexDirection="column" width="100%">
        <ImageCellsProvider scope={images}>{viewport}</ImageCellsProvider>
        {!historyWindow && !error ? (
          <Box width="100%" paddingX={1} marginTop={1}>
            <Text color={COLORS.text.muted}>
              {t('common:transcriptScroll.loading')}
            </Text>
          </Box>
        ) : null}
        {error ? (
          <Box width="100%" paddingX={FOOTER_INSET} marginTop={1}>
            <Text color={COLORS.error}>{error}</Text>
          </Box>
        ) : null}
        <Box width="100%" paddingX={FOOTER_INSET} marginTop={1}>
          <Text color={COLORS.text.muted}>
            {getTranscriptHistoryFooterText(
              historyWindow ? getTranscriptHistoryPageNumber(historyWindow) : 1,
              !historyWindow ||
                hasOlderTranscriptHistoryRows(historyWindow, maxRows)
            )}
          </Text>
        </Box>
      </Box>
    );
  }
);

TranscriptHistoryPanel.displayName = 'TranscriptHistoryPanel';
