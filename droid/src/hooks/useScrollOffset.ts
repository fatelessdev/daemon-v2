import { useCallback, useState } from 'react';

import type { ScrollOffsetSetter } from '@/hooks/types';
import { KeyEventKind, NamedKey } from '@/keyboard/enums';
import { hasAltFamily } from '@/keyboard/keyEventMatcher';
import type { KeyPress } from '@/keyboard/types';

interface UseScrollOffsetOptions {
  /** Largest valid offset (typically total rows minus the viewport height). */
  maxOffset: number;
  /** Rows to jump per PageUp/PageDown. */
  pageSize: number;
  /**
   * Offset owned outside the viewport, for a reading position that must
   * outlive it (e.g. across close/reopen). Defaults to local state.
   */
  offsetState?: readonly [number, ScrollOffsetSetter];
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
  /** Scrolls `rows` down (negative: up). */
  scrollBy: (rows: number) => void;
}

/**
 * Shared scroll-offset state for fixed-height viewports. Rendering and key
 * delivery stay with the caller so a windowed list and a measured/negative-margin
 * viewport can share the same scroll semantics without sharing a render
 * strategy.
 *
 * The stored offset is never rewritten when the content shrinks: rendering
 * clamps it, and every key moves from the clamped value. An owned offset
 * therefore survives a transient bound (a viewport that has not measured its
 * content yet) intact.
 */
export function useScrollOffset({
  maxOffset,
  pageSize,
  offsetState,
}: UseScrollOffsetOptions): UseScrollOffsetResult {
  const localOffsetState = useState(0);
  const [scrollOffset, setScrollOffset] = offsetState ?? localOffsetState;

  const scrollTo = useCallback(
    (next: (current: number) => number) => {
      setScrollOffset((prev) =>
        Math.max(0, Math.min(maxOffset, next(Math.min(prev, maxOffset))))
      );
    },
    [maxOffset, setScrollOffset]
  );

  const scrollPage = useCallback(
    (direction: -1 | 1) =>
      scrollTo((current) => current + direction * pageSize),
    [scrollTo, pageSize]
  );

  const scrollBy = useCallback(
    (rows: number) => scrollTo((current) => current + rows),
    [scrollTo]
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
          scrollTo((current) => current - 1);
          return true;
        case NamedKey.DownArrow:
          scrollTo((current) => current + 1);
          return true;
        case NamedKey.PageUp:
          scrollPage(-1);
          return true;
        case NamedKey.PageDown:
          scrollPage(1);
          return true;
        case NamedKey.Home:
          scrollTo(() => 0);
          return true;
        case NamedKey.End:
          scrollTo(() => maxOffset);
          return true;
        default:
          return false;
      }
    },
    [maxOffset, scrollTo, scrollPage]
  );

  return {
    clampedOffset: Math.max(0, Math.min(scrollOffset, maxOffset)),
    handleScrollKey,
    scrollPage,
    scrollBy,
  };
}
