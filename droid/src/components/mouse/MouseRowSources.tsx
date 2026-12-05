import {
  Box,
  type CellPainter,
  type DOMElement,
  Text,
  type TextProps,
  wrapText,
} from 'ink';
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  type Ref,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from 'react';

import type {
  MouseRowSourceBlock,
  MouseRowSourceRow,
  MouseRowSources,
} from '@/components/mouse/types';
import { normalizeVisibleNFC } from '@/utils/displayWidth';

/** A block of lines as the frame painted it, from the frame's left and top. */
interface PaintedBlock {
  lines: readonly string[];
  rows: readonly MouseRowSourceRow[];
  x: number;
  y: number;
  height: number;
}

/** Where a surface keeps the blocks its units last painted, by unit key. */
export const MouseRowSourcesContext = createContext<
  MouseRowSources | undefined
>(undefined);

const PaintedBlocksContext = createContext<
  ((block: PaintedBlock) => void) | undefined
>(undefined);

const isSameBlocks = (
  a: readonly MouseRowSourceBlock[] | undefined,
  b: readonly MouseRowSourceBlock[]
) =>
  a?.length === b.length &&
  a.every(
    (block, index) =>
      block.rows === b[index]!.rows &&
      block.top === b[index]!.top &&
      block.column === b[index]!.column
  );

/**
 * The box a lead chat unit lays out in. Each frame, it records in the
 * surface's `MouseRowSourcesContext`, under `unitKey`, where each
 * `MouseRowSourceText` inside it drew its lines.
 */
export function MouseRowSourceUnit({
  unitKey,
  ref,
  children,
  ...box
}: Omit<ComponentProps<typeof Box>, 'paintCells'> & {
  unitKey: string;
  ref?: Ref<DOMElement>;
  children: ReactNode;
}) {
  const sources = useContext(MouseRowSourcesContext);
  const painted = useRef<PaintedBlock[]>([]);
  // What this instance last stored, so it never removes what a newer
  // instance under the same key stored: one remounted under a new
  // `repaintKey` paints before the old one's cleanup runs.
  const stored = useRef<readonly MouseRowSourceBlock[]>(undefined);
  useEffect(
    () => () => {
      if (stored.current && sources?.get(unitKey) === stored.current) {
        sources.delete(unitKey);
      }
      stored.current = undefined;
    },
    [sources, unitKey]
  );
  const collect = useCallback((block: PaintedBlock) => {
    painted.current.push(block);
  }, []);
  const paintCells = useMemo((): CellPainter | undefined => {
    if (!sources) return undefined;
    // A box paints after the boxes inside it, so each frame's blocks are in
    // by the time the unit's box paints.
    return (_cells, unit) => {
      if (painted.current.length === 0 && !stored.current) return;
      const blocks: MouseRowSourceBlock[] = [];
      for (const { lines, rows, x, y, height } of painted.current) {
        // Ink laid the text out on other rows than its wrap gives.
        if (height !== rows.length) continue;
        blocks.push({ lines, rows, top: y - unit.y, column: x - unit.x });
      }
      painted.current.length = 0;
      if (blocks.length === 0) {
        if (sources.get(unitKey) === stored.current) sources.delete(unitKey);
        stored.current = undefined;
        return;
      }
      if (isSameBlocks(stored.current, blocks)) return;
      sources.set(unitKey, blocks);
      stored.current = blocks;
    };
  }, [sources, unitKey]);
  return (
    <Box ref={ref} {...box} paintCells={paintCells}>
      <PaintedBlocksContext.Provider value={sources ? collect : undefined}>
        {children}
      </PaintedBlocksContext.Provider>
    </Box>
  );
}

/**
 * The part of a line each row draws where Ink wraps `lines` into `width`
 * columns, as a `<Text>` wraps them; undefined where a row isn't the next
 * part of its line as written, as where Ink expands a tab.
 */
function getWrappedRows(
  lines: readonly string[],
  width: number
): MouseRowSourceRow[] | undefined {
  const wrapped = wrapText(lines.join('\n'), width, 'wrap').split('\n');
  const rows: MouseRowSourceRow[] = [];
  let next = 0;
  for (const [line, text] of lines.entries()) {
    let start = 0;
    do {
      const piece = wrapped[next++];
      if (piece === undefined || !text.startsWith(piece, start)) {
        return undefined;
      }
      if (piece === '' && text !== '') return undefined;
      rows.push({ line, start, end: start + piece.length });
      start += piece.length;
    } while (start < text.length);
  }
  return next === wrapped.length ? rows : undefined;
}

/**
 * Draws `text`, and inside a `MouseRowSourceUnit` records which part of
 * which of its lines each row draws.
 */
export function MouseRowSourceText({
  text,
  color,
}: {
  text: string;
  color?: TextProps['color'];
}) {
  const collect = useContext(PaintedBlocksContext);
  const paintCells = useMemo((): CellPainter | undefined => {
    if (!collect) return undefined;
    // Ink wraps, and draws, a line's text NFC-normalized.
    const lines = text.split('\n').map(normalizeVisibleNFC);
    let wrappedAt: number | undefined;
    let rows: readonly MouseRowSourceRow[] | undefined;
    return (_cells, { x, y, width, height }) => {
      if (width !== wrappedAt) {
        rows = getWrappedRows(lines, width);
        wrappedAt = width;
      }
      if (rows) collect({ lines, rows, x, y, height });
    };
  }, [collect, text]);
  const drawn = <Text color={color}>{text}</Text>;
  if (!paintCells) return drawn;
  return (
    <Box flexDirection="column" paintCells={paintCells}>
      {drawn}
    </Box>
  );
}
