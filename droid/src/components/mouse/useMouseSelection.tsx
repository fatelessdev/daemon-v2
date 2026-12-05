import { Box, type StyledChar } from 'ink';
import {
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import { logException } from '@factory/logging';

import {
  MOUSE_DOUBLE_CLICK_MS,
  MOUSE_SELECTION_SCROLL_MS,
} from '@/components/mouse/constants';
import {
  MouseCopyRegionKind,
  MouseSelectionEdge,
  MouseSelectionGesture,
  type MouseSelectionAreaKind,
} from '@/components/mouse/enums';
import type {
  MouseCopyNotice,
  MouseCopyRow,
  MouseFrame,
  MouseSelectedRow,
  MouseSelection,
  MouseSelectionArea,
  MouseSelectionAreas,
  MouseSelectionCell,
  MouseSelectionControls,
  MouseSelectionPoint,
  MouseSelectionRowCells,
} from '@/components/mouse/types';
import {
  getFrameRowCells,
  getSelectionCopyNotice,
  getMouseLineSpan,
  getMouseSelectionBackground,
  getMouseSelectionCopyText,
  getMouseSelectionShape,
  getMouseWordSelection,
  isMouseSelectionRuleRow,
  paintMouseSelection,
  readCopiedSelectionRow,
} from '@/components/mouse/utils';
import { useMountEffect } from '@/hooks/useMountEffect';
import { MouseAction } from '@/keyboard/enums';
import type { MouseEvent } from '@/keyboard/types';
import type { TuiCopySurface } from '@/telemetry/enums';
import { recordTuiCopy } from '@/telemetry/tuiDisplayMetrics';
import { copySelectionText } from '@/utils/clipboard';
import { SelectionCopyKind } from '@/utils/enums';
import { getTerminalInfo, isSshSession } from '@/utils/terminalInfo';

// Droid's own selection, which a middle click pastes as a terminal pastes
// its primary selection. The app keeps one, so it outlives the surface it
// was made on.
let lastSelection: string | undefined;

export function getLastSelection(): string | undefined {
  return lastSelection;
}

interface SelectionLatest {
  areas: MouseSelectionAreas;
  /** Whether the surface draws the selection and takes its reports. */
  active: boolean;
  onCopy: (text: string, gesture: MouseSelectionGesture) => void;
}

function getSelectionKey(
  selection: MouseSelection | undefined
): string | undefined {
  if (!selection) return undefined;
  const { area, anchor, focus } = selection;
  const end =
    typeof focus === 'string' ? focus : `${focus.key}:${focus.column}`;
  return `${area}:${anchor.key}:${anchor.column}:${end}`;
}

/**
 * Where an area's rows sit among all its lines: the line on `row` is
 * `keys[base + row]`. Undefined while no row draws a line.
 */
function getAreaBase(area: MouseSelectionArea): number | undefined {
  const first = area.rowKeys.findIndex((key) => key !== undefined);
  const firstKey = area.rowKeys[first];
  if (firstKey === undefined) return undefined;
  const index = area.keys.indexOf(firstKey);
  return index < 0 ? undefined : index - first;
}

/**
 * The row of an area a line is on, out of view above (negative) or below
 * (past its rows) by its place among every line; past the top or bottom,
 * the area's first or last line.
 */
function getAreaCell(
  area: MouseSelectionArea,
  base: number,
  point: MouseSelection['focus']
): MouseSelectionCell | undefined {
  if (point === MouseSelectionEdge.Top) {
    return { row: Math.max(0, -base), column: 0 };
  }
  if (point === MouseSelectionEdge.Bottom) {
    return { row: area.rows - 1, column: area.width - 1 };
  }
  const index = area.keys.indexOf(point.key);
  if (index < 0) return undefined;
  return {
    row: index - base,
    column: Math.min(area.width - 1, point.column),
  };
}

/**
 * The point a report at `row` and `column` of an area selects to: past its
 * top or bottom, the line there; on a row that draws no line (above a
 * short chat), the start of the first that does.
 */
function getAreaPoint(
  area: MouseSelectionArea,
  column: number,
  row: number
): MouseSelection['focus'] {
  if (row < 0) return MouseSelectionEdge.Top;
  let lineRow = row;
  while (lineRow < area.rows && area.rowKeys[lineRow] === undefined) lineRow++;
  const key = area.rowKeys[lineRow];
  if (row >= area.rows || key === undefined) {
    return MouseSelectionEdge.Bottom;
  }
  return {
    key,
    column: lineRow === row ? Math.max(0, Math.min(area.width - 1, column)) : 0,
  };
}

function isBefore(a: MouseSelectionCell, b: MouseSelectionCell): boolean {
  return a.row < b.row || (a.row === b.row && a.column <= b.column);
}

function createSelectionControls(
  latestRef: MutableRefObject<SelectionLatest>,
  // The frame drawn last, which a press and release read their text from.
  frameRef: MutableRefObject<MouseFrame | undefined>
): MouseSelectionControls {
  let selection: MouseSelection | undefined;
  let selectionKey: string | undefined;
  let press:
    | {
        area: MouseSelectionAreaKind;
        anchor: MouseSelectionPoint;
        width: number;
        /** A double or triple click's word or row, which no drag replaced. */
        spanned: boolean;
        /** The screen cell pressed, and whether a drag has been reported. */
        cell: { column: number; row: number };
        dragged: boolean;
        clicks: number;
        /** The pointer's latest report, the press's until a drag's. */
        last: MouseEvent;
        /** The area as the frame drawn last while it is held drew it. */
        drawn?: MouseSelectionArea;
        /**
         * The cells of each line a double click's word covers, which copy
         * as one run, a wrapped URL as a click opens it.
         */
        word?: readonly { key: string; start: number; end: number }[];
      }
    | undefined;
  let lastPress:
    | { column: number; row: number; at: number; count: number }
    | undefined;
  let scroll: { edge: MouseSelectionEdge; timer: NodeJS.Timeout } | undefined;
  // Each line the selection's area drew while a drag made it, so lines it
  // scrolled out of view are still copied.
  const lines = new Map<string, MouseSelectionRowCells>();
  // How a copy reads the selection's lines, kept for each line once read, so
  // the highlight keeps its shape after the release drops the lines.
  let copy:
    | {
        rowCopy: NonNullable<MouseSelectionArea['rowCopy']>;
        lookup: (key: string) => MouseCopyRow | undefined;
        rows: Map<string, MouseCopyRow | undefined>;
      }
    | undefined;
  const listeners = new Set<() => void>();

  const set = (next: MouseSelection | undefined) => {
    selection = next;
    const key = getSelectionKey(next);
    if (key === selectionKey) return;
    selectionKey = key;
    for (const listener of listeners) listener();
  };
  const capture = (area: MouseSelectionArea, drawn: MouseFrame) => {
    let redrawn = false;
    area.rowKeys.forEach((key, row) => {
      if (key === undefined) return;
      const line = getFrameRowCells(
        drawn.cells[drawn.y + area.top + row],
        drawn.x + area.left,
        area.width
      );
      const before = lines.get(key)?.cells;
      redrawn ||=
        before !== undefined &&
        (before.length !== line.cells.length ||
          before.some((cell, column) => cell !== line.cells[column]));
      lines.set(key, line);
    });
    // A line drawn anew, as a streaming reply grows, can change how the
    // lines around it read too (a table's cells, where a paragraph wraps),
    // so every line is read again, from the cells kept of those out of view.
    if (redrawn) copy = undefined;
  };
  // Where the selection runs in its area, while the area is as wide as
  // when it was made.
  const getSpan = (
    area: MouseSelectionArea,
    { anchor, focus, width }: MouseSelection
  ) => {
    const base = getAreaBase(area);
    if (base === undefined || width !== area.width) return undefined;
    const from = getAreaCell(area, base, anchor);
    const to = getAreaCell(area, base, focus);
    if (!from || !to) return undefined;
    return isBefore(from, to)
      ? { base, start: from, end: to }
      : { base, start: to, end: from };
  };
  const getCopyRow = (
    area: MouseSelectionArea,
    key: string
  ): MouseCopyRow | undefined => {
    const { rowCopy } = area;
    if (!rowCopy) return undefined;
    if (copy?.rows.has(key)) return copy.rows.get(key);
    // A line not read yet is read as the latest render lays it out, which
    // knows the rows a reply added since the selection started.
    if (copy?.rowCopy !== rowCopy) {
      copy = {
        rowCopy,
        lookup: rowCopy((lineKey) => lines.get(lineKey)?.cells),
        rows: copy?.rows ?? new Map(),
      };
    }
    const row = copy.lookup(key);
    if (lines.has(key)) copy.rows.set(key, row);
    return row;
  };
  const getShape = (
    area: MouseSelectionArea,
    span: NonNullable<ReturnType<typeof getSpan>>
  ) =>
    getMouseSelectionShape(span.start, span.end, area.width, (row) => {
      const key = area.keys[span.base + row];
      return key === undefined ? undefined : getCopyRow(area, key)?.layout;
    });
  const getText = (area: MouseSelectionArea, current: MouseSelection) => {
    const span = getSpan(area, current);
    if (!span) return '';
    const shape = getShape(area, span);
    const rows: MouseSelectedRow[] = shape.spans.flatMap(
      ({ row, start, end }) => {
        const key = area.keys[span.base + row];
        const line = key === undefined ? undefined : lines.get(key);
        if (key === undefined || !line) return [];
        const { role, layout } = getCopyRow(area, key) ?? {};
        return [
          {
            ...line,
            start,
            end,
            ...(role ? { role } : {}),
            ...(layout ? { layout } : {}),
          },
        ];
      }
    );
    return getMouseSelectionCopyText(
      rows,
      { rejoin: area.rejoins, frame: area.frame },
      shape.table
    );
  };
  const stopScroll = () => {
    if (scroll) clearInterval(scroll.timer);
    scroll = undefined;
  };
  const cancel = () => {
    stopScroll();
    press = undefined;
    lines.clear();
  };
  // A drag held past the top or bottom of an area that scrolls keeps
  // scrolling it, since the terminal reports nothing while the pointer rests.
  const followScroll = (
    area: MouseSelectionArea,
    edge: MouseSelectionEdge | undefined
  ) => {
    if (scroll?.edge === edge) return;
    stopScroll();
    if (edge === undefined || !area.scroll) return;
    const { kind } = area;
    const rows = edge === MouseSelectionEdge.Top ? 1 : -1;
    scroll = {
      edge,
      timer: setInterval(() => {
        const latest = latestRef.current;
        // A drag the surface stopped taking reports for has no release coming.
        if (!latest.active) {
          cancel();
          return;
        }
        latest.areas.get(kind)?.scroll?.(rows);
      }, MOUSE_SELECTION_SCROLL_MS),
    };
  };
  const selectAt = (
    area: MouseSelectionArea,
    anchor: MouseSelectionPoint,
    count: number
  ) => {
    if (frameRef.current) capture(area, frameRef.current);
    const rows = area.rowKeys.map((key) =>
      key === undefined ? [] : (lines.get(key)?.cells ?? [])
    );
    const row = area.rowKeys.indexOf(anchor.key);
    const word =
      count === 2
        ? getMouseWordSelection(rows, row, anchor.column, (index) => {
            const key = area.rowKeys[index];
            return key === undefined
              ? undefined
              : getCopyRow(area, key)?.layout;
          })
        : undefined;
    const line = count === 3 ? getMouseLineSpan(rows[row] ?? []) : undefined;
    const first = word?.[0];
    const last = word?.at(-1);
    const span =
      first && last
        ? {
            start: { row: first.row, column: first.start },
            end: { row: last.row, column: last.end },
          }
        : line && {
            start: { row, column: line.start },
            end: { row, column: line.end },
          };
    const startKey = span && area.rowKeys[span.start.row];
    const endKey = span && area.rowKeys[span.end.row];
    if (!span || startKey === undefined || endKey === undefined) {
      return undefined;
    }
    set({
      area: area.kind,
      anchor: { key: startKey, column: span.start.column },
      focus: { key: endKey, column: span.end.column },
      width: area.width,
    });
    return word?.flatMap(({ row: wordRow, start, end }) => {
      const key = area.rowKeys[wordRow];
      return key === undefined ? [] : [{ key, start, end }];
    });
  };
  const getWordText = (
    area: MouseSelectionArea,
    word: NonNullable<typeof press>['word'] = []
  ) => {
    const rows = word.map(({ key, start, end }) => {
      const { role, layout } = getCopyRow(area, key) ?? {};
      // A row the renderer laid out copies only its text, as a drag's copy
      // reads it, so a frame drawn against a wrapped URL stays out of it.
      return {
        ...(lines.get(key) ?? { cells: [], italic: false }),
        role,
        layout,
        start: Math.max(start, layout?.content ?? start),
        end: Math.min(end, layout?.end ?? end),
      };
    });
    // As a drag's copy does, a word copy leaves out a frame's border, and a
    // rule or separator row: by its layout where the renderer gave one, as
    // a table's dash-only cell is text, else as the copy reads the row.
    const leftOut = rows.some((row) => {
      if (row.layout) {
        return row.layout.kind === MouseCopyRegionKind.Decoration;
      }
      const shown = readCopiedSelectionRow(row, area.frame);
      return !shown || isMouseSelectionRuleRow(shown.cells, row.role);
    });
    if (leftOut) return '';
    return rows
      .map(({ cells, start, end }) => cells.slice(start, end + 1).join(''))
      .join('');
  };
  const stop = () => {
    cancel();
    copy = undefined;
    set(undefined);
  };
  // Selects from the press to where a drag or its release is.
  const dragTo = (
    area: MouseSelectionArea,
    current: NonNullable<typeof press>,
    event: MouseEvent
  ) => {
    const focus = getAreaPoint(
      area,
      event.column - area.left,
      event.row - area.top
    );
    set(
      typeof focus !== 'string' &&
        focus.key === current.anchor.key &&
        focus.column === current.anchor.column
        ? undefined
        : {
            area: current.area,
            anchor: current.anchor,
            focus,
            width: current.width,
          }
    );
    return focus;
  };

  return {
    cancel,
    press: (event) => {
      stop();
      const { areas } = latestRef.current;
      const kind = areas.at(event.column, event.row);
      const area = kind === undefined ? undefined : areas.get(kind);
      const anchor =
        area &&
        getAreaPoint(area, event.column - area.left, event.row - area.top);
      if (!area || anchor === undefined || typeof anchor === 'string') {
        lastPress = undefined;
        return;
      }
      const at = performance.now();
      const count =
        lastPress?.column === event.column &&
        lastPress.row === event.row &&
        at - lastPress.at < MOUSE_DOUBLE_CLICK_MS
          ? (lastPress.count % 3) + 1
          : 1;
      lastPress = { column: event.column, row: event.row, at, count };
      press = {
        area: area.kind,
        anchor,
        width: area.width,
        spanned: count > 1,
        clicks: count,
        cell: { column: event.column, row: event.row },
        dragged: false,
        last: event,
      };
      if (count > 1) press.word = selectAt(area, anchor, count);
    },
    follow: (event) => {
      if (!press) return false;
      const current = press;
      const area = latestRef.current.areas.get(current.area);
      if (event.action === MouseAction.Drag) {
        if (!area) return true;
        current.spanned = false;
        current.dragged = true;
        const focus = dragTo(area, current, event);
        // The pointer goes no higher than the screen's top row, so a drag
        // that comes up onto it scrolls an area starting there, as one past
        // an area's top does; one along it from a press there only selects.
        let edge = typeof focus === 'string' ? focus : undefined;
        if (
          event.row === 0 &&
          area.top === 0 &&
          (current.last.row > 0 || scroll?.edge === MouseSelectionEdge.Top)
        ) {
          edge = MouseSelectionEdge.Top;
        }
        followScroll(area, edge);
        current.last = event;
        return true;
      }
      if (event.action !== MouseAction.Release) return false;
      stopScroll();
      press = undefined;
      // The release can land past the last drag the terminal reported. One in
      // the cell pressed with no drag between is a click, which selects
      // nothing even when the rows scrolled under the held button.
      const clicked =
        !current.dragged &&
        event.column === current.cell.column &&
        event.row === current.cell.row;
      // A later render, such as a held drag's scroll step, may not be drawn
      // yet, so the release selects to the line the pointer was shown over,
      // in the frame drawn last, whose lines the paint kept.
      const shown = current.drawn ?? area;
      if (shown && !current.spanned && !clicked) dragTo(shown, current, event);
      if (!current.drawn && area && frameRef.current) {
        capture(area, frameRef.current);
      }
      let gesture = MouseSelectionGesture.Drag;
      if (current.spanned) {
        gesture =
          current.clicks === 2
            ? MouseSelectionGesture.Word
            : MouseSelectionGesture.Line;
      }
      let text = '';
      if (area && selection && getSpan(area, selection)) {
        // The rows' text keeps the line break inside a word wrapped across a
        // quote's rows, and the border on a tool output's.
        text =
          gesture === MouseSelectionGesture.Word
            ? getWordText(area, current.word)
            : getText(area, selection);
      }
      lines.clear();
      if (text === '') return true;
      lastSelection = text;
      latestRef.current.onCopy(text, gesture);
      return true;
    },
    clear: () => {
      const area = selection && latestRef.current.areas.get(selection.area);
      const shown = Boolean(area && selection && getSpan(area, selection));
      stop();
      return shown;
    },
    paint: (cells: StyledChar[][], box, areas) => {
      const kind = selection?.area ?? press?.area;
      const area = kind === undefined ? undefined : areas.get(kind);
      if (!area) return;
      if (press) {
        capture(area, { cells, x: box.x, y: box.y });
        press.drawn = area;
      }
      // While a held drag scrolls the area under a pointer at rest, the line
      // under it is the one this frame draws there, which a release copies to.
      if (press && scroll) dragTo(area, press, press.last);
      const span = selection && getSpan(area, selection);
      if (!span) return;
      paintMouseSelection(
        cells,
        { x: box.x + area.left, y: box.y + area.top },
        getShape(area, span).spans.filter(
          ({ row }) => row >= 0 && row < area.rows
        ),
        getMouseSelectionBackground()
      );
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getKey: () => selectionKey,
  };
}

/**
 * Text selected by dragging in a screen's panes, highlighted in
 * each frame and copied on release. A selection stays inside the area its
 * press was in, scrolling the chat while a drag is held past its edge; a
 * double click selects a word (a URL or path whole) and a triple click a
 * row. The highlight is painted from a store, so a change of selection
 * redraws only {@link MouseSelectionRedraw}, not the screen around it.
 */
export function useMouseSelection({
  frameRef,
  ...latest
}: SelectionLatest & {
  /** The frame drawn last, kept by the hover's painter. */
  frameRef: MutableRefObject<MouseFrame | undefined>;
}): MouseSelectionControls {
  const latestRef = useRef<SelectionLatest>(latest);
  useLayoutEffect(() => {
    latestRef.current = latest;
  });
  const [controls] = useState(() =>
    createSelectionControls(latestRef, frameRef)
  );
  useMountEffect(() => controls.cancel);
  return controls;
}

/**
 * Shows a copy's notice as feedback, in the form `toFeedback` gives it, and
 * hides it once its time is up, unless other feedback replaced it. Feedback
 * outlives the screen, so the notice goes when it closes.
 */
export function useMouseCopyNotice<Feedback>(
  setFeedback: Dispatch<SetStateAction<Feedback | undefined>>,
  toFeedback: (notice: MouseCopyNotice) => Feedback
): (notice: MouseCopyNotice) => void {
  const [notice] = useState(() => {
    let shown: { feedback: Feedback; timer: NodeJS.Timeout } | undefined;
    let closed = false;
    const hide = () => {
      if (!shown) return;
      clearTimeout(shown.timer);
      const { feedback } = shown;
      shown = undefined;
      setFeedback((current) => (current === feedback ? undefined : current));
    };
    return {
      show: (copyNotice: MouseCopyNotice) => {
        // A copy can settle after the screen closed.
        if (closed) return;
        if (shown) clearTimeout(shown.timer);
        const feedback = toFeedback(copyNotice);
        shown = { feedback, timer: setTimeout(hide, copyNotice.hideAfter) };
        setFeedback(() => feedback);
      },
      close: () => {
        closed = true;
        hide();
      },
    };
  });
  useMountEffect(() => notice.close);
  return notice.show;
}

/** Copies a selection, records the copy, and shows where it went. */
export function copyMouseSelection(
  text: string,
  gesture: MouseSelectionGesture,
  surface: TuiCopySurface,
  showNotice: (notice: MouseCopyNotice) => void
): void {
  void copySelectionText(text)
    .catch((error: unknown) => {
      logException(error, 'Failed to copy a mouse selection');
      return { kind: SelectionCopyKind.Failed as const };
    })
    .then((result) => {
      recordTuiCopy({ result, gesture, surface });
      showNotice(
        getSelectionCopyNotice(result, {
          terminal: getTerminalInfo().name,
          remote: isSshSession(),
        })
      );
    });
}

/**
 * Ink draws a frame only after a commit that changes its tree, and the
 * highlight is painted into frames, so a hidden box is mounted again per
 * selection.
 */
export function MouseSelectionRedraw({
  selection,
}: {
  selection: MouseSelectionControls;
}): ReactNode {
  const key = useSyncExternalStore(selection.subscribe, selection.getKey);
  return <Box key={key ?? ''} display="none" />;
}
