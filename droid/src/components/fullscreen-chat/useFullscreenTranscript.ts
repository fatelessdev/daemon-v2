import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';

import { ToolOutputDisplay } from '@factory/common/cli';

import type {
  FullscreenKeptView,
  FullscreenView,
  LeadChatToolRowCache,
} from '@/components/fullscreen-chat/types';
import {
  createLeadChatToolRowCache,
  finishLeadChatToolRowBuild,
  fullscreenViewportPolicy,
  getMainChatToolGrouping,
  scrollFullscreenTranscriptToOldest,
} from '@/components/fullscreen-chat/utils';
import type { CompactTranscriptRowCache } from '@/components/mission-control/types';
import type { MouseRowSources } from '@/components/mouse/types';
import type { MissionToolsMission } from '@/components/tools/implementations/types';
import { TRANSCRIPT_ALL_FOLDED } from '@/components/transcript-rows/constants';
import {
  LeadChatMode,
  LeadChatSourceKind,
} from '@/components/transcript-rows/enums';
import type {
  LeadChatDrawnRowsHandler,
  LeadChatMeasureCache,
  LeadChatRow,
  TranscriptFolds,
} from '@/components/transcript-rows/types';
import { useTranscriptViewport } from '@/components/transcript-rows/useTranscriptViewport';
import {
  buildLeadChatUnits,
  cycleTranscriptFolds,
  findLeadChatUserMessage,
  getCachedToolRows,
  getTranscriptOpenIds,
  getUncutToolRows,
} from '@/components/transcript-rows/utils';
import type { HistoryMessage } from '@/hooks/types';
import type { ToolExecution } from '@/types/types';
import {
  useTranscriptShellSearchDialect,
  useTranscriptWorkingDirectory,
} from '@/utils/transcriptView';

const ALL_FOLDED: FullscreenView = {
  scroll: null,
  folds: TRANSCRIPT_ALL_FOLDED,
};

/**
 * The rows the fullscreen chat shows of `items`, the main chat's messages,
 * each tool call folded to its row, or under the Concise and Minimal tool
 * output modes to its group's row, until it is opened: the newest that fill
 * `rows`, or while scrolled back the `rows - 1` from its top line, with
 * `newer` rows below them. `short` says the newest are all of them and
 * leave rows free.
 */
export function useFullscreenTranscript({
  items,
  width,
  rows,
  rowsMeasured = true,
  waitingToolIds,
  promptActive,
  repaintKey,
  toolOutputMode = ToolOutputDisplay.Expanded,
  hookRowsShown = false,
  addingCalls = false,
  sessionId,
  keptViewRef,
  mission,
}: {
  items: readonly (HistoryMessage | ToolExecution)[];
  width: number;
  rows: number;
  /** False while `rows` is a guess the layout has yet to measure. */
  rowsMeasured?: boolean;
  /** Tool calls waiting on the user's answer. */
  waitingToolIds: ReadonlySet<string>;
  /** See `LeadChatToolGroups.promptActive`. */
  promptActive: boolean;
  /** Concise and Minimal group the calls as the main chat does. */
  toolOutputMode?: ToolOutputDisplay;
  /** `hooks.showHookOutput`, as scrollback reads it. */
  hookRowsShown?: boolean;
  /** The turn is adding calls to its last group; see getGrowingUnitId. */
  addingCalls?: boolean;
  /** Changes when the settings the units are built from do. */
  repaintKey?: number;
  sessionId?: string;
  /** Kept above the chat, so a chat mounted again for `sessionId` starts from its view. */
  keptViewRef?: RefObject<FullscreenKeptView | undefined>;
  /**
   * The mission whose roster names the agents its agent tool calls address;
   * a new value on a rename rebuilds the rows that name them.
   */
  mission?: MissionToolsMission;
}): {
  rows: LeadChatRow[];
  short: boolean;
  /** The oldest row is among `rows`. */
  atOldest: boolean;
  newer: number;
  /** Whether the view the actions since the last render left is scrolled back. */
  isScrolled: () => boolean;
  reportDrawnRows: LeadChatDrawnRowsHandler;
  /** Where the shown units record the lines they last drew. */
  rowSources: MouseRowSources;
  /** Moves `delta` rows back (negative: forward). */
  scroll: (delta: number) => void;
  scrollToOldest: () => void;
  followNewest: () => void;
  /** Moves the top line to the previous user message, or with `down` the next. */
  jumpUserMessage: (down: boolean) => void;
  /**
   * Opens a level more of the tool calls, tool groups and long prompts, or
   * at the last level folds them all, keeping the bottom line's row.
   */
  cycleFolds: () => void;
  /** Every row's key, also those out of view or not built while following. */
  getAllKeys: () => string[];
  /** Every row, as `getAllKeys` keys them. */
  getAllRows: () => LeadChatRow[];
  /** Acts on a click on transcript line `line`; false where it clicks nothing. */
  click: (line: number) => boolean;
  /**
   * What a click on `line` acts on, which a hovering pointer tints: the
   * newer-lines notice, or the lines of a fold (none where it clicks nothing).
   */
  getClickLines: (line: number) => 'newer' | number[];
  /** A click on `line` is on an open call's call rows, where a link drawn there opens instead. */
  linksWinAt: (line: number) => boolean;
  /** What a click on `line` acts on, by value: the same until other rows scroll under it. */
  getClickKey: (line: number) => string | undefined;
} {
  const [view, setView] = useState(() => {
    const kept = keptViewRef?.current;
    return kept && kept.sessionId === sessionId ? kept.view : ALL_FOLDED;
  });
  useEffect(() => {
    if (keptViewRef) keptViewRef.current = { sessionId, view };
  }, [keptViewRef, sessionId, view]);
  const [toolRowCache] = useState<CompactTranscriptRowCache>(() => new Map());
  const [measureCache] = useState<LeadChatMeasureCache>(() => new Map());
  const shellSearchDialect = useTranscriptShellSearchDialect();
  const workingDirectory = useTranscriptWorkingDirectory();
  // Settings such as the language change how a row reads.
  const described = useMemo<LeadChatToolRowCache>(
    () => createLeadChatToolRowCache(),
    [repaintKey]
  );
  const buildUnits = useCallback(
    (folds: TranscriptFolds) => {
      const folded = new Set<string>();
      const measured = new Set<string>();
      const built = buildLeadChatUnits({
        source: {
          kind: LeadChatSourceKind.Main,
          items,
          toolOutputMode,
          groupTools: getMainChatToolGrouping(toolOutputMode, {
            addingCalls,
            waitingToolIds,
            promptActive,
            folds,
            described,
          }),
          previewsSenders: true,
        },
        mode: LeadChatMode.Folded,
        width,
        hookRowsShown,
        shellSearchDialect,
        expandedIds: getTranscriptOpenIds(folds, toolOutputMode),
        getToolRows: (tool, uncut) => {
          // The cache keeps one set of rows per call: the folded ones.
          if (uncut) {
            return getUncutToolRows(tool, {
              animateRunningTools: true,
              waitingToolIds,
              mission,
              shellSearchDialect,
              workingDirectory,
            });
          }
          folded.add(tool.id);
          return getCachedToolRows(
            tool,
            {
              width,
              animateRunningTools: true,
              waitingToolIds,
              mission,
              shellSearchDialect,
              workingDirectory,
            },
            toolRowCache
          );
        },
        measureCache: {
          get: (key) => {
            measured.add(key);
            return measureCache.get(key);
          },
          set: (key, value) => {
            measured.add(key);
            return measureCache.set(key, value);
          },
        },
      });
      for (const id of toolRowCache.keys()) {
        if (!folded.has(id)) toolRowCache.delete(id);
      }
      for (const key of measureCache.keys()) {
        if (!measured.has(key)) measureCache.delete(key);
      }
      finishLeadChatToolRowBuild(described);
      return built;
    },
    // The units read settings such as Show thinking as they are built.
    [
      items,
      width,
      waitingToolIds,
      promptActive,
      toolOutputMode,
      hookRowsShown,
      shellSearchDialect,
      workingDirectory,
      addingCalls,
      toolRowCache,
      measureCache,
      described,
      repaintKey,
      mission,
    ]
  );
  const viewport = useTranscriptViewport({
    view,
    setView,
    policy: fullscreenViewportPolicy,
    buildUnits,
    width,
    rows,
    settled: rowsMeasured,
    source: items,
  });
  const { getIndex, update } = viewport;
  return {
    rows: viewport.rows,
    short: !viewport.scrolled && viewport.rows.length < rows,
    atOldest: viewport.atOldest,
    newer: viewport.newer,
    isScrolled: viewport.isScrolled,
    reportDrawnRows: viewport.reportDrawnRows,
    rowSources: viewport.rowSources,
    scroll: viewport.scroll,
    scrollToOldest: () => {
      update((current) => ({
        folds: current.folds,
        scroll: scrollFullscreenTranscriptToOldest(
          getIndex(current.folds),
          rows
        ),
      }));
    },
    followNewest: viewport.followNewest,
    jumpUserMessage: (down) => {
      viewport.jumpTo((index, top) =>
        findLeadChatUserMessage(index.rows(), top, down)
      );
    },
    cycleFolds: () => {
      viewport.refold((folds) => cycleTranscriptFolds(folds, toolOutputMode));
    },
    getAllKeys: () => getIndex(view.folds).keys(),
    getAllRows: () => getIndex(view.folds).rows(),
    click: viewport.click,
    getClickLines: viewport.getClickLines,
    linksWinAt: viewport.linksWinAt,
    getClickKey: viewport.getClickKey,
  };
}
