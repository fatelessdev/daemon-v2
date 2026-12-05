import { createContext, useContext } from 'react';

import { ToolOutputDisplay } from '@factory/common/cli';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { Metric, Metrics } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';

import type { HistoryMessage } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getExecuteShellSearchDialect } from '@/services/ExecRuntimeConfigService';
import type { ToolExecution } from '@/types/types';
import {
  DETAILED_VIEW_MAX_CHARS,
  DETAILED_VIEW_MAX_LINES,
  TRANSCRIPT_VIEW_MAX_ITEMS,
} from '@/utils/constants';
import { displayWidth, getWrappedTextRowCount } from '@/utils/displayWidth';
import {
  TranscriptViewAction,
  TranscriptViewLevel,
  TranscriptViewTrigger,
} from '@/utils/enums';
import {
  findUserMessageStarts,
  getHistoryMessageSourceId,
} from '@/utils/messageUtils';
import { isToolExecution } from '@/utils/transcriptLiveness';
import type {
  TranscriptHistoryWindow,
  TranscriptViewSnapshot,
  TranscriptViewWindow,
} from '@/utils/types';
import { isUserTurnStart } from '@/utils/uiProjection';

import type { ShellSearchDialect } from '@factory/utils/shell';

type TranscriptViewItem = HistoryMessage | ToolExecution;

/**
 * Detailed rows the Ctrl+O window takes earlier turns up to. The Detailed
 * level renders in one synchronous Ink frame, so this bounds that frame; the
 * latest turn is shown up to its last TRANSCRIPT_VIEW_MAX_ITEMS items.
 */
const TRANSCRIPT_VIEW_ROW_BUDGET = 250;

/**
 * The two-level Ctrl+O view ships behind the concise tool output gate. With
 * the gate off, Ctrl+O, its footer, overflow hints, help and tips stay as
 * they were.
 */
export function isTwoLevelTranscriptEnabled(): boolean {
  return getFlag(FactoryFeatureFlags.TuiConciseToolOutput);
}

/**
 * Ctrl+O opens the Expanded level, except from an Expanded chat, where that
 * level would repeat the screen.
 */
export function getTranscriptViewEntryLevel(
  mode: ToolOutputDisplay
): TranscriptViewLevel {
  return mode === ToolOutputDisplay.Expanded
    ? TranscriptViewLevel.Detailed
    : TranscriptViewLevel.Expanded;
}

export function getOtherTranscriptViewLevel(
  level: TranscriptViewLevel
): TranscriptViewLevel {
  return level === TranscriptViewLevel.Expanded
    ? TranscriptViewLevel.Detailed
    : TranscriptViewLevel.Expanded;
}

/** A guess at an item's Detailed rows, its bottom margin included. */
function estimateDetailedRows(item: TranscriptViewItem, width: number): number {
  if (isToolExecution(item)) {
    const result = (item.detailedContent || item.result || '').slice(
      0,
      DETAILED_VIEW_MAX_CHARS
    );
    const resultRows = result
      ? Math.min(DETAILED_VIEW_MAX_LINES, getWrappedTextRowCount(result, width))
      : 0;
    return 2 + resultRows;
  }
  const text = item.thinkingBlock?.thinking ?? item.content;
  return 1 + getWrappedTextRowCount(text, width);
}

/**
 * The turns the Ctrl+O view shows: the latest, then earlier whole turns while
 * their Detailed rows fit the budget. A latest turn over
 * TRANSCRIPT_VIEW_MAX_ITEMS items keeps only its last ones. Both levels show
 * the same window, so switching never moves the reader's place. Rows before
 * the first prompt belong to the first turn.
 */
export function selectTranscriptViewWindow(
  items: readonly TranscriptViewItem[],
  width: number
): TranscriptViewWindow {
  if (items.length === 0) {
    return {
      messages: [],
      shownTurns: 0,
      hiddenTurns: 0,
      hiddenLatestTurnItems: 0,
    };
  }
  const starts = findUserMessageStarts(items, (item) =>
    isUserTurnStart(item) ? getHistoryMessageSourceId(item) : undefined
  );
  starts[0] = 0;
  const latestStart = starts[starts.length - 1];
  const latestItems = items.length - latestStart;
  if (latestItems > TRANSCRIPT_VIEW_MAX_ITEMS) {
    return {
      messages: items.slice(-TRANSCRIPT_VIEW_MAX_ITEMS),
      shownTurns: 1,
      hiddenTurns: starts.length - 1,
      hiddenLatestTurnItems: latestItems - TRANSCRIPT_VIEW_MAX_ITEMS,
    };
  }
  const rowWidth = Math.max(1, width);
  const turnRows = (turn: number) =>
    items
      .slice(starts[turn], starts[turn + 1] ?? items.length)
      .reduce((rows, item) => rows + estimateDetailedRows(item, rowWidth), 0);
  let first = starts.length - 1;
  let used = turnRows(first);
  while (first > 0) {
    const rows = turnRows(first - 1);
    if (used + rows > TRANSCRIPT_VIEW_ROW_BUDGET) break;
    used += rows;
    first -= 1;
  }
  return {
    messages: items.slice(starts[first]),
    shownTurns: starts.length - first,
    hiddenTurns: first,
    hiddenLatestTurnItems: 0,
  };
}

/** Counts a key that opened, switched or closed the Ctrl+O view. */
export function recordTranscriptViewAction(
  action: TranscriptViewAction,
  triggerSource: TranscriptViewTrigger,
  level: TranscriptViewLevel,
  mode: ToolOutputDisplay
): void {
  Metrics.addToCounter(Metric.CLI_TUI_DETAILED_TRANSCRIPT_ACTION_COUNT, 1, {
    action,
    triggerSource,
    // The chat mode rides in `data`: metric labels share Axiom's field budget.
    data: { level, chatMode: mode },
  });
}

/**
 * The muted line above the view's rows, naming the turns it leaves out. With
 * earlier history not loaded, a window of every loaded turn is not the whole
 * session, and how many turns came before is unknown.
 */
export function getTranscriptViewHeader(
  window: TranscriptViewWindow,
  hasEarlierHistory: boolean
): string {
  const { t } = getI18n();
  if (window.hiddenLatestTurnItems > 0) {
    return `${t('common:transcriptView.latestTurn')} · ${t(
      'common:transcriptView.firstItemsNotShown',
      { count: window.hiddenLatestTurnItems }
    )}`;
  }
  const lastTurns = t('common:transcriptView.lastTurns', {
    count: window.shownTurns,
  });
  if (window.hiddenTurns === 0) {
    return hasEarlierHistory
      ? lastTurns
      : t('common:transcriptView.wholeSession');
  }
  return `${lastTurns} · ${t('common:transcriptView.earlierTurnsNotShown', {
    count: window.hiddenTurns,
  })}`;
}

/**
 * Whether Ctrl+O reads the open history window instead of live chat. Once
 * the window has dropped its newest pages, its rows are an older excerpt and
 * the two-level view would label them as the latest turns, which live chat
 * holds. With the gate off the window is read as before.
 */
export function readsTranscriptViewFromHistory(
  window: TranscriptHistoryWindow
): boolean {
  return !isTwoLevelTranscriptEnabled() || window.firstPageIndex === 0;
}

/**
 * What Ctrl+O freezes for its view. With the gate off it is the last
 * TRANSCRIPT_VIEW_MAX_ITEMS items, drawn at the single Detailed level.
 * `hasEarlierHistory`: the session has messages older than `items` that are
 * not loaded.
 */
export function snapshotTranscriptView(
  items: readonly TranscriptViewItem[],
  width: number,
  mode: ToolOutputDisplay,
  hasEarlierHistory: boolean
): TranscriptViewSnapshot {
  if (!isTwoLevelTranscriptEnabled()) {
    return { messages: items.slice(-TRANSCRIPT_VIEW_MAX_ITEMS) };
  }
  const window = selectTranscriptViewWindow(items, width);
  return {
    messages: window.messages,
    level: getTranscriptViewEntryLevel(mode),
    windowHeader: getTranscriptViewHeader(window, hasEarlierHistory),
    toolOutputMode: mode,
  };
}

/**
 * The line under the view names the level and the keys; it splits in two
 * when one line does not fit.
 */
export function getTranscriptViewFooterLines(
  level: TranscriptViewLevel,
  width: number
): string[] {
  const { t } = getI18n();
  const lead =
    level === TranscriptViewLevel.Expanded
      ? t('common:transcriptView.expandedFooter')
      : t('common:transcriptView.detailedFooter');
  const back = t('common:transcriptView.returnFooter');
  const line = `${lead} · ${back}`;
  return displayWidth(line) <= width ? [line] : [lead, back];
}

/**
 * The printed Ctrl+O view. `null` is outside the printed view; `undefined`
 * is the single Detailed view with the two-level gate off.
 */
export const TranscriptViewLevelContext = createContext<
  TranscriptViewLevel | null | undefined
>(null);

export function useTranscriptViewLevel(): TranscriptViewLevel | undefined {
  return useContext(TranscriptViewLevelContext) ?? undefined;
}

/**
 * The shell the drawn session's Execute commands ran in, which can be
 * another machine's. Unset reads as this machine's.
 */
export const TranscriptShellSearchDialectContext = createContext<
  ShellSearchDialect | undefined
>(undefined);

export function useTranscriptShellSearchDialect(): ShellSearchDialect {
  return (
    useContext(TranscriptShellSearchDialectContext) ??
    getExecuteShellSearchDialect()
  );
}

/**
 * The folder the drawn session runs in, which its file paths are named from
 * and which can be another machine's. Unset reads as this agent's.
 */
export const TranscriptWorkingDirectoryContext = createContext<
  string | undefined
>(undefined);

export function useTranscriptWorkingDirectory(): string | undefined {
  return useContext(TranscriptWorkingDirectoryContext);
}

export function useIsPrintedDetailedTranscript(): boolean {
  const level = useContext(TranscriptViewLevelContext);
  return level !== null && level !== TranscriptViewLevel.Expanded;
}

const TAB_HINT_KEYS = {
  'common:toolDisplay.ctrlOToViewAll': 'common:toolDisplay.tabToViewAll',
  'common:toolDisplay.moreCtrlOToView': 'common:toolDisplay.moreTabToView',
  'common:toolDisplay.moreLines': 'common:toolDisplay.moreLinesTab',
} as const;

/** An overflow hint's key, naming Tab inside the Expanded level. */
export function getOverflowHintKey<K extends keyof typeof TAB_HINT_KEYS>(
  key: K,
  level: TranscriptViewLevel | undefined
): K | (typeof TAB_HINT_KEYS)[K] {
  return level === TranscriptViewLevel.Expanded ? TAB_HINT_KEYS[key] : key;
}
