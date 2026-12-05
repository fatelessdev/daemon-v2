import { MessageRole } from '@factory/droid-sdk-core/protocol/sessionV2';
import { isSessionTurnUserMessage } from '@factory/utils/session';

import {
  TranscriptHistoryDirection,
  TranscriptHistoryEffect,
  TranscriptHistoryStepUnit,
} from '@/utils/enums';
import type {
  TranscriptHistoryDaemonPage,
  TranscriptHistoryPendingStep,
  TranscriptHistoryTransition,
  TranscriptHistoryWindow,
} from '@/utils/types';

import type { DaemonGetSessionMessagesResult } from '@factory/droid-sdk-core/protocol/daemon';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * Daemon pages rendered at once; more while the viewport spans them or until
 * a newly mounted page is measured.
 */
const TRANSCRIPT_HISTORY_WINDOW_PAGES = 2;

/**
 * A page this long with no user message starts at an assistant message
 * instead, so one long turn does not render as a single page.
 */
const TRANSCRIPT_HISTORY_MAX_TURN_PAGE_MESSAGES = 100;

/**
 * Bounds every page. Only a single tool batch whose hooks and results
 * outnumber this has no start inside it, so its page starts at its oldest
 * loaded record, apart from the call that issued it.
 */
const TRANSCRIPT_HISTORY_MAX_PAGE_MESSAGES = 1000;

/**
 * Where a page may start: its oldest user message, or, for a long turn, its
 * oldest assistant message. Tool hooks and results follow their call, so
 * neither start separates them from it; a longer page is read rather than
 * starting between them.
 */
function findTranscriptHistoryPageStart(
  messages: FactoryDroidMessage[]
): number | undefined {
  const prompt = messages.findIndex(isSessionTurnUserMessage);
  if (prompt !== -1) return prompt;
  if (messages.length < TRANSCRIPT_HISTORY_MAX_TURN_PAGE_MESSAGES) {
    return undefined;
  }
  const assistant = messages.findIndex(
    (message) => message.role === MessageRole.Assistant
  );
  if (assistant !== -1) return assistant;
  return messages.length < TRANSCRIPT_HISTORY_MAX_PAGE_MESSAGES ? undefined : 0;
}

/**
 * Reads the history page that ends at `cursor` (the newest page without
 * one), continuing through older daemon pages until it has a start. Records
 * before that start open the next older page, whose cursor is the start.
 */
export async function loadTranscriptHistoryPage(
  request: { index: number; cursor: string | undefined },
  fetchMessages: (
    cursor: string | undefined
  ) => Promise<DaemonGetSessionMessagesResult>
): Promise<TranscriptHistoryDaemonPage> {
  const chunks: FactoryDroidMessage[][] = [];
  let { cursor } = request;
  for (;;) {
    const result = await fetchMessages(cursor);
    chunks.unshift(result.messages.toReversed());
    const messages = chunks.flat();
    if (!result.hasMore || result.nextCursor === undefined) {
      return { index: request.index, messages, hasMore: false };
    }
    const start = findTranscriptHistoryPageStart(messages);
    if (start !== undefined) {
      return {
        index: request.index,
        messages: messages.slice(start),
        hasMore: true,
        nextCursor: messages[start]?.id,
      };
    }
    cursor = result.nextCursor;
  }
}

/**
 * Opening with a user-turn step moves to the newest user message above the
 * live rows once the first page is measured.
 */
export function createTranscriptHistoryWindow(
  newestPage: TranscriptHistoryDaemonPage,
  openingUnit: TranscriptHistoryStepUnit = TranscriptHistoryStepUnit.Page
): TranscriptHistoryWindow {
  return {
    cursors: [undefined, newestPage.nextCursor],
    firstPageIndex: 0,
    pages: [newestPage],
    pageHeights: {},
    userTurnRows: {},
    messageRows: {},
    rowsFromEnd: 0,
    olderStepStarts: [],
    pendingStep:
      openingUnit === TranscriptHistoryStepUnit.UserTurn
        ? {
            direction: TranscriptHistoryDirection.Older,
            unit: TranscriptHistoryStepUnit.UserTurn,
            start: 0,
          }
        : undefined,
  };
}

export function getTranscriptHistoryPageNumber(
  window: TranscriptHistoryWindow
): number {
  return window.olderStepStarts.length + 1;
}

type WindowSpan = Pick<
  TranscriptHistoryWindow,
  'firstPageIndex' | 'pages' | 'pageHeights'
>;

function getWindowBottom(window: WindowSpan): number {
  let rows = 0;
  for (let index = 0; index < window.firstPageIndex; index++) {
    rows += window.pageHeights[index] ?? 0;
  }
  return rows;
}

function getWindowTop(window: WindowSpan): number | undefined {
  let rows = getWindowBottom(window);
  for (const page of window.pages) {
    const height = window.pageHeights[page.index];
    if (height === undefined) return undefined;
    rows += height;
  }
  return rows;
}

/** Rows below daemon page `index`, once every newer page is measured. */
function getPageBottom(
  pageHeights: Record<number, number>,
  index: number
): number | undefined {
  let rows = 0;
  for (let newer = 0; newer < index; newer++) {
    const height = pageHeights[newer];
    if (height === undefined) return undefined;
    rows += height;
  }
  return rows;
}

/** Measured user-message bottoms, in rows above the newest row, ascending. */
function getUserTurnPositions(window: TranscriptHistoryWindow): number[] {
  const positions: number[] = [];
  for (const [index, rows] of Object.entries(window.userTurnRows)) {
    const bottom = getPageBottom(window.pageHeights, Number(index));
    if (bottom === undefined) continue;
    for (const row of rows) positions.push(bottom + row);
  }
  return positions.toSorted((a, b) => a - b);
}

/** Whether the session has history older than the window's loaded pages. */
export function hasOlderTranscriptHistoryPages(
  window: TranscriptHistoryWindow
): boolean {
  return (
    window.prefetched !== undefined || (window.pages.at(-1)?.hasMore ?? false)
  );
}

/**
 * The rendered viewport's bottom, in rows above the newest transcript row. At
 * the start of history a viewport taller than the rows above `rowsFromEnd`
 * shows the first rows instead; `rowsFromEnd` itself is kept, so a viewport
 * that shrinks again returns to it.
 */
function getViewportBottom(
  window: TranscriptHistoryWindow,
  maxRows: number
): number {
  const top = getWindowTop(window);
  if (top === undefined || hasOlderTranscriptHistoryPages(window))
    return window.rowsFromEnd;
  return Math.min(
    window.rowsFromEnd,
    Math.max(getWindowBottom(window), top - maxRows)
  );
}

/**
 * Drops window pages the viewport no longer touches, beyond the budget.
 *
 * Pages are only dropped once every rendered page is measured, so a trim
 * never lands in the commit that mounts a page: Yoga can corrupt its WASM
 * heap when a large subtree is torn down and rebuilt in the same commit.
 */
export function trimTranscriptHistoryWindow(
  window: TranscriptHistoryWindow,
  maxRows: number
): TranscriptHistoryWindow {
  if (getWindowTop(window) === undefined) return window;
  const { pageHeights } = window;
  const rowsFromEnd = getViewportBottom(window, maxRows);
  const span: WindowSpan = {
    firstPageIndex: window.firstPageIndex,
    pages: window.pages,
    pageHeights,
  };
  let { prefetched, retainedNewestPage } = window;
  while (span.pages.length > TRANSCRIPT_HISTORY_WINDOW_PAGES) {
    const newest = span.pages[0];
    const newestHeight = newest ? pageHeights[newest.index] : undefined;
    if (
      newest &&
      newestHeight !== undefined &&
      rowsFromEnd >= getWindowBottom(span) + newestHeight
    ) {
      if (newest.index === 0) retainedNewestPage = newest;
      span.pages = span.pages.slice(1);
      span.firstPageIndex += 1;
      continue;
    }
    const oldest = span.pages.at(-1);
    const top = getWindowTop(span);
    const oldestHeight = oldest ? pageHeights[oldest.index] : undefined;
    if (
      oldest &&
      top !== undefined &&
      oldestHeight !== undefined &&
      rowsFromEnd + maxRows <= top - oldestHeight
    ) {
      // The dropped page is adjacent to the window again, so keep it as the
      // prefetched page instead of fetching it a second time.
      span.pages = span.pages.slice(0, -1);
      prefetched = oldest;
      continue;
    }
    break;
  }
  if (span.pages === window.pages) return window;
  return {
    ...window,
    firstPageIndex: span.firstPageIndex,
    pages: span.pages,
    prefetched,
    retainedNewestPage,
  };
}

function stepOlder(
  window: TranscriptHistoryWindow,
  maxRows: number
): TranscriptHistoryTransition {
  const top = getWindowTop(window);
  if (top === undefined)
    return { window, effect: TranscriptHistoryEffect.None };

  const target = window.rowsFromEnd + maxRows;
  const olderStepStarts = [...window.olderStepStarts, window.rowsFromEnd];
  if (target + maxRows <= top) {
    return {
      window: { ...window, rowsFromEnd: target, olderStepStarts },
      effect: TranscriptHistoryEffect.Moved,
    };
  }

  if (window.prefetched) {
    return {
      window: {
        ...window,
        pages: [...window.pages, window.prefetched],
        prefetched: undefined,
        rowsFromEnd: target,
        olderStepStarts,
      },
      effect: TranscriptHistoryEffect.Moved,
    };
  }

  if (hasOlderTranscriptHistoryPages(window)) {
    return {
      window: {
        ...window,
        pendingStep: {
          direction: TranscriptHistoryDirection.Older,
          unit: TranscriptHistoryStepUnit.Page,
          start: window.rowsFromEnd,
        },
      },
      effect: TranscriptHistoryEffect.Wait,
    };
  }

  // The start of history: show its first rows as a full final page.
  const startOfHistory = Math.max(getWindowBottom(window), top - maxRows);
  if (startOfHistory <= window.rowsFromEnd)
    return { window, effect: TranscriptHistoryEffect.None };
  return {
    window: { ...window, rowsFromEnd: startOfHistory, olderStepStarts },
    effect: TranscriptHistoryEffect.Moved,
  };
}

/** Keeps only the older-step starts below the viewport. */
function olderStepStartsBelow(
  olderStepStarts: number[],
  rowsFromEnd: number
): number[] {
  const kept = olderStepStarts.filter((start) => start < rowsFromEnd);
  return kept.length === olderStepStarts.length ? olderStepStarts : kept;
}

function moveNewer(
  window: TranscriptHistoryWindow,
  maxRows: number
): Pick<TranscriptHistoryWindow, 'rowsFromEnd' | 'olderStepStarts'> {
  const previousStart = window.olderStepStarts.at(-1) ?? 0;
  // A viewport resized smaller since that step must not skip rows on the
  // way back.
  const rowsFromEnd = Math.max(previousStart, window.rowsFromEnd - maxRows, 0);
  return {
    rowsFromEnd,
    olderStepStarts: olderStepStartsBelow(window.olderStepStarts, rowsFromEnd),
  };
}

function insertNewerPage(
  window: TranscriptHistoryWindow,
  page: TranscriptHistoryDaemonPage
): TranscriptHistoryWindow {
  return {
    ...window,
    pages: [page, ...window.pages],
    firstPageIndex: page.index,
    retainedNewestPage:
      page.index === 0 ? undefined : window.retainedNewestPage,
  };
}

/** Mounts the page just below the window and completes the newer step. */
function restoreNewerPage(
  window: TranscriptHistoryWindow,
  page: TranscriptHistoryDaemonPage,
  maxRows: number
): TranscriptHistoryWindow {
  return {
    ...insertNewerPage(window, page),
    ...moveNewer(window, maxRows),
    pendingStep: undefined,
  };
}

function stepNewer(
  window: TranscriptHistoryWindow,
  maxRows: number
): TranscriptHistoryTransition {
  if (window.rowsFromEnd <= 0 && window.firstPageIndex === 0) {
    return { window, effect: TranscriptHistoryEffect.Exit };
  }

  const moved = moveNewer(window, maxRows);
  if (
    moved.rowsFromEnd < getWindowBottom(window) &&
    window.firstPageIndex > 0
  ) {
    const index = window.firstPageIndex - 1;
    if (index === 0 && window.retainedNewestPage) {
      return {
        window: restoreNewerPage(window, window.retainedNewestPage, maxRows),
        effect: TranscriptHistoryEffect.Moved,
      };
    }
    return {
      window: {
        ...window,
        pendingStep: {
          direction: TranscriptHistoryDirection.Newer,
          unit: TranscriptHistoryStepUnit.Page,
          start: window.rowsFromEnd,
        },
      },
      effect: TranscriptHistoryEffect.Wait,
      fetch: { index, cursor: window.cursors[index] },
    };
  }
  return {
    window: { ...window, ...moved },
    effect: TranscriptHistoryEffect.Moved,
  };
}

function finishOlderUserTurn(
  window: TranscriptHistoryWindow,
  rowsFromEnd: number,
  start: number
): TranscriptHistoryTransition {
  if (rowsFromEnd <= start) {
    return {
      window: { ...window, pendingStep: undefined },
      effect: TranscriptHistoryEffect.None,
    };
  }
  return {
    window: {
      ...window,
      rowsFromEnd,
      olderStepStarts: [...window.olderStepStarts, start],
      pendingStep: undefined,
    },
    effect: TranscriptHistoryEffect.Moved,
  };
}

/**
 * Moves the viewport's bottom to the next older user message's last row.
 * Until a measured page holds one, the viewport follows the window top so
 * trimming never drops the page the step is waiting to build on.
 */
function stepOlderUserTurn(
  window: TranscriptHistoryWindow,
  maxRows: number,
  start: number
): TranscriptHistoryTransition {
  const pendingStep: TranscriptHistoryPendingStep = {
    direction: TranscriptHistoryDirection.Older,
    unit: TranscriptHistoryStepUnit.UserTurn,
    start,
  };
  const top = getWindowTop(window);
  if (top === undefined) {
    return {
      window: { ...window, pendingStep },
      effect: TranscriptHistoryEffect.Wait,
    };
  }
  const target = getUserTurnPositions(window).find(
    (position) => position > start
  );
  if (target !== undefined && target + maxRows <= top) {
    return finishOlderUserTurn(window, target, start);
  }
  const windowTopRows = Math.max(window.rowsFromEnd, top - maxRows);
  if (window.prefetched) {
    // Mounting clears `prefetched`, so this recurses at most once.
    return stepOlderUserTurn(
      {
        ...window,
        pages: [...window.pages, window.prefetched],
        prefetched: undefined,
        rowsFromEnd: windowTopRows,
      },
      maxRows,
      start
    );
  }
  if (hasOlderTranscriptHistoryPages(window)) {
    return {
      window: { ...window, rowsFromEnd: windowTopRows, pendingStep },
      effect: TranscriptHistoryEffect.Wait,
    };
  }
  // The start of history: a user message in its first rows is shown on a
  // full final page.
  const startOfHistory = Math.max(getWindowBottom(window), top - maxRows);
  return finishOlderUserTurn(
    window,
    target === undefined
      ? window.rowsFromEnd
      : Math.max(window.rowsFromEnd, Math.min(target, startOfHistory)),
    start
  );
}

/**
 * Moves the viewport's bottom to the next newer user message's last row, or
 * returns to live chat when none is newer.
 */
function stepNewerUserTurn(
  window: TranscriptHistoryWindow,
  start: number
): TranscriptHistoryTransition {
  const target = getUserTurnPositions(window).findLast(
    (position) => position < start
  );
  if (target === undefined) {
    return { window, effect: TranscriptHistoryEffect.Exit };
  }
  let next = window;
  for (;;) {
    const bottom = getWindowBottom(next);
    if (target >= bottom || next.firstPageIndex === 0) {
      return {
        window: {
          ...next,
          rowsFromEnd: target,
          olderStepStarts: olderStepStartsBelow(next.olderStepStarts, target),
          pendingStep: undefined,
        },
        effect: TranscriptHistoryEffect.Moved,
      };
    }
    const index = next.firstPageIndex - 1;
    if (index === 0 && next.retainedNewestPage) {
      next = insertNewerPage(next, next.retainedNewestPage);
      continue;
    }
    // Rest on the window bottom so trimming keeps the page the fetched one
    // attaches to.
    return {
      window: {
        ...next,
        rowsFromEnd: bottom,
        pendingStep: {
          direction: TranscriptHistoryDirection.Newer,
          unit: TranscriptHistoryStepUnit.UserTurn,
          start,
        },
      },
      effect: TranscriptHistoryEffect.Wait,
      fetch: { index, cursor: next.cursors[index] },
    };
  }
}

export function stepTranscriptHistoryWindow(
  window: TranscriptHistoryWindow,
  direction: TranscriptHistoryDirection,
  maxRows: number,
  unit: TranscriptHistoryStepUnit = TranscriptHistoryStepUnit.Page
): TranscriptHistoryTransition {
  if (window.pendingStep)
    return { window, effect: TranscriptHistoryEffect.None };
  if (unit === TranscriptHistoryStepUnit.UserTurn) {
    return direction === TranscriptHistoryDirection.Older
      ? stepOlderUserTurn(window, maxRows, window.rowsFromEnd)
      : stepNewerUserTurn(window, window.rowsFromEnd);
  }
  return direction === TranscriptHistoryDirection.Older
    ? stepOlder(window, maxRows)
    : stepNewer(window, maxRows);
}

/** The next older page to fetch ahead of need, if any. */
export function getTranscriptHistoryPrefetch(
  window: TranscriptHistoryWindow
): { index: number; cursor: string } | undefined {
  if (window.prefetched) return undefined;
  const oldest = window.pages.at(-1);
  if (!oldest?.hasMore) return undefined;
  const index = oldest.index + 1;
  const cursor = window.cursors[index];
  return cursor === undefined ? undefined : { index, cursor };
}

export function applyTranscriptHistoryPage(
  window: TranscriptHistoryWindow,
  page: TranscriptHistoryDaemonPage,
  maxRows: number
): TranscriptHistoryTransition {
  const cursors = [...window.cursors];
  cursors[page.index + 1] = page.nextCursor;

  if (page.index === window.firstPageIndex + window.pages.length) {
    const oldest = window.pages.at(-1);
    const next: TranscriptHistoryWindow =
      page.messages.length === 0 && oldest
        ? {
            ...window,
            cursors,
            pages: [
              ...window.pages.slice(0, -1),
              { ...oldest, hasMore: false },
            ],
          }
        : { ...window, cursors, prefetched: page };
    const { pendingStep } = window;
    if (pendingStep?.direction !== TranscriptHistoryDirection.Older)
      return { window: next, effect: TranscriptHistoryEffect.None };
    if (pendingStep.unit === TranscriptHistoryStepUnit.UserTurn)
      return stepOlderUserTurn(next, maxRows, pendingStep.start);
    return stepOlder({ ...next, pendingStep: undefined }, maxRows);
  }

  if (
    page.index === window.firstPageIndex - 1 &&
    window.pendingStep?.direction === TranscriptHistoryDirection.Newer
  ) {
    if (window.pendingStep.unit === TranscriptHistoryStepUnit.UserTurn) {
      return stepNewerUserTurn(
        insertNewerPage({ ...window, cursors }, page),
        window.pendingStep.start
      );
    }
    return {
      window: restoreNewerPage({ ...window, cursors }, page, maxRows),
      effect: TranscriptHistoryEffect.Moved,
    };
  }

  return { window, effect: TranscriptHistoryEffect.None };
}

/** A failed fetch cancels the step waiting on it. */
export function cancelTranscriptHistoryStep(
  window: TranscriptHistoryWindow
): TranscriptHistoryWindow {
  return window.pendingStep ? { ...window, pendingStep: undefined } : window;
}

function sameRows(a: number[] | undefined, b: number[]): boolean {
  return (
    a !== undefined &&
    a.length === b.length &&
    a.every((row, i) => row === b[i])
  );
}

/** A page's layout before and after it reflowed. */
interface TranscriptHistoryReflow {
  bottom: number;
  from: number[];
  to: number[];
}

/**
 * Moves a position through a reflowed page: rows above the page shift by its
 * change in height, and rows on it keep their place between the same message
 * boundaries.
 */
function reflowPosition(
  position: number,
  { bottom, from, to }: TranscriptHistoryReflow
): number {
  const oldTop = bottom + (from.at(-1) ?? 0);
  if (position <= bottom) return position;
  if (position >= oldTop) return position - oldTop + bottom + (to.at(-1) ?? 0);
  const row = position - bottom;
  for (let segment = 1; segment < from.length; segment++) {
    const start = from[segment - 1] ?? 0;
    const end = from[segment] ?? 0;
    if (row > end) continue;
    const newStart = to[segment - 1] ?? 0;
    const newEnd = to[segment] ?? 0;
    if (end <= start) return bottom + newStart;
    return (
      bottom +
      newStart +
      Math.round(((row - start) * (newEnd - newStart)) / (end - start))
    );
  }
  return position;
}

function reflowWindow(
  window: TranscriptHistoryWindow,
  reflow: TranscriptHistoryReflow
): TranscriptHistoryWindow {
  const { pendingStep } = window;
  return {
    ...window,
    rowsFromEnd: reflowPosition(window.rowsFromEnd, reflow),
    olderStepStarts: window.olderStepStarts.map((start) =>
      reflowPosition(start, reflow)
    ),
    pendingStep: pendingStep && {
      ...pendingStep,
      start: reflowPosition(pendingStep.start, reflow),
    },
  };
}

/**
 * The reflow of a remeasured page, e.g. after a width change. Positions keep
 * following the same messages, so page numbers and newer steps still retrace
 * the rows an older step left.
 */
function getPageReflow(
  window: TranscriptHistoryWindow,
  index: number,
  height: number,
  messageRows: number[] | undefined
): TranscriptHistoryReflow | undefined {
  const oldHeight = window.pageHeights[index];
  if (oldHeight === undefined) return undefined;
  const oldRows = window.messageRows[index] ?? [];
  if (
    oldHeight === height &&
    (messageRows === undefined || sameRows(oldRows, messageRows))
  ) {
    return undefined;
  }
  const bottom = getPageBottom(window.pageHeights, index);
  if (bottom === undefined) return undefined;
  const boundaries =
    messageRows !== undefined && oldRows.length === messageRows.length;
  return {
    bottom,
    from: [0, ...(boundaries ? oldRows : []), oldHeight],
    to: [0, ...(boundaries ? messageRows : []), height],
  };
}

/**
 * Records measured page heights and message rows, and resumes a user-turn
 * step that waited on the measurement. A remeasured page moves the viewport
 * with its messages. A newly measured page keeps the viewport inside the
 * rendered rows, since a page added on top may be shorter than the step that
 * revealed it.
 */
export function recordTranscriptHistoryPageHeights(
  window: TranscriptHistoryWindow,
  heights: Record<number, number>,
  maxRows: number,
  userTurnRows: Record<number, number[]> = {},
  messageRows: Record<number, number[]> = {}
): TranscriptHistoryWindow {
  let next = window;
  let measuredNewPage = false;
  // Newest first, so each page's bottom already reflects newer reflows.
  const measured = Object.entries(heights)
    .map(([index, height]) => ({ index: Number(index), height }))
    .toSorted((a, b) => a.index - b.index);
  for (const { index, height } of measured) {
    const rows = messageRows[index];
    if (next.pageHeights[index] === undefined) measuredNewPage = true;
    const reflow = getPageReflow(next, index, height, rows);
    if (reflow) next = reflowWindow(next, reflow);
    if (next.pageHeights[index] !== height) {
      next = {
        ...next,
        pageHeights: { ...next.pageHeights, [index]: height },
      };
    }
    if (rows && !sameRows(next.messageRows[index], rows)) {
      next = { ...next, messageRows: { ...next.messageRows, [index]: rows } };
    }
  }
  const rowsChanged = Object.entries(userTurnRows).some(
    ([index, rows]) => !sameRows(window.userTurnRows[Number(index)], rows)
  );
  if (rowsChanged) {
    next = { ...next, userTurnRows: { ...next.userTurnRows, ...userTurnRows } };
  }
  const top = getWindowTop(next);
  if (top === undefined) return next;
  const highest = Math.max(getWindowBottom(next), top - maxRows);
  if (measuredNewPage && next.rowsFromEnd > highest) {
    next = {
      ...next,
      rowsFromEnd: highest,
      olderStepStarts: olderStepStartsBelow(next.olderStepStarts, highest),
    };
  }
  const { pendingStep } = next;
  if (
    pendingStep?.unit === TranscriptHistoryStepUnit.UserTurn &&
    pendingStep.direction === TranscriptHistoryDirection.Older
  ) {
    return stepOlderUserTurn(next, maxRows, pendingStep.start).window;
  }
  return next;
}

/** The viewport's bottom edge, in rows above the window's newest row. */
export function getTranscriptHistoryViewportOffset(
  window: TranscriptHistoryWindow,
  maxRows: number
): number {
  return Math.max(
    0,
    getViewportBottom(window, maxRows) - getWindowBottom(window)
  );
}

export function hasOlderTranscriptHistoryRows(
  window: TranscriptHistoryWindow,
  maxRows: number
): boolean {
  if (hasOlderTranscriptHistoryPages(window)) return true;
  const top = getWindowTop(window);
  return top === undefined || window.rowsFromEnd + maxRows < top;
}

/**
 * Whether two windows render the same viewport. Cursors, prefetched and
 * retained pages, pending steps and user-message rows are bookkeeping that
 * nothing on screen shows.
 */
export function isSameTranscriptHistoryView(
  a: TranscriptHistoryWindow,
  b: TranscriptHistoryWindow,
  maxRows: number
): boolean {
  return (
    a === b ||
    (a.pages === b.pages &&
      a.firstPageIndex === b.firstPageIndex &&
      a.rowsFromEnd === b.rowsFromEnd &&
      getTranscriptHistoryPageNumber(a) === getTranscriptHistoryPageNumber(b) &&
      a.pages.every(
        (page) => a.pageHeights[page.index] === b.pageHeights[page.index]
      ) &&
      hasOlderTranscriptHistoryRows(a, maxRows) ===
        hasOlderTranscriptHistoryRows(b, maxRows))
  );
}
