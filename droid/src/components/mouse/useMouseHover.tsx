import { Box, type CellPainter, type StyledChar } from 'ink';
import {
  type MutableRefObject,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import { MOUSE_FRAME_MS } from '@/components/mouse/constants';
import type {
  MouseFrame,
  MouseHover,
  MouseHoverCell,
  MouseHoverControls,
  MouseHoverTarget,
} from '@/components/mouse/types';
import {
  getMouseHoverBackground,
  paintMouseHover,
} from '@/components/mouse/utils';
import { useKeypressProvider } from '@/contexts/KeypressProvider';
import { useMountEffect } from '@/hooks/useMountEffect';
import { holdMouseHoverReporting } from '@/utils/interactiveTerminalState';
import {
  createPointerShapeHover,
  supportsPointerShapes,
} from '@/utils/terminalPointerShape';

/** A frame row's text and styles, which tell when what it draws changes. */
function getDrawnRow(
  row: readonly (StyledChar | undefined)[] | undefined
): string {
  let drawn = '';
  // A row's cells can have holes where nothing was written.
  for (const cell of row ?? []) {
    if (!cell) {
      drawn += ' ';
      continue;
    }
    drawn += cell.value;
    for (const style of cell.styles) drawn += style.code;
  }
  return drawn;
}

/**
 * The target a hovering pointer's click acts on, tinted, and the pointer's
 * shape over it. The tint is painted into each frame from a store, so a
 * change of target redraws only {@link MousePointerHover}, not the
 * surface. Each frame is kept in `frameRef`, which `resolve` reads a cell of.
 */
export function useMouseHover({
  mouseOn,
  shown,
  frameRef,
  resolve,
}: {
  mouseOn: boolean;
  frameRef: MutableRefObject<MouseFrame | undefined>;
  /** The surface draws its targets, so the terminal reports a hovering pointer. */
  shown: boolean;
  resolve: (cell: MouseHoverCell, tint: boolean) => MouseHoverTarget;
}): MouseHoverControls {
  const [pointerHover] = useState(() =>
    mouseOn && supportsPointerShapes()
      ? createPointerShapeHover(MOUSE_FRAME_MS)
      : undefined
  );
  const [store] = useState(() => {
    let hover: MouseHover | undefined;
    const listeners = new Set<() => void>();
    return {
      get: () => hover,
      set: (next: MouseHover | undefined) => {
        if (hover?.key === next?.key) return;
        hover = next;
        for (const listener of listeners) listener();
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  });
  // Hover reports come once per cell; one in the cell before changes nothing.
  const cellRef = useRef<MouseHoverCell>(undefined);
  // A key press or a scroll hides the tint until the pointer moves again.
  const tintHiddenRef = useRef(false);
  // The pointer's row as the last frame drew it, before its tint. A move
  // that changes no tint draws no frame, so a row with no baseline yet is
  // read again on the next frame too.
  const drawnRowRef = useRef<{ row: number; drawn: string }>(undefined);
  // A click can change what the cell under a still pointer acts on without
  // changing what it draws (a shown tab, without colors).
  const clickedRef = useRef(false);
  const focused = useKeypressProvider().isTerminalFocused;
  const latestRef = useRef({ resolve, focused });
  useLayoutEffect(() => {
    latestRef.current = { resolve, focused };
  });

  const sync = useCallback(() => {
    const cell = cellRef.current;
    const tint = !tintHiddenRef.current;
    if (!cell || !latestRef.current.focused || (!tint && !pointerHover)) {
      store.set(undefined);
      return;
    }
    const target = latestRef.current.resolve(cell, tint);
    pointerHover?.update(target.shape);
    store.set(target.hover);
  }, [pointerHover, store]);
  // What a click does on the cell under a still pointer changes as content
  // moves under it (a streamed reply, a click), and the terminal reports
  // nothing until the pointer leaves the cell. The cell is read again once
  // the commit that drew the frame has run its layout effects.
  const resyncQueuedRef = useRef(false);
  const queueResync = useCallback(() => {
    if (resyncQueuedRef.current) return;
    resyncQueuedRef.current = true;
    queueMicrotask(() => {
      resyncQueuedRef.current = false;
      sync();
    });
  }, [sync]);

  const forget = useCallback(() => {
    cellRef.current = undefined;
    drawnRowRef.current = undefined;
    store.set(undefined);
  }, [store]);
  // A terminal that loses focus may not report the pointer leaving, and
  // its first report back can come from anywhere.
  useLayoutEffect(() => {
    if (!focused) forget();
  }, [focused, forget]);

  const paintCells = useMemo(
    (): CellPainter | undefined =>
      shown
        ? (cells, box) => {
            frameRef.current = { cells, x: box.x, y: box.y };
            const cell = cellRef.current;
            if (cell) {
              const drawn = getDrawnRow(cells[box.y + cell.row]);
              const last = drawnRowRef.current;
              if (
                clickedRef.current ||
                !last ||
                last.row !== cell.row ||
                last.drawn !== drawn
              ) {
                clickedRef.current = false;
                queueResync();
              }
              drawnRowRef.current = { row: cell.row, drawn };
            }
            const hover = store.get();
            if (hover) {
              paintMouseHover(cells, box, hover, getMouseHoverBackground());
            }
          }
        : undefined,
    [shown, store, queueResync, frameRef]
  );

  return {
    pointerHover,
    paintCells,
    move: useCallback(
      (next: MouseHoverCell) => {
        const tintWasHidden = tintHiddenRef.current;
        tintHiddenRef.current = false;
        const cell = cellRef.current;
        if (
          !tintWasHidden &&
          cell?.column === next.column &&
          cell.row === next.row
        ) {
          return;
        }
        cellRef.current = next;
        sync();
      },
      [sync]
    ),
    point: useCallback((cell: MouseHoverCell) => {
      cellRef.current = cell;
      clickedRef.current = true;
    }, []),
    hideTint: useCallback(() => {
      tintHiddenRef.current = true;
      store.set(undefined);
    }, [store]),
    forget,
    subscribe: store.subscribe,
    getHoverKey: useCallback(() => store.get()?.key, [store]),
  };
}

/**
 * Mounted while the surface draws its targets, so the terminal reports a
 * hovering pointer only then, and redrawn when the tinted target changes.
 * Leaving them (a frame too small or an open pane) drops the tint and puts
 * the pointer back in its default shape even if it doesn't move.
 */
export function MousePointerHover({
  hover,
}: {
  hover: MouseHoverControls;
}): ReactNode {
  const hoverKey = useSyncExternalStore(hover.subscribe, hover.getHoverKey);
  useMountEffect(() => {
    // A suspend resets the terminal's pointer, and after fg the first report
    // can come from the cell the pointer was in.
    const onSigcont = process.platform !== 'win32';
    if (onSigcont) process.on('SIGCONT', hover.forget);
    const releaseHover = holdMouseHoverReporting();
    return () => {
      if (onSigcont) process.removeListener('SIGCONT', hover.forget);
      releaseHover();
      hover.forget();
      hover.pointerHover?.reset();
    };
  });
  // Ink draws a frame only after a commit that changes its tree, and the tint
  // is painted into frames, so a hidden box is mounted again per target.
  return <Box key={hoverKey ?? ''} display="none" />;
}
