import { Box, Text, measureElement, type DOMElement } from 'ink';
import { useContext, useEffect, useRef, useState } from 'react';

import { COLORS } from '@/components/chat/themedColors';
import type { HiddenRows } from '@/components/common/types';
import type { MouseWheel } from '@/components/mouse/types';
import { MenuWheelPassThroughContext } from '@/components/mouse/useMenuWheel';
import { getWheelRows } from '@/components/mouse/utils';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressProvider } from '@/contexts/KeypressProvider';
import type { ScrollOffsetSetter } from '@/hooks/types';
import {
  useKeypressHandler,
  useMouseHandler,
} from '@/hooks/useKeypressHandler';
import { useScrollOffset } from '@/hooks/useScrollOffset';
import { MouseAction, NamedKey } from '@/keyboard/enums';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { isKey } from '@/keyboard/keyEventMatcher';

import type { ReactNode } from 'react';

interface ScrollableViewportProps {
  children: ReactNode;
  /**
   * Most rows the viewport may occupy, including the scroll indicator row.
   * Content that fits renders at its own height with no indicator row.
   */
  height: number;
  isActive?: boolean;
  /**
   * Plain ↑/↓ scroll by line. When false the caller keeps plain arrows (e.g.
   * for list selection) and Alt/Option + ↑/↓ page instead.
   */
  arrowKeys?: boolean;
  /** Home/End jump to the top/bottom. When false they fall through. */
  homeEndKeys?: boolean;
  /**
   * The mouse wheel scrolls it too, wherever the pointer is except the cells
   * `MenuWheelPassThroughContext` keeps, while it has rows to scroll. Only a
   * surface that turned mouse reporting on gets wheel reports.
   */
  wheel?: boolean;
  /**
   * Keypress layer the scroll handler subscribes at. Defaults to `Navigation`
   * (full-screen surfaces). A bottom pane must pass `Overlay` so its scroll
   * handler gets the first chance to handle its scrolling chords before
   * `PaneHost`'s own Overlay handler swallows them for a read-only pane.
   */
  layer?: KeypressLayer;
  /** Scroll offset owned by the caller; see `useScrollOffset`. */
  offsetState?: readonly [number, ScrollOffsetSetter];
  /**
   * Receives the content rows hidden above and below the window once
   * measured, and again whenever they change. A caller that takes them shows
   * the position itself, so the viewport draws no indicator row.
   */
  onHiddenRowsChange?: (hiddenRows: HiddenRows) => void;
}

/**
 * Clips arbitrary (possibly bordered/multi-column) content into a bounded
 * viewport with arrow/page/home/end scrolling. Unlike ScrollableDetailView,
 * which windows a flat DetailLine[], this shifts the rendered content with a
 * negative margin behind an overflow-hidden window, so complex React layouts
 * scroll without being flattened to text.
 *
 * Geometry never waits on a measurement: the window is capped with `maxHeight`
 * in the same Yoga pass that sizes the content, and the scroll margin is
 * balanced (top -offset, bottom +offset) so the offset never changes the
 * viewport's own height. Only the indicator row, the scroll bounds, and keys
 * wait for the content measurement, one commit later; the indicator takes its
 * row from the window, so the total never exceeds `height`.
 *
 * Caveat: Ink applies only the innermost clip (`clips.at(-1)`), not the
 * intersection of nested clips. Children must therefore not set their own
 * `overflow="hidden"`: once scrolled partway past the edge via the negative
 * margin, an inner clip would replace this viewport's and paint over the
 * footer/indicator row. Bordered and multi-column content is fine; nested
 * overflow-hidden windows are not.
 */
export function ScrollableViewport({
  children,
  height,
  isActive = true,
  arrowKeys = true,
  homeEndKeys = true,
  wheel = false,
  layer = KeypressLayer.Navigation,
  offsetState,
  onHiddenRowsChange,
}: ScrollableViewportProps) {
  const contentRef = useRef<DOMElement | null>(null);
  const [contentRows, setContentRows] = useState<number | null>(null);

  // The indicator never takes the only row: a zero-row window measures its
  // content differently, which would flip the indicator off and on forever.
  const indicatorRows =
    !onHiddenRowsChange &&
    height > 1 &&
    contentRows !== null &&
    contentRows > height
      ? 1
      : 0;
  const windowRows = Math.max(0, height - indicatorRows);
  // Until measured there is no known bound: an owned offset renders as stored
  // and keys wait for the measurement.
  const maxOffset =
    contentRows === null
      ? Number.POSITIVE_INFINITY
      : Math.max(0, contentRows - windowRows);

  useEffect(() => {
    const node = contentRef.current;
    if (!node) return;
    const measured = measureElement(node).height;
    if (measured !== contentRows) {
      setContentRows(measured);
    }
  });

  const { clampedOffset, handleScrollKey, scrollPage, scrollBy } =
    useScrollOffset({
      maxOffset,
      pageSize: Math.max(1, windowRows),
      offsetState,
    });

  useKeypressHandler(
    (event) => {
      // Declined here, not through `isActive`: subscribing one commit late
      // would queue this handler behind its host's on the same layer.
      if (contentRows === null) {
        return false;
      }
      if (
        !homeEndKeys &&
        (isKey(event, NamedKey.Home) || isKey(event, NamedKey.End))
      ) {
        return false;
      }
      if (
        !arrowKeys &&
        (isKey(event, NamedKey.UpArrow) || isKey(event, NamedKey.DownArrow))
      ) {
        const direction = matchKeyboardChord(event, 'alt-arrow-up')
          ? -1
          : matchKeyboardChord(event, 'alt-arrow-down')
            ? 1
            : null;
        if (direction === null || maxOffset <= 0) {
          return false;
        }
        scrollPage(direction);
        return true;
      }
      return handleScrollKey(event);
    },
    { isActive, layer }
  );

  const keypress = useKeypressProvider();
  const passesThrough = useContext(MenuWheelPassThroughContext);
  const wheelRef = useRef<MouseWheel>(undefined);
  useMouseHandler(
    (event) => {
      const direction =
        event.action === MouseAction.WheelUp
          ? -1
          : event.action === MouseAction.WheelDown
            ? 1
            : 0;
      if (
        direction === 0 ||
        contentRows === null ||
        maxOffset <= 0 ||
        passesThrough(event.column, event.row)
      ) {
        return false;
      }
      // Arrival, not now: a notch's later reports wait behind its first
      // one's render, and would read as a stream.
      const next = getWheelRows(
        wheelRef.current,
        keypress.getArrival?.().receivedAtMs ?? performance.now()
      );
      wheelRef.current = next.wheel;
      scrollBy(direction * next.rows);
      return true;
    },
    { isActive: isActive && wheel, layer }
  );

  const lastRow = Math.min(clampedOffset + windowRows, contentRows ?? 0);
  const rowsBelow = Math.max(0, (contentRows ?? 0) - lastRow);

  useEffect(() => {
    if (contentRows === null) return;
    onHiddenRowsChange?.({ above: clampedOffset, below: rowsBelow });
  }, [contentRows, clampedOffset, rowsBelow, onHiddenRowsChange]);

  const indicator = [
    clampedOffset > 0 ? '▲' : null,
    clampedOffset < maxOffset ? '▼' : null,
    `${clampedOffset + 1}–${lastRow}/${contentRows ?? 0}`,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Box flexDirection="column">
      <Box maxHeight={windowRows} overflow="hidden" flexDirection="column">
        <Box
          ref={contentRef}
          flexDirection="column"
          flexShrink={0}
          marginTop={-clampedOffset}
          marginBottom={clampedOffset}
        >
          {children}
        </Box>
      </Box>
      {indicatorRows > 0 ? (
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {indicator}
        </Text>
      ) : null}
    </Box>
  );
}
