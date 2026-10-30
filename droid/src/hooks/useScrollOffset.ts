import { useCallback, useEffect, useState } from 'react';

import { KeyEventKind, NamedKey } from '@/keyboard/enums';
import { hasAltFamily } from '@/keyboard/keyEventMatcher';
import type { KeyPress } from '@/keyboard/types';

interface UseScrollOffsetOptions {
  /** Largest valid offset (typically total rows minus the viewport height). */
  maxOffset: number;
  /** Rows to jump per PageUp/PageDown. */
  pageSize: number;
}

interface UseScrollOffsetResult {
  /** Offset clamped into [0, maxOffset] for the current frame. */
  clampedOffset: number;
  /**
   * Applies an unmodified arrow/page/home/end key to the offset, returning
   * true when the key was a scroll key. Callers wire this through their own
   * keypress handler so each viewport keeps its own keypress layer and
   * event-consumption.
   */
  handleScrollKey: (event: KeyPress) => boolean;
  /** Scrolls one page up (-1) or down (1). */
  scrollPage: (direction: -1 | 1) => void;
}

/**
 * Shared scroll-offset state for fixed-height viewports. Owns the offset and
 * re-clamps it when the content shrinks; rendering and key delivery stay with
 * the caller so a windowed list and a measured/negative-margin viewport can
 * share the same scroll semantics without sharing a render strategy.
 */
export function useScrollOffset({
  maxOffset,
  pageSize,
}: UseScrollOffsetOptions): UseScrollOffsetResult {
  const [scrollOffset, setScrollOffset] = useState(0);

  useEffect(() => {
    setScrollOffset((prev) => Math.min(prev, maxOffset));
  }, [maxOffset]);

  const scrollBy = useCallback(
    (delta: number) => {
      setScrollOffset((prev) => Math.min(maxOffset, Math.max(0, prev + delta)));
    },
    [maxOffset]
  );

  const scrollPage = useCallback(
    (direction: -1 | 1) => scrollBy(direction * pageSize),
    [scrollBy, pageSize]
  );

  const handleScrollKey = useCallback(
    (event: KeyPress): boolean => {
      // Leave the key for other handlers when there is nothing to scroll, or
      // when it carries a modifier (e.g. Alt+Up is a transcript-navigation
      // chord). Consuming those unconditionally would swallow chorded bindings.
      const { modifiers } = event;
      if (
        maxOffset <= 0 ||
        event.kind !== KeyEventKind.Named ||
        modifiers.ctrl ||
        modifiers.shift ||
        hasAltFamily(modifiers)
      ) {
        return false;
      }
      switch (event.key) {
        case NamedKey.UpArrow:
          scrollBy(-1);
          return true;
        case NamedKey.DownArrow:
          scrollBy(1);
          return true;
        case NamedKey.PageUp:
          scrollPage(-1);
          return true;
        case NamedKey.PageDown:
          scrollPage(1);
          return true;
        case NamedKey.Home:
          setScrollOffset(0);
          return true;
        case NamedKey.End:
          setScrollOffset(maxOffset);
          return true;
        default:
          return false;
      }
    },
    [maxOffset, scrollBy, scrollPage]
  );

  return {
    clampedOffset: Math.min(scrollOffset, maxOffset),
    handleScrollKey,
    scrollPage,
  };
}
