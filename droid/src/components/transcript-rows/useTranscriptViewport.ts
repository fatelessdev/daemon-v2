import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useMemo,
  useRef,
} from 'react';

import type { MouseRowSources } from '@/components/mouse/types';
import { indexLeadChatRows } from '@/components/transcript-rows/rowIndex';
import type {
  LeadChatDrawnRowsHandler,
  LeadChatRow,
  LeadChatRowIndex,
  LeadChatUnit,
  TranscriptFolds,
  TranscriptKeyActions,
  TranscriptView,
  TranscriptViewportPolicy,
} from '@/components/transcript-rows/types';
import { useLeadChatDrawnRows } from '@/components/transcript-rows/useLeadChatDrawnRows';
import {
  buildLeadChatRows,
  followTranscriptNewest,
  getLeadChatClickedFold,
  getLeadChatFoldRows,
  keepLeadChatClickedRow,
  keepTranscriptBottomRow,
  toggleTranscriptFold,
} from '@/components/transcript-rows/utils';
import { NamedKey } from '@/keyboard/enums';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { isKey } from '@/keyboard/keyEventMatcher';
import type { KeyEvent } from '@/keyboard/types';

/**
 * The rows a transcript shows of the units `buildUnits` builds for its
 * folds: those `policy` places `view`'s scroll on in `rows` lines, with
 * `newer` rows below them. A click opens or folds a unit, keeping the row
 * it clicked on its line.
 *
 * Its actions act on the view the ones before them left, so a burst of
 * mouse reports handled before a render each act on the one before, and
 * `isScrolled` answers for the view they left.
 */
export function useTranscriptViewport<Scroll>({
  view,
  setView,
  policy,
  buildUnits,
  width,
  rows,
  settled = true,
  source,
}: {
  view: TranscriptView<Scroll>;
  setView: Dispatch<SetStateAction<TranscriptView<Scroll>>>;
  policy: TranscriptViewportPolicy<Scroll>;
  /** Changes when what the units are built from does. */
  buildUnits: (folds: TranscriptFolds) => LeadChatUnit[];
  width: number;
  rows: number;
  /**
   * False while the rows pass through a state the scroll outlasts, such as
   * `rows` a guess the layout has yet to measure, or the units hidden.
   */
  settled?: boolean;
  /** The transcript the units are built from, which a click's anchor holds for. */
  source: unknown;
}): {
  rows: LeadChatRow[];
  /** The lines `rows` are laid in. */
  lines: number;
  /** Scrolled back from the newest rows. */
  scrolled: boolean;
  /** Whether the view the actions since the last render left is scrolled back. */
  isScrolled: () => boolean;
  /**
   * Queues a change of the view, acting on the one the actions since the
   * last render left; the caller's own changes go through it, so those
   * after them act on what they left.
   */
  update: (
    next: (current: TranscriptView<Scroll>) => TranscriptView<Scroll>
  ) => void;
  /** The oldest row is among `rows`. */
  atOldest: boolean;
  newer: number;
  reportDrawnRows: LeadChatDrawnRowsHandler;
  /** Where the shown units record the lines they last drew. */
  rowSources: MouseRowSources;
  /** Every row under `folds`, built only as read. */
  getIndex: (folds: TranscriptFolds) => LeadChatRowIndex;
  /** Moves `delta` rows back (negative: forward). */
  scroll: (delta: number) => void;
  /** Moves to the oldest row, kept on the top line as rows are drawn. */
  scrollToOldest: () => void;
  followNewest: () => void;
  /**
   * Changes the folds to what `change` makes of them, such as a Ctrl+O
   * opening a level more, keeping the row on the bottom line on its line.
   */
  refold: (change: (folds: TranscriptFolds) => TranscriptFolds) => void;
  /**
   * Puts the row `find` picks, from every row and the top row shown, on the
   * top line; where it picks null the transcript follows the newest rows,
   * and where it picks none it stays put.
   */
  jumpTo: (
    find: (index: LeadChatRowIndex, top: number) => string | null | undefined
  ) => void;
  /** Acts on a click on transcript line `line`; false where it clicks nothing. */
  click: (line: number) => boolean;
  /**
   * What a click on `line` acts on, which a hovering pointer tints: the
   * newer-lines notice, or the lines of a fold (none where it clicks nothing).
   */
  getClickLines: (line: number) => 'newer' | number[];
  /** A click on `line` is on an open call's call rows, where a link drawn there opens instead. */
  linksWinAt: (line: number) => boolean;
  /** The unit a click on `line` opens or folds. */
  getClickId: (line: number) => string | undefined;
  /** What a click on `line` acts on, by value: the same until other rows scroll under it. */
  getClickKey: (line: number) => string | undefined;
} {
  // Actions read the rows of folds no render has indexed yet, as a burst of
  // them can; the render after an action reuses the units it built.
  const indexRef = useRef<{
    folds: TranscriptFolds;
    buildUnits: typeof buildUnits;
    units: LeadChatUnit[];
    rowsOf: (unit: LeadChatUnit) => number;
    index: LeadChatRowIndex;
  }>(undefined);
  // The action that changed the folds already built their units.
  const units = useMemo(() => {
    const cached = indexRef.current;
    return cached?.folds === view.folds && cached.buildUnits === buildUnits
      ? cached.units
      : buildUnits(view.folds);
  }, [buildUnits, view.folds]);
  const { reportDrawnRows, rowsOf, rowSources } = useLeadChatDrawnRows(width);
  const following = view.scroll === null;
  // Following, only the newest whole units that fill the rows are built;
  // scrolled back, every row is indexed and only those shown are built.
  const built = useMemo(
    () =>
      following ? buildLeadChatRows({ units, rowsOf, maxRows: rows }) : [],
    [units, rowsOf, following, rows]
  );
  const builtKeys = useMemo(() => built.map((row) => row.key), [built]);
  const getIndex = (folds: TranscriptFolds): LeadChatRowIndex => {
    const cached = indexRef.current;
    if (
      cached?.folds === folds &&
      cached.buildUnits === buildUnits &&
      cached.rowsOf === rowsOf
    ) {
      return cached.index;
    }
    const foldUnits = folds === view.folds ? units : buildUnits(folds);
    const index = indexLeadChatRows({ units: foldUnits, rowsOf });
    indexRef.current = { folds, buildUnits, units: foldUnits, rowsOf, index };
    return index;
  };
  /**
   * The rows `current` shows, within the rows a click on them reads: those
   * and the row below the last, which says whether the last ends its unit.
   */
  const getShown = (current: TranscriptView<Scroll>) => {
    // Following, the newest whole units built hold all of them.
    if (following && current.scroll === null && current.folds === view.folds) {
      const window = policy.getWindow(builtKeys, rows, null);
      return {
        index: undefined,
        window,
        scrolled: false,
        clickRows: built,
        clickWindow: window,
      };
    }
    const index = getIndex(current.folds);
    const window = policy.getWindow(index, rows, current.scroll);
    return {
      index,
      window,
      scrolled: window.end < index.length,
      clickRows: index.slice(window.start, window.end + 1),
      clickWindow: { start: 0, end: window.end - window.start },
    };
  };
  const visible = getShown(view);
  const keyOf = (kept: Scroll | null) =>
    kept === null ? undefined : policy.keyOf(kept);
  /**
   * The scroll that puts row `key` on line `line`, or on the last of the
   * lines a scroll back leaves the rows where the newer-lines notice takes
   * that line.
   */
  const placeRow = (
    keys: LeadChatRowIndex,
    key: string,
    line: number,
    scroll: Scroll | null
  ) => {
    const placed = policy.scrollToRow(keys, rows, key, line, scroll);
    const { lines } = policy.getWindow(keys, rows, placed);
    return line < lines
      ? placed
      : policy.scrollToRow(keys, rows, key, Math.max(0, lines - 1), scroll);
  };
  const { anchor } = view;
  // Scrolled to rows that now reach the newest, such as after the pinned
  // rows shrank, it follows them again. Not while unsettled: a kept scroll
  // near the newest rows fits only the rows the pinned rows leave, and a
  // scroll back is lost to units that are hidden for a moment.
  // Rows are estimates until they are drawn, so the row a click or a jump
  // to the oldest placed is put back on its line as they change, once the
  // rows are settled, also where the estimates fit and it follows the
  // newest rows for now.
  // Following, a resize lets the newest rows keep their lines instead.
  // Scrolled back, a resize keeps the row on its line, unless the rows from
  // it would then reach the newest, also where every row fits: it parks the
  // row and follows the newest rows, and each later resize puts the row
  // back where it fits. A new message or a scroll while parked lets go of
  // it.
  const resized = anchor && (anchor.rows !== rows || anchor.width !== width);
  if (!following && !visible.scrolled && settled && !resized) {
    setView({ ...view, scroll: null });
  } else if (
    anchor &&
    (anchor.source !== source || (following && resized && !anchor.parked))
  ) {
    setView({ scroll: view.scroll, folds: view.folds });
  } else if (anchor && settled && (resized || !anchor.parked)) {
    const scroll = placeRow(
      getIndex(view.folds),
      anchor.rowKey,
      anchor.line,
      view.scroll
    );
    if (resized) {
      setView(
        scroll === null
          ? {
              ...view,
              scroll: null,
              anchor: { ...anchor, rows, width, parked: true },
            }
          : {
              ...view,
              scroll,
              anchor: { ...anchor, rows, width, parked: false },
            }
      );
    } else if (keyOf(scroll) !== keyOf(view.scroll)) {
      setView({ ...view, scroll });
    }
  }
  /** What a click on `line` hits: the newer-lines notice, a fold, or nothing. */
  const getClickTarget = (current: TranscriptView<Scroll>, line: number) => {
    const shown = getShown(current);
    const { window } = shown;
    // The newer-lines notice, on the line under the rows while scrolled back.
    if (shown.scrolled && line === window.lines) {
      return { hit: 'newer' as const, shown };
    }
    return {
      hit: getLeadChatClickedFold(
        shown.clickRows,
        shown.clickWindow,
        window.lines,
        line,
        rowsOf
      ),
      shown,
    };
  };
  // The view the actions since the last render left. React's queue holds
  // the truth: where it moved past that view, as with the render's own
  // corrections, an action acts on what it holds instead.
  const drawnRef = useRef(view);
  const queuedRef = useRef<{
    drawn: TranscriptView<Scroll>;
    view: TranscriptView<Scroll>;
  }>(undefined);
  // A render drawing another view has taken in what was queued. Forgetting
  // it then keeps a view object drawn again later, such as a reopened tab's
  // empty view, from bringing back what was queued on it before.
  if (drawnRef.current !== view) queuedRef.current = undefined;
  drawnRef.current = view;
  const getQueued = () =>
    queuedRef.current?.drawn === drawnRef.current
      ? queuedRef.current.view
      : drawnRef.current;
  const update = useCallback(
    (next: (current: TranscriptView<Scroll>) => TranscriptView<Scroll>) => {
      const drawn = drawnRef.current;
      const base =
        queuedRef.current?.drawn === drawn ? queuedRef.current.view : drawn;
      const queued = next(base);
      queuedRef.current = { drawn, view: queued };
      setView((current) => (current === base ? queued : next(current)));
    },
    [setView]
  );
  const followNewest = useCallback(() => {
    update(followTranscriptNewest);
  }, [update]);
  const getClicked = (
    current: TranscriptView<Scroll>,
    { hit, shown }: ReturnType<typeof getClickTarget>
  ): TranscriptView<Scroll> => {
    if (hit === 'newer') return followTranscriptNewest(current);
    if (!hit) return current;
    const folds = toggleTranscriptFold(current.folds, hit.id, hit.open);
    const after = getIndex(folds);
    const kept = keepLeadChatClickedRow(
      shown.index ?? builtKeys,
      after,
      hit.anchorKey,
      hit.windowRow
    );
    if (!kept) return { folds, scroll: null };
    return {
      folds,
      scroll: placeRow(after, kept.key, kept.line, current.scroll),
      anchor: { rowKey: kept.key, line: kept.line, source, rows, width },
    };
  };

  // Whether each fold the clicks since the last render toggled is open now,
  // while no render has drawn them. That is kept rather than read from the
  // view, where a fold another click opened can have pushed it out of sight.
  const clickedRef = useRef<{
    drawn: TranscriptView<Scroll>;
    open: ReadonlyMap<string, boolean>;
  }>(undefined);

  const { window, clickRows, clickWindow } = visible;
  return {
    rows: clickRows.slice(clickWindow.start, clickWindow.end),
    lines: window.lines,
    scrolled: visible.scrolled,
    isScrolled: () => getShown(getQueued()).scrolled,
    update,
    // Following, the rows built start at the oldest only where every unit fits.
    atOldest:
      window.start === 0 &&
      (visible.index !== undefined || built[0]?.unit === units[0]),
    newer: visible.index ? visible.index.length - window.end : 0,
    reportDrawnRows,
    rowSources,
    getIndex,
    scroll: (delta) => {
      if (delta === 0) return;
      update((current) => {
        const scroll = policy.scroll(
          getIndex(current.folds),
          rows,
          current.scroll,
          delta
        );
        return scroll === current.scroll && !current.anchor
          ? current
          : { scroll, folds: current.folds };
      });
    },
    scrollToOldest: () => {
      update((current) => {
        const index = getIndex(current.folds);
        const rowKey = index.at(0);
        if (rowKey === undefined) return current;
        return {
          folds: current.folds,
          scroll: policy.scrollToRow(index, rows, rowKey, 0, current.scroll),
          anchor: { rowKey, line: 0, source, rows, width },
        };
      });
    },
    followNewest,
    refold: (change) => {
      update((current) => {
        const folds = change(current.folds);
        const before = getIndex(current.folds);
        // A hidden chat has no rows to keep one of, so it keeps its scroll.
        if (before.length === 0) return { folds, scroll: current.scroll };
        return {
          folds,
          scroll: keepTranscriptBottomRow(
            policy,
            before,
            getIndex(folds),
            rows,
            current.scroll
          ),
        };
      });
    },
    jumpTo: (find) => {
      update((current) => {
        const index = getIndex(current.folds);
        const { start } = policy.getWindow(index, rows, current.scroll);
        const key = find(index, start);
        if (key === undefined) return current;
        if (key === null) return followTranscriptNewest(current);
        return {
          folds: current.folds,
          scroll: policy.scrollToRow(index, rows, key, 0, current.scroll),
          anchor: { rowKey: key, line: 0, source, rows, width },
        };
      });
    },
    click: (line) => {
      // What it acts on is read from the view drawn, which the press is on,
      // not one a report queued since has scrolled. After a click since,
      // whether it opens or folds is read from the view that click left, so
      // a second click on a call it opened folds it back.
      const target = getClickTarget(view, line);
      const { hit } = target;
      if (!hit) return false;
      let queued = target;
      if (hit !== 'newer') {
        const open =
          clickedRef.current?.drawn === view
            ? clickedRef.current.open
            : new Map<string, boolean>();
        const wasOpen = open.get(hit.id) ?? hit.open;
        queued = { ...target, hit: { ...hit, open: wasOpen } };
        clickedRef.current = {
          drawn: view,
          open: new Map(open).set(hit.id, !wasOpen),
        };
      }
      update((current) => getClicked(current, queued));
      return true;
    },
    getClickId: (line) => {
      const { hit } = getClickTarget(view, line);
      return typeof hit === 'object' ? hit?.id : undefined;
    },
    getClickLines: (line) => {
      const { hit, shown } = getClickTarget(view, line);
      if (hit === 'newer') return hit;
      if (!hit) return [];
      return getLeadChatFoldRows(
        shown.clickRows,
        shown.clickWindow,
        shown.window.lines,
        hit.id,
        rowsOf
      );
    },
    linksWinAt: (line) => {
      const { hit } = getClickTarget(view, line);
      return typeof hit === 'object' && hit.linksWin === true;
    },
    getClickKey: (line) => {
      const { hit } = getClickTarget(view, line);
      if (hit === 'newer') return hit;
      return hit ? `${hit.id}:${hit.open}` : undefined;
    },
  };
}

/**
 * The transcript keymap the fullscreen chat and Workstream Control share:
 * Alt+↑/↓ move one row, PgUp/PgDn move `page` rows, Alt+PgUp/PgDn jump
 * between user messages, Alt+Shift+↑/↓ and Ctrl+Home/End reach either end,
 * and End follows the newest. While `scrolledBack`, Shift+↓ follows the
 * newest too, since iTerm2 sends it for Option+Shift+↓, as does a terminal
 * that sends Option as an ESC prefix. Ctrl+Home/End, with or without Shift,
 * go to the text field `ctrlHomeEndTaken` says has them, End without Ctrl to
 * one `endTaken` says holds text, and Shift+↓ to whatever `shiftDownTaken`
 * says has it, by default `endTaken`'s field. Each is asked as its key
 * arrives, so a scroll or a draft earlier in the same burst counts.
 */
export function handleTranscriptKey(
  event: KeyEvent,
  actions: TranscriptKeyActions,
  {
    page,
    scrolledBack,
    ctrlHomeEndTaken,
    endTaken,
    shiftDownTaken = endTaken,
  }: {
    page: number;
    scrolledBack: () => boolean;
    ctrlHomeEndTaken: () => boolean;
    endTaken: () => boolean;
    shiftDownTaken?: () => boolean;
  }
): boolean {
  if (matchKeyboardChord(event, 'transcript-jump-newest')) {
    actions.followNewest();
    return true;
  }
  if (matchKeyboardChord(event, 'transcript-jump-oldest')) {
    actions.scrollToOldest();
    return true;
  }
  if (matchKeyboardChord(event, 'transcript-page-scroll-up')) {
    actions.jumpUserMessage(false);
    return true;
  }
  if (matchKeyboardChord(event, 'transcript-page-scroll-down')) {
    actions.jumpUserMessage(true);
    return true;
  }
  if (matchKeyboardChord(event, 'alt-arrow-up')) {
    actions.scroll(1);
    return true;
  }
  if (matchKeyboardChord(event, 'alt-arrow-down')) {
    actions.scroll(-1);
    return true;
  }
  if (isKey(event, NamedKey.PageUp)) {
    actions.scroll(page);
    return true;
  }
  if (isKey(event, NamedKey.PageDown)) {
    actions.scroll(-page);
    return true;
  }
  const home = isKey(event, NamedKey.Home, { ctrl: true });
  if (home || isKey(event, NamedKey.End, { ctrl: true })) {
    if (ctrlHomeEndTaken()) return false;
    if (home) actions.scrollToOldest();
    else actions.followNewest();
    return true;
  }
  if (isKey(event, NamedKey.End, { ctrl: false })) {
    if (endTaken()) return false;
    actions.followNewest();
    return true;
  }
  const shiftDown = isKey(event, NamedKey.DownArrow, {
    ctrl: false,
    altFamily: false,
    shift: true,
  });
  // A draft keeps it, since the composer moves its caret down on it.
  if (!shiftDown || !scrolledBack() || shiftDownTaken()) return false;
  actions.followNewest();
  return true;
}
