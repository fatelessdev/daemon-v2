import { Box, Text, measureElement, type DOMElement } from 'ink';
import { useEffect, useRef, useState } from 'react';

import { COLORS } from '@/components/chat/themedColors';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useScrollOffset } from '@/hooks/useScrollOffset';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';

import type { ReactNode } from 'react';

interface ScrollableViewportProps {
  children: ReactNode;
  /** Total rows the viewport may occupy, including the scroll indicator row. */
  height: number;
  isActive?: boolean;
  /** Use Alt/Option + arrows for page scrolling and reserve all other keys. */
  altArrowPageScrollOnly?: boolean;
  /**
   * Keypress layer the scroll handler subscribes at. Defaults to `Navigation`
   * (full-screen surfaces). A bottom pane must pass `Overlay` so its scroll
   * handler gets the first chance to handle its scrolling chords before
   * `PaneHost`'s own Overlay handler swallows them for a read-only pane.
   */
  layer?: KeypressLayer;
}

/**
 * Clips arbitrary (possibly bordered/multi-column) content into a fixed-height
 * viewport with arrow/page/home/end scrolling. Unlike ScrollableDetailView,
 * which windows a flat DetailLine[], this measures the rendered content height
 * with Ink's measureElement and shifts it with a negative margin behind an
 * overflow-hidden window, so complex React layouts scroll without being
 * flattened to text. Used for full-screen surfaces (e.g. help) where the
 * terminal's native scrollback is unreachable while Ink owns stdin.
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
  altArrowPageScrollOnly = false,
  layer = KeypressLayer.Navigation,
}: ScrollableViewportProps) {
  const contentRef = useRef<DOMElement | null>(null);
  const [contentHeight, setContentHeight] = useState(0);

  const totalHeight = Math.max(2, height);
  // Reserve the last row for the scroll indicator.
  const viewportHeight = Math.max(1, totalHeight - 1);

  useEffect(() => {
    const node = contentRef.current;
    if (!node) return;
    const measured = measureElement(node).height;
    setContentHeight((prev) => (prev === measured ? prev : measured));
  }, [children]);

  const maxOffset = Math.max(0, contentHeight - viewportHeight);
  const { clampedOffset, handleScrollKey, scrollPage } = useScrollOffset({
    maxOffset,
    pageSize: viewportHeight,
  });

  useKeypressHandler(
    (event) => {
      if (!altArrowPageScrollOnly) {
        return handleScrollKey(event);
      }
      if (matchKeyboardChord(event, 'alt-arrow-up')) {
        scrollPage(-1);
        return true;
      }
      if (matchKeyboardChord(event, 'alt-arrow-down')) {
        scrollPage(1);
        return true;
      }
      return false;
    },
    {
      isActive,
      layer,
    }
  );
  const overflowing = maxOffset > 0;
  const atTop = clampedOffset <= 0;
  const atBottom = clampedOffset >= maxOffset;
  const scrollHint = [atTop ? null : '▲', atBottom ? null : '▼']
    .filter(Boolean)
    .join(' ');

  return (
    <Box flexDirection="column" height={totalHeight}>
      <Box height={viewportHeight} overflow="hidden" flexDirection="column">
        <Box
          ref={contentRef}
          flexDirection="column"
          flexShrink={0}
          marginTop={-clampedOffset}
        >
          {children}
        </Box>
      </Box>
      <Box height={1}>
        {overflowing ? (
          <Text color={COLORS.text.muted}>{scrollHint}</Text>
        ) : null}
      </Box>
    </Box>
  );
}
