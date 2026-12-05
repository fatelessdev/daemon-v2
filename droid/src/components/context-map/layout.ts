import {
  CARD_COLUMNS,
  CARD_GAP_COLUMNS,
  CELL_ASPECT,
  CHROME_ROW_PRIORITY,
  MIN_MAP_COLUMNS,
  MIN_MAP_ROWS,
  SIDE_CARD_MIN_COLUMNS,
  STACKED_CARD_ROWS,
} from '@/components/context-map/constants';
import {
  ContextMapChromeRow,
  MapDirection,
} from '@/components/context-map/enums';
import type {
  CellRect,
  ContextMapGeometry,
} from '@/components/context-map/types';

interface Edges {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Worst aspect ratio of `weights[start, end)` laid as one row along `side`. */
function worstRatio(
  weights: readonly number[],
  start: number,
  end: number,
  rowSum: number,
  side: number,
  scale: number
): number {
  const thickness = (rowSum * scale) / side;
  let worst = 0;
  for (let i = start; i < end; i++) {
    const length = (weights[i] * scale) / thickness;
    worst = Math.max(worst, thickness / length, length / thickness);
  }
  return worst;
}

/**
 * Squarified treemap (Bruls, Huizing, van Wijk) over positive weights in the
 * order given, which packs best largest first. A neighbour's shared edge is
 * always the very same number (the last tile of a row and of the whole layout
 * snap to the bounds), so rounding edges to cells partitions the grid with no
 * gaps and no overlaps.
 */
function squarify(weights: readonly number[], bounds: Edges): Edges[] {
  const out: Edges[] = [];
  const { x1, y1 } = bounds;
  let { x0, y0 } = bounds;
  let remaining = weights.reduce((sum, weight) => sum + weight, 0);
  let start = 0;
  while (start < weights.length) {
    const width = x1 - x0;
    const height = y1 - y0;
    const vertical = width >= height;
    const side = vertical ? height : width;
    const scale = (width * height) / remaining;
    let end = start + 1;
    let rowSum = weights[start];
    while (
      end < weights.length &&
      worstRatio(weights, start, end + 1, rowSum + weights[end], side, scale) <=
        worstRatio(weights, start, end, rowSum, side, scale)
    ) {
      rowSum += weights[end];
      end += 1;
    }
    const lastRow = end === weights.length;
    if (vertical) {
      const rowEnd = lastRow ? x1 : x0 + (rowSum / remaining) * width;
      let cursor = y0;
      for (let i = start; i < end; i++) {
        const next =
          i === end - 1 ? y1 : cursor + (weights[i] / rowSum) * height;
        out.push({ x0, y0: cursor, x1: rowEnd, y1: next });
        cursor = next;
      }
      x0 = rowEnd;
    } else {
      const rowEnd = lastRow ? y1 : y0 + (rowSum / remaining) * height;
      let cursor = x0;
      for (let i = start; i < end; i++) {
        const next =
          i === end - 1 ? x1 : cursor + (weights[i] / rowSum) * width;
        out.push({ x0: cursor, y0, x1: next, y1: rowEnd });
        cursor = next;
      }
      y0 = rowEnd;
    }
    remaining -= rowSum;
    start = end;
  }
  return out;
}

/**
 * Lays positive `weights` out as tiles over a `cols` x `rows` cell grid, in
 * order, with areas proportional to weight. The tiles partition the grid; one
 * too small to own a cell comes back empty (`w` or `h` of 0).
 */
export function layoutTreemap(
  weights: readonly number[],
  cols: number,
  rows: number
): CellRect[] {
  if (cols <= 0 || rows <= 0) {
    return weights.map(() => ({ x: 0, y: 0, w: 0, h: 0 }));
  }
  return squarify(weights, {
    x0: 0,
    y0: 0,
    x1: cols,
    y1: rows * CELL_ASPECT,
  }).map((edges) => {
    const x = Math.round(edges.x0);
    const y = Math.round(edges.y0 / CELL_ASPECT);
    return {
      x,
      y,
      w: Math.round(edges.x1) - x,
      h: Math.round(edges.y1 / CELL_ASPECT) - y,
    };
  });
}

/** Cells between two tiles along a direction of travel; negative when behind. */
const GAP_TOWARD: Readonly<
  Record<MapDirection, (from: CellRect, to: CellRect) => number>
> = {
  [MapDirection.Right]: (from, to) => to.x - (from.x + from.w),
  [MapDirection.Left]: (from, to) => from.x - (to.x + to.w),
  [MapDirection.Down]: (from, to) => to.y - (from.y + from.h),
  [MapDirection.Up]: (from, to) => from.y - (to.y + to.h),
};

/**
 * The tile an arrow key moves to from `rects[from]`, or -1 at the map's edge.
 * Prefers tiles that overlap the current one across the direction of travel,
 * then the nearest, then the best centred.
 */
export function findNeighbor(
  rects: readonly CellRect[],
  from: number,
  direction: MapDirection
): number {
  const origin = rects[from];
  const across =
    direction === MapDirection.Left || direction === MapDirection.Right
      ? (rect: CellRect) => [rect.y, rect.y + rect.h] as const
      : (rect: CellRect) => [rect.x, rect.x + rect.w] as const;
  const [originLo, originHi] = across(origin);
  let best = -1;
  let bestScore: readonly number[] = [];
  rects.forEach((rect, index) => {
    if (index === from || rect.w <= 0 || rect.h <= 0) return;
    const gap = GAP_TOWARD[direction](origin, rect);
    if (gap < 0) return;
    const [lo, hi] = across(rect);
    const score = [
      Math.max(0, Math.max(lo, originLo) - Math.min(hi, originHi)),
      gap,
      Math.abs(lo + hi - originLo - originHi),
    ];
    const first = score.findIndex((value, i) => value !== bestScore[i]);
    if (best < 0 || (first >= 0 && score[first] < bestScore[first])) {
      best = index;
      bestScore = score;
    }
  });
  return best;
}

/**
 * Splits the pane body (`cols` x `rows`, inside the border) between the map
 * and the detail card: side by side on wide terminals, stacked otherwise, and
 * a ranked list wherever a treemap would be too cramped to read. On short
 * panes the chrome rows go first, lowest priority first, so the painted rows
 * never outnumber the pane's.
 */
export function contextMapGeometry({
  cols,
  rows,
  footerVisible,
  listPreferred,
}: {
  cols: number;
  rows: number;
  footerVisible: boolean;
  listPreferred: boolean;
}): ContextMapGeometry {
  const wanted = CHROME_ROW_PRIORITY.filter(
    (row) => footerVisible || row !== ContextMapChromeRow.Footer
  );
  const chrome = new Set(wanted.slice(0, Math.max(0, rows - MIN_MAP_ROWS)));
  const body = Math.max(0, rows - chrome.size);
  const side = cols >= SIDE_CARD_MIN_COLUMNS;
  const cardRows = side
    ? body
    : Math.min(STACKED_CARD_ROWS, Math.floor(body / 2));
  const mapCols = side ? cols - CARD_COLUMNS - CARD_GAP_COLUMNS : cols;
  const mapRows = side ? body : body - cardRows;
  const mapFits = mapCols >= MIN_MAP_COLUMNS && mapRows >= MIN_MAP_ROWS;
  return {
    cols,
    mapCols,
    mapRows,
    cardCols: side ? CARD_COLUMNS : cols,
    cardRows,
    side,
    mapFits,
    list: listPreferred || !mapFits,
    chrome,
  };
}
