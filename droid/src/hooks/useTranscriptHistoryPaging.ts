import { useCallback, useInsertionEffect, useRef, useState } from 'react';

import { logWarn } from '@factory/logging';

import { buildUiMessages } from '@/components/useUiMessages';
import type { HistoryMessage, TranscriptHistoryState } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import type { KeyEvent } from '@/keyboard/types';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';
import type { ToolExecution } from '@/types/types';
import { deriveCliMessages } from '@/utils/deriveCliMessages';
import {
  TranscriptHistoryDirection,
  TranscriptHistoryEffect,
  TranscriptHistoryStepUnit,
} from '@/utils/enums';
import {
  applyTranscriptHistoryPage,
  cancelTranscriptHistoryStep,
  createTranscriptHistoryWindow,
  getTranscriptHistoryPrefetch,
  isSameTranscriptHistoryView,
  loadTranscriptHistoryPage,
  recordTranscriptHistoryPageHeights,
  stepTranscriptHistoryWindow,
  trimTranscriptHistoryWindow,
} from '@/utils/transcriptHistoryWindow';
import type {
  TranscriptHistoryDaemonPage,
  TranscriptHistoryTransition,
  TranscriptHistoryWindow,
} from '@/utils/types';

/**
 * Messages per daemon request. A history page spans at most two of them, so
 * two rendered pages plus one prefetched page stay well under what Ink lays
 * out without a visible stall.
 */
const TRANSCRIPT_HISTORY_DAEMON_PAGE_SIZE = 50;

async function fetchTranscriptHistoryPage(request: {
  sessionId: string;
  index: number;
  cursor: string | undefined;
}): Promise<TranscriptHistoryDaemonPage> {
  const adapter = getTuiDaemonAdapter();
  return await loadTranscriptHistoryPage(request, (cursor) =>
    adapter.getSessionMessages({
      sessionId: request.sessionId,
      cursor,
      limit: TRANSCRIPT_HISTORY_DAEMON_PAGE_SIZE,
    })
  );
}

/**
 * Alt/Option+Up/Down page the history viewport; Alt+PgUp/PgDn jump between
 * user messages.
 */
export function getTranscriptHistoryKeyStep(
  event: KeyEvent
):
  | { direction: TranscriptHistoryDirection; unit: TranscriptHistoryStepUnit }
  | undefined {
  if (matchKeyboardChord(event, 'alt-arrow-up')) {
    return {
      direction: TranscriptHistoryDirection.Older,
      unit: TranscriptHistoryStepUnit.Page,
    };
  }
  if (matchKeyboardChord(event, 'alt-arrow-down')) {
    return {
      direction: TranscriptHistoryDirection.Newer,
      unit: TranscriptHistoryStepUnit.Page,
    };
  }
  if (matchKeyboardChord(event, 'transcript-page-scroll-up')) {
    return {
      direction: TranscriptHistoryDirection.Older,
      unit: TranscriptHistoryStepUnit.UserTurn,
    };
  }
  if (matchKeyboardChord(event, 'transcript-page-scroll-down')) {
    return {
      direction: TranscriptHistoryDirection.Newer,
      unit: TranscriptHistoryStepUnit.UserTurn,
    };
  }
  return undefined;
}

/**
 * Live chat holds only the newest messages after a resume (the daemon's
 * trailing window, or a load from the previous compaction's anchor), and
 * compaction pruning drops the rows before that anchor and hides it.
 */
export function liveChatHasEarlierHistory(sessionId: string | null): boolean {
  const sessionManager = sessionId
    ? getTuiDaemonAdapter()
        .getSessionStateManager()
        .getSessionManager(sessionId)
    : undefined;
  return (
    getSessionService().isHistoryTruncatedAtCompaction() ||
    (sessionManager?.getHasOlderMessages() ?? false) ||
    (sessionManager?.hasHiddenHistory() ?? false)
  );
}

/** The rendered window's messages, oldest first, as chat rows. */
export function getTranscriptHistoryUiMessages(
  window: TranscriptHistoryWindow
): Array<HistoryMessage | ToolExecution> {
  return buildUiMessages(
    deriveCliMessages(
      window.pages.toReversed().flatMap((page) => page.messages)
    )
  );
}

/**
 * Durable-history paging over `daemon.get_session_messages`. The window keeps
 * two rendered daemon pages (a third only until the page it just mounted is
 * measured) and fetches the next older page ahead of need; pages it drops,
 * apart from the newest, are fetched again when the viewport returns.
 */
export function useTranscriptHistoryPaging(params: {
  /** The viewport's rows while the history shows `error`, or none. */
  maxRows: (error: string | undefined) => number;
  /** Runs before the history surface first mounts. */
  onOpen: () => void;
  /** Runs before the history surface unmounts back to live chat. */
  onExit: () => void;
}) {
  const { onOpen, onExit } = params;
  const [transcriptHistory, setTranscriptHistory] =
    useState<TranscriptHistoryState>();
  const maxRows = params.maxRows(transcriptHistory?.error);
  // Fetch completions and measurements act on the latest state, not the one
  // captured by the render that started them.
  const stateRef = useRef<TranscriptHistoryState | undefined>(undefined);
  const generationRef = useRef(0);
  const inFlightPagesRef = useRef(new Set<number>());
  const trimTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Published by insertion effects, which run before any layout effect of
  // the same commit, so page measurements reported from the panel's layout
  // effects already see this commit's values.
  const maxRowsRef = useRef(maxRows);
  useInsertionEffect(() => {
    maxRowsRef.current = maxRows;
  }, [maxRows]);

  // The host re-renders only for what the panel shows; everything else lives
  // in `stateRef`, which every transition reads.
  const publishedRef = useRef<TranscriptHistoryState | undefined>(undefined);
  const commit = useCallback((next: TranscriptHistoryState | undefined) => {
    stateRef.current = next;
    const published = publishedRef.current;
    if (
      published?.window &&
      next?.window &&
      published.sessionId === next.sessionId &&
      published.error === next.error &&
      isSameTranscriptHistoryView(
        published.window,
        next.window,
        maxRowsRef.current
      )
    ) {
      return;
    }
    publishedRef.current = next;
    setTranscriptHistory(next);
  }, []);

  const resetTranscriptHistory = useCallback(() => {
    generationRef.current += 1;
    inFlightPagesRef.current.clear();
    commit(undefined);
  }, [commit]);

  const exitTranscriptHistory = useCallback(() => {
    if (!stateRef.current) return;
    onExit();
    resetTranscriptHistory();
  }, [onExit, resetTranscriptHistory]);

  // Declared through a ref so fetch completions can apply transitions that
  // schedule further fetches.
  const applyTransitionRef = useRef<
    (transition: TranscriptHistoryTransition) => void
  >(() => {});

  const requestPage = useCallback(
    (request: { index: number; cursor: string | undefined }) => {
      const state = stateRef.current;
      if (!state || inFlightPagesRef.current.has(request.index)) return;
      const { sessionId } = state;
      const generation = generationRef.current;
      const isCurrent = () =>
        generation === generationRef.current &&
        getSessionService().getCurrentSessionId() === sessionId;
      inFlightPagesRef.current.add(request.index);

      void fetchTranscriptHistoryPage({ sessionId, ...request })
        .then((page) => {
          if (!isCurrent()) return;
          inFlightPagesRef.current.delete(request.index);
          const current = stateRef.current;
          if (!current) return;
          if (!current.window) {
            const window = createTranscriptHistoryWindow(
              page,
              current.openingUnit
            );
            commit({ ...current, window, error: undefined });
            applyTransitionRef.current({
              window,
              effect: TranscriptHistoryEffect.None,
            });
            return;
          }
          applyTransitionRef.current(
            applyTranscriptHistoryPage(current.window, page, maxRowsRef.current)
          );
        })
        .catch((error: unknown) => {
          if (!isCurrent()) return;
          inFlightPagesRef.current.delete(request.index);
          logWarn('[TranscriptHistory] Failed to load transcript page', {
            cause: error,
          });
          const current = stateRef.current;
          if (!current) return;
          commit({
            ...current,
            window: current.window
              ? cancelTranscriptHistoryStep(current.window)
              : undefined,
            error: getI18n().t('common:transcriptScroll.loadError'),
          });
        });
    },
    [commit]
  );

  useInsertionEffect(() => {
    applyTransitionRef.current = (transition) => {
      const state = stateRef.current;
      if (!state) return;
      if (transition.effect === TranscriptHistoryEffect.Exit) {
        exitTranscriptHistory();
        return;
      }
      if (transition.window !== state.window) {
        commit({ ...state, window: transition.window });
      }
      if (transition.fetch) requestPage(transition.fetch);
      const prefetch = getTranscriptHistoryPrefetch(transition.window);
      if (prefetch) requestPage(prefetch);
    };
  }, [commit, exitTranscriptHistory, requestPage]);

  const pageTranscriptHistory = useCallback(
    (
      direction: TranscriptHistoryDirection,
      unit: TranscriptHistoryStepUnit = TranscriptHistoryStepUnit.Page
    ) => {
      const sessionId = getSessionService().getCurrentSessionId();
      if (!sessionId) return;
      const state = stateRef.current;

      if (!state || state.sessionId !== sessionId) {
        if (direction === TranscriptHistoryDirection.Newer) return;
        onOpen();
        resetTranscriptHistory();
        commit({ sessionId, openingUnit: unit });
        requestPage({ index: 0, cursor: undefined });
        return;
      }
      if (!state.window) {
        if (direction === TranscriptHistoryDirection.Newer) {
          exitTranscriptHistory();
          return;
        }
        if (state.error) {
          commit({ ...state, error: undefined });
          requestPage({ index: 0, cursor: undefined });
        }
        return;
      }
      if (state.error) commit({ ...state, error: undefined });
      applyTransitionRef.current(
        stepTranscriptHistoryWindow(state.window, direction, maxRows, unit)
      );
    },
    [
      commit,
      exitTranscriptHistory,
      maxRows,
      onOpen,
      requestPage,
      resetTranscriptHistory,
    ]
  );

  // Pages report heights from layout effects, so a trim scheduled here runs
  // after the commit that mounted them and never shares a commit with it.
  const scheduleTrim = useCallback(() => {
    if (trimTimerRef.current) return;
    trimTimerRef.current = setTimeout(() => {
      trimTimerRef.current = undefined;
      const current = stateRef.current;
      if (!current?.window) return;
      const window = trimTranscriptHistoryWindow(
        current.window,
        maxRowsRef.current
      );
      if (window !== current.window) commit({ ...current, window });
    }, 0);
  }, [commit]);

  const recordTranscriptHistoryPageHeight = useCallback(
    (
      pageIndex: number,
      height: number,
      userTurnRows: number[],
      messageRows: number[]
    ) => {
      const state = stateRef.current;
      if (!state?.window) return;
      const window = recordTranscriptHistoryPageHeights(
        state.window,
        { [pageIndex]: height },
        maxRowsRef.current,
        { [pageIndex]: userTurnRows },
        { [pageIndex]: messageRows }
      );
      // A user-turn step resumed by this measurement may need the next page.
      applyTransitionRef.current({
        window,
        effect: TranscriptHistoryEffect.None,
      });
      scheduleTrim();
    },
    [scheduleTrim]
  );

  return {
    transcriptHistory,
    pageTranscriptHistory,
    resetTranscriptHistory,
    exitTranscriptHistory,
    recordTranscriptHistoryPageHeight,
    maxRows,
  };
}
