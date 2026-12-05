import { useEffect, useRef, useState } from 'react';

import { MenuListRegion } from '@/components/common/enums';
import type {
  MenuListRowAccess,
  MenuListSelectionOptions,
  MenuListSelectionResult,
} from '@/components/common/types';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressProvider } from '@/contexts/KeypressProvider';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import type { KeyPress } from '@/keyboard/types';

/**
 * Canonical selection + focus state machine for keyboard-driven filterable
 * menu lists (model selector, MCP server list, settings, ...).
 *
 * Invariants:
 *
 * 1. Selection is identity-based (row keys), never positional. Rows may be
 *    rebuilt at any time (search edits, section updates, tab switches) without
 *    the selection jumping: when the selected row leaves the filtered set, the
 *    derived selection falls back to the first selectable row, and it returns
 *    if the row comes back.
 *
 * 2. Focus transitions between the search input and the list never move the
 *    selection. Arrows move the selection within the list only. This is the
 *    CLI-2129 fix: callers that re-pinned the selection on query/focus changes
 *    made the windowed slice a function of focus history, so rows flickered in
 *    and out of view for the same query.
 *
 * 3. The window itself stays a pure function of the derived selected index via
 *    `getWindowedListSlice`; one windowed item must render as exactly one
 *    physical terminal row (callers use explicit spacer rows, never margins).
 */

/**
 * Resolves which row index the selection points at: the row whose key matches
 * `selectedKey` when it is present and selectable, otherwise the first
 * selectable row. Always returns a valid index when rows are non-empty.
 */
export function resolveMenuSelectedIndex<Row>({
  rows,
  isSelectable,
  rowKey,
  selectedKey,
}: MenuListRowAccess<Row> & { selectedKey: string | null }): number {
  if (rows.length === 0) {
    return 0;
  }
  if (selectedKey !== null) {
    const index = rows.findIndex(
      (row) => isSelectable(row) && rowKey(row) === selectedKey
    );
    if (index >= 0) {
      return index;
    }
  }
  const firstSelectable = rows.findIndex(isSelectable);
  return firstSelectable >= 0 ? firstSelectable : 0;
}

/**
 * Finds the next selectable row index in `direction`, or `currentIndex` when
 * no selectable row exists that way. With `wrapAround`, navigation past either
 * end continues from the opposite end.
 */
export function findNextSelectableIndex<Row>(
  rows: Row[],
  isSelectable: (row: Row) => boolean,
  currentIndex: number,
  direction: 1 | -1,
  wrapAround = false
): number {
  const length = rows.length;
  if (length === 0) {
    return currentIndex;
  }
  let next = currentIndex + direction;
  let iterations = 0;
  while (iterations < length) {
    if (wrapAround) {
      if (next < 0) next = length - 1;
      if (next >= length) next = 0;
    } else if (next < 0 || next >= length) {
      return currentIndex;
    }
    if (isSelectable(rows[next])) {
      return next;
    }
    next += direction;
    iterations++;
  }
  return currentIndex;
}

/**
 * Row index named by a printed 1-based quick-select number, or undefined when
 * the press does not type exactly one of `1`..`count`.
 */
export function quickSelectIndex(
  event: KeyPress,
  count: number
): number | undefined {
  const char = plainChar(event);
  const index = Number(char) - 1;
  return Number.isInteger(index) &&
    index >= 0 &&
    index < count &&
    String(index + 1) === char
    ? index
    : undefined;
}

/**
 * Pure arrow-key transition. From the search region any arrow only moves focus
 * into the list. Within the list, arrows walk selectable rows; pressing up on
 * the first selectable row returns focus to search. The selection is never
 * moved by a region crossing, so the visible window cannot snap when focus
 * changes.
 */
export function reduceMenuListArrow<Row>({
  rows,
  isSelectable,
  selectedIndex,
  focusedRegion,
  direction,
  wrapAround = false,
  hasSearchRegion = true,
}: Omit<MenuListRowAccess<Row>, 'rowKey'> & {
  selectedIndex: number;
  focusedRegion: MenuListRegion;
  direction: 1 | -1;
  wrapAround?: boolean;
  hasSearchRegion?: boolean;
}): { focusedRegion: MenuListRegion; selectedIndex: number } {
  if (hasSearchRegion && focusedRegion === MenuListRegion.Search) {
    return { focusedRegion: MenuListRegion.List, selectedIndex };
  }
  const nextIndex = findNextSelectableIndex(
    rows,
    isSelectable,
    selectedIndex,
    direction,
    wrapAround
  );
  if (nextIndex !== selectedIndex) {
    return { focusedRegion: MenuListRegion.List, selectedIndex: nextIndex };
  }
  if (direction === -1 && hasSearchRegion) {
    return { focusedRegion: MenuListRegion.Search, selectedIndex };
  }
  return { focusedRegion: MenuListRegion.List, selectedIndex };
}

interface MenuListSelectionState {
  /** null = follow the anchor. */
  selectedKey: string | null;
  focusedRegion: MenuListRegion;
}

const EVERY_ROW_SELECTABLE = (): boolean => true;

export function useMenuListSelection<Row>({
  rows,
  isSelectable = EVERY_ROW_SELECTABLE,
  rowKey,
  epoch,
  anchorKey = null,
  wrapAround = false,
  hasSearchRegion = false,
  onSelect,
  onCancel,
  onAdditionalKey,
  isActive = true,
  enableCharKeys = true,
  onIndexChange,
}: MenuListSelectionOptions<Row>): MenuListSelectionResult<Row> {
  if (wrapAround && hasSearchRegion) {
    // Up from the first selectable row must cross into the search region;
    // wrapping to the last row instead would strand the search input.
    throw new Error(
      'useMenuListSelection: wrapAround cannot be combined with hasSearchRegion (wrapping makes the search input unreachable by keyboard)'
    );
  }
  // selectedKey null = "follow the anchor". Latching the anchor key itself in
  // state would freeze the selection on whatever the anchor resolved to at
  // mount: when the anchor's identity changes a render later (async
  // settings), a latched value would pin the selection to a stale row (or the
  // fallback) forever.
  //
  // Both fields live in ONE state object and all transitions are functional
  // updates: a terminal input chunk can carry several arrow events that React
  // batches into a single re-render, and each transition must build on the
  // previous one's result, never on a stale render closure.
  const [state, setState] = useState<MenuListSelectionState>({
    selectedKey: null,
    focusedRegion: hasSearchRegion
      ? MenuListRegion.Search
      : MenuListRegion.List,
  });

  // Epoch re-anchor. Render-phase state adjustment (React-sanctioned pattern,
  // no effect): when the epoch changes, the new epoch's anchor owns the
  // selection again. The previous epoch lives in state, not a ref: an aborted
  // concurrent render discards state updates but never rolls back a ref
  // mutation, which would silently drop the re-anchor.
  const [prevEpoch, setPrevEpoch] = useState(epoch);
  if (!Object.is(epoch, prevEpoch)) {
    setPrevEpoch(epoch);
    setState((prev) =>
      prev.selectedKey === null ? prev : { ...prev, selectedKey: null }
    );
  }

  const selectedIndex = resolveMenuSelectedIndex({
    rows,
    isSelectable,
    rowKey,
    selectedKey: state.selectedKey ?? anchorKey,
  });

  const transitionSelection = (
    direction: 1 | -1,
    wrap: boolean = wrapAround
  ): void => {
    setState((prev) => {
      const currentIndex = resolveMenuSelectedIndex({
        rows,
        isSelectable,
        rowKey,
        selectedKey: prev.selectedKey ?? anchorKey,
      });
      const next = reduceMenuListArrow({
        rows,
        isSelectable,
        selectedIndex: currentIndex,
        focusedRegion: prev.focusedRegion,
        direction,
        wrapAround: wrap,
        hasSearchRegion,
      });
      // Pin the selection to a concrete row only when it actually moved. A
      // bare focus transition must keep following the anchor, otherwise
      // arrowing into the list before the anchor row resolves would freeze
      // the selection on the fallback row.
      let selectedKey = prev.selectedKey;
      if (next.selectedIndex !== currentIndex) {
        const nextRow = rows[next.selectedIndex];
        if (nextRow !== undefined && isSelectable(nextRow)) {
          selectedKey = rowKey(nextRow);
        }
      }
      if (
        selectedKey === prev.selectedKey &&
        next.focusedRegion === prev.focusedRegion
      ) {
        return prev;
      }
      return { selectedKey, focusedRegion: next.focusedRegion };
    });
  };

  // Arrow consumption is decided from the render-scope state (the keypress
  // layer refreshes this closure every render): a key is consumed only when
  // it would move the selection or cross a focus region, so boundary arrows
  // fall through to lower layers exactly like the retired useMenuNavigation.
  // onIndexChange, by contrast, must report the COMMITTED transition: one
  // input chunk can carry several arrow or pointer events that React batches
  // into a single render, and every event after the first still sees the
  // pre-chunk selection here. Flagging the move and notifying from the effect
  // below coalesces a batch into one notification with the net committed delta.
  const selectionMovePendingRef = useRef(false);
  const onIndexChangeRef = useRef(onIndexChange);
  const committedIndexRef = useRef(selectedIndex);

  const keypress = useKeypressProvider();
  const applyArrow = (direction: 1 | -1): boolean => {
    // A wheel step stops at an end, and is taken there so that nothing
    // behind the list moves either.
    const wheel = keypress.getArrival?.().wheel === true;
    const wrap = wrapAround && !wheel;
    const next = reduceMenuListArrow({
      rows,
      isSelectable,
      selectedIndex,
      focusedRegion: state.focusedRegion,
      direction,
      wrapAround: wrap,
      hasSearchRegion,
    });
    const moved = next.selectedIndex !== selectedIndex;
    if (!moved && next.focusedRegion === state.focusedRegion) {
      return wheel;
    }
    if (moved) {
      selectionMovePendingRef.current = true;
    }
    transitionSelection(direction, wrap);
    return true;
  };

  // A pointer picks its row directly, and only while the menu takes keys.
  const hoverRow = (index: number): void => {
    const row = rows[index];
    if (!isActive || row === undefined || !isSelectable(row)) return;
    if (index !== selectedIndex) selectionMovePendingRef.current = true;
    const selectedKey = rowKey(row);
    setState((prev) =>
      prev.selectedKey === selectedKey &&
      prev.focusedRegion === MenuListRegion.List
        ? prev
        : { selectedKey, focusedRegion: MenuListRegion.List }
    );
  };
  // What Enter does on a row, and a click after it moves the selection there.
  const activateRow = (index: number): boolean => {
    const row = rows[index];
    if (!onSelect || row === undefined || !isSelectable(row)) return false;
    onSelect(row, index);
    return true;
  };
  const pressRow =
    isActive && onSelect
      ? (index: number): void => {
          hoverRow(index);
          activateRow(index);
        }
      : undefined;

  useEffect(() => {
    onIndexChangeRef.current = onIndexChange;
  });
  useEffect(() => {
    const previousIndex = committedIndexRef.current;
    committedIndexRef.current = selectedIndex;
    if (selectionMovePendingRef.current && selectedIndex !== previousIndex) {
      onIndexChangeRef.current?.(selectedIndex, previousIndex);
    }
    selectionMovePendingRef.current = false;
  });

  // The built-in keybinding layer is active only when the caller hands the
  // hook keys to own. Menus with bespoke key wiring (ModelSelector) keep
  // calling handleArrow themselves and pass none of these options.
  const ownsKeys =
    onSelect !== undefined ||
    onCancel !== undefined ||
    onAdditionalKey !== undefined;

  useKeypressHandler(
    (event) => {
      const char = plainChar(event);
      if (isKey(event, NamedKey.Escape) || (enableCharKeys && char === 'q')) {
        if (!onCancel) {
          return false;
        }
        onCancel();
        return true;
      }

      if (isKey(event, NamedKey.Return)) {
        return activateRow(selectedIndex);
      }

      if (isKey(event, NamedKey.UpArrow) || (enableCharKeys && char === 'k')) {
        return applyArrow(-1);
      }

      if (
        isKey(event, NamedKey.DownArrow) ||
        (enableCharKeys && char === 'j')
      ) {
        return applyArrow(1);
      }

      return onAdditionalKey?.(event) ?? false;
    },
    { isActive: isActive && ownsKeys, layer: KeypressLayer.Navigation }
  );

  return {
    selectedIndex,
    selectedRow: rows[selectedIndex] ?? null,
    selectedKey: state.selectedKey,
    focusedRegion: state.focusedRegion,
    handleArrow: (direction) => transitionSelection(direction),
    focusSearch: () => {
      if (!hasSearchRegion) {
        return;
      }
      setState((prev) =>
        prev.focusedRegion === MenuListRegion.Search
          ? prev
          : { ...prev, focusedRegion: MenuListRegion.Search }
      );
    },
    selectKey: (key) => setState((prev) => ({ ...prev, selectedKey: key })),
    hoverRow,
    pressRow,
  };
}
