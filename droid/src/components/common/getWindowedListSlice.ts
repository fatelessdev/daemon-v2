/**
 * How many list rows fit inside a manager pane given its outer height budget.
 *
 * `paneHeight` is the effective height `PaneHost` resolved via
 * `computePaneHeight` and threaded into the manager. The chrome that frames the
 * list (border, title/tabs, search box, column headers, help/footer line) is
 * passed as `chromeRows` and subtracted, leaving the number of list rows that
 * fit without overflowing the budget. When no budget is threaded in
 * (`paneHeight` undefined — the manager is rendered outside a pane, e.g. in an
 * isolation test) it returns `fallbackRows`, preserving the pre-pane
 * fixed-height behavior. The result is a hard-capped row budget: it prefers at
 * least `minRows`, but never returns more rows than the pane can fit and drops
 * to `0` when the chrome alone fills (or overflows) the pane.
 */
export function getBudgetedVisibleRowCount({
  paneHeight,
  chromeRows,
  fallbackRows,
  minRows = 1,
}: {
  paneHeight: number | undefined;
  chromeRows: number;
  fallbackRows: number;
  minRows?: number;
}): number {
  if (paneHeight === undefined || paneHeight <= 0) {
    return fallbackRows;
  }
  // The pane's remaining budget (`paneHeight - chromeRows`) is a hard ceiling on
  // list rows: rendering more than fit pushes the pane past the terminal and
  // wipes the transcript. So when the chrome leaves fewer than `minRows`, clamp
  // to whatever fits (zero when nothing does) rather than forcing the `minRows`
  // floor.
  const budget = paneHeight - chromeRows;
  return budget < minRows ? Math.max(0, budget) : budget;
}

export function getWindowedListSlice<T>({
  items,
  selectedIndex,
  visibleCount,
  anchorRow = 0,
}: {
  items: T[];
  selectedIndex: number;
  visibleCount: number;
  anchorRow?: number;
}): {
  windowStart: number;
  visibleItems: T[];
  padCount: number;
} {
  if (visibleCount <= 0) {
    return {
      windowStart: 0,
      visibleItems: [],
      padCount: 0,
    };
  }

  if (items.length === 0) {
    return {
      windowStart: 0,
      visibleItems: [],
      padCount: visibleCount,
    };
  }

  const clampedIndex = Math.max(0, Math.min(selectedIndex, items.length - 1));
  const effectiveAnchorRow = Math.max(0, Math.min(anchorRow, visibleCount - 1));
  const idealStart = clampedIndex - effectiveAnchorRow;
  const maxStart = Math.max(0, items.length - visibleCount);
  const windowStart = Math.max(0, Math.min(idealStart, maxStart));
  const visibleItems = items.slice(windowStart, windowStart + visibleCount);

  return {
    windowStart,
    visibleItems,
    padCount: Math.max(0, visibleCount - visibleItems.length),
  };
}
