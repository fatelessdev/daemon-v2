import { Box, measureElement, Text, type DOMElement } from 'ink';
import React, { useEffect, useRef, useState, type ReactNode } from 'react';

import { COLORS } from '@/components/chat/themedColors';
import { getI18n } from '@/i18n';
import { renderTranscriptUnit } from '@/utils/transcriptRenderPlan';
import type { TranscriptRenderUnit } from '@/utils/types';

interface DynamicMessageListProps {
  units: TranscriptRenderUnit[];
  contentWidth: number;
  compact?: boolean;
  showThinking?: boolean;
  permissionToolIds?: ReadonlySet<string>;
  pendingPermissionToolIds?: ReadonlySet<string>;
  /** The live tool row that can still take calls; see getGrowingUnitId. */
  growingUnitId?: string;
  /** The live row that ends with the Ctrl+O hint; see getLiveHintUnitId. */
  liveHintUnitId?: string;
  /**
   * When set, the live tail is clipped to at most this many rows (shorter
   * tails keep their natural height). Passed while a pane is open so a tall
   * in-flight stream can never grow past its height-budget reserve and push
   * the pane + frame chrome to `terminalRows`, which trips Ink's
   * scrollback-erasing clearTerminal path, and while a row streams
   * progressively in the normal chat view. The window is bottom-anchored so
   * when the stream is taller than the cap the OLDEST rows overflow off the
   * top and the NEWEST rows stay visible -- a real live tail, not a frozen
   * head. Undefined renders the tail unclipped. Every producer supplies at
   * least 2 (`resolveStreamingLiveTailMaxRows` floors at 2,
   * `STREAMING_TAIL_RESERVE_ROWS` is 2): one row for the hidden-lines header
   * and at least one for content.
   */
  maxRows?: number;
}

/**
 * Bottom-anchored clip window. Ink's `overflow="hidden"` clips the BOTTOM of an
 * over-tall column and `justifyContent` will not lift an over-tall child above
 * its container, so anchoring to the newest rows means measuring the rendered
 * content and shifting it up by a negative margin -- the same technique as
 * ScrollableViewport, without the scroll controls. The measurement is one
 * commit behind the layout, so the row budget cannot depend on it: `maxHeight`
 * caps the window in the same Yoga pass that sizes the grown content, and only
 * the anchor and the header lag one frame (top-anchored until the measurement
 * lands; then the newest rows win the window).
 */
function ClippedLiveTail({
  maxRows,
  children,
}: {
  maxRows: number;
  children: ReactNode;
}) {
  const contentRef = useRef<DOMElement | null>(null);
  const [contentHeight, setContentHeight] = useState(0);

  useEffect(() => {
    const node = contentRef.current;
    if (!node) return;
    const measured = measureElement(node).height;
    setContentHeight((prev) => (prev === measured ? prev : measured));
  });

  // Once clipped, one row of the cap goes to a header saying how many rows
  // scrolled out of the window, so the cut does not look like lost output.
  // The header disappears as soon as the tail fits again (its lines committed
  // to Static or the stream ended).
  const isClipped = contentHeight > maxRows;
  const contentRows = isClipped ? Math.max(1, maxRows - 1) : maxRows;
  const hiddenRows = Math.max(0, contentHeight - contentRows);

  // A short tail keeps its natural height so opening a stream never reserves
  // blank rows or shoves committed history off the top of the viewport; the
  // cap binds only once the content outgrows it. For `maxRows >= 2`, header
  // plus window never exceed `maxRows` on any commit, including the one that
  // first outgrows it. The header truncates rather than wraps: its width is
  // the terminal's, not `contentWidth`, and a wrapped label would spend a
  // second row outside the capped window.
  return (
    <Box flexDirection="column">
      {isClipped && (
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {getI18n().t('common:streamingTail.hiddenLines', {
            count: hiddenRows,
          })}
        </Text>
      )}
      <Box maxHeight={contentRows} overflow="hidden" flexDirection="column">
        <Box
          ref={contentRef}
          flexDirection="column"
          flexShrink={0}
          marginTop={-hiddenRows}
        >
          {children}
        </Box>
      </Box>
    </Box>
  );
}

export const DynamicMessageList = React.memo(
  ({
    units,
    contentWidth,
    compact,
    showThinking,
    permissionToolIds,
    pendingPermissionToolIds,
    growingUnitId,
    liveHintUnitId,
    maxRows,
  }: DynamicMessageListProps) => {
    const renderedUnits = units.map((unit) =>
      renderTranscriptUnit(unit, {
        contentWidth,
        showThinking,
        compact,
        permissionToolIds,
        pendingPermissionToolIds,
        renderRegion: 'dynamic',
        growingUnitId,
        liveHintUnitId,
      })
    );

    if (maxRows === undefined) {
      return renderedUnits;
    }

    return <ClippedLiveTail maxRows={maxRows}>{renderedUnits}</ClippedLiveTail>;
  }
);

DynamicMessageList.displayName = 'DynamicMessageList';
