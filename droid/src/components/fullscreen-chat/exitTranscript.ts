import { renderToString } from 'ink';
import { createElement, useCallback, useEffect, useRef } from 'react';

import { ToolOutputDisplay } from '@factory/common/cli';

import { MESSAGE_CONTENT_INSET } from '@/components/chat/constants';
import { FULLSCREEN_EXIT_PRINT_MAX_LINES } from '@/components/fullscreen-chat/constants';
import type { HistoryMessage } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getSettingsService } from '@/services/SettingsService';
import type { ToolExecution } from '@/types/types';
import { isAlternateScreenActive } from '@/utils/interactiveTerminalState';
import { advanceStreamingCutMap } from '@/utils/streamingSegments';
import { isToolExecution } from '@/utils/transcriptLiveness';
import {
  buildUncommittedTranscriptRenderUnits,
  renderTranscriptUnit,
} from '@/utils/transcriptRenderPlan';
import {
  TranscriptShellSearchDialectContext,
  TranscriptWorkingDirectoryContext,
} from '@/utils/transcriptView';
import type { TranscriptRenderUnit } from '@/utils/types';

import type { ShellSearchDialect } from '@factory/utils/shell';

type ChatItem = HistoryMessage | ToolExecution;
type StreamingCuts = ReadonlyMap<string, readonly number[]>;

/** The rows scrollback committed to the main screen, and where it cut the streaming replies among them. */
interface MainScreenCommit {
  units: readonly TranscriptRenderUnit[];
  streamingCuts: StreamingCuts;
}

const NO_COMMIT: MainScreenCommit = { units: [], streamingCuts: new Map() };

/**
 * The chat the fullscreen display shows, and what of it the main screen
 * already holds: what scrollback had committed there when fullscreen was
 * entered, nothing for a session that launched fullscreen.
 */
interface ExitTranscript {
  items: readonly ChatItem[];
  held: MainScreenCommit;
  shellSearchDialect: ShellSearchDialect;
  workingDirectory: string | undefined;
}

let exitTranscript: ExitTranscript | undefined;

/**
 * Keeps what an exit from the fullscreen display owes the main screen: the
 * chat `items` the app projects, past what scrollback printed there before
 * fullscreen was entered. Nothing while the chat draws in scrollback, which
 * holds all of it. A surface that hides the chat, such as Mission Control or
 * Workstream Control, projects none, so the chat from before it opened stays
 * kept for an exit from that surface.
 *
 * Returns what scrollback's transcript reports each time it commits rows to
 * the main screen, with where it cut the streaming replies.
 * `shellSearchDialect` is the shell the chat's session ran its commands in,
 * and `workingDirectory` the folder it names its files from, as scrollback
 * reads them.
 */
export function useFullscreenExitTranscript(
  items: readonly ChatItem[],
  {
    isFullscreen,
    chatHidden,
    shellSearchDialect,
    workingDirectory,
  }: {
    isFullscreen: boolean;
    chatHidden: boolean;
    shellSearchDialect: ShellSearchDialect;
    workingDirectory?: string;
  }
): (
  committedUnits: readonly TranscriptRenderUnit[],
  streamingCuts: StreamingCuts
) => void {
  const committedRef = useRef<MainScreenCommit>(NO_COMMIT);
  const heldRef = useRef<MainScreenCommit>(undefined);
  // No cleanup: the exit unmounts this before it prints the chat.
  useEffect(() => {
    if (chatHidden) return;
    if (!isFullscreen) {
      heldRef.current = undefined;
      exitTranscript = undefined;
      return;
    }
    // Scrollback's transcript unmounted when fullscreen was entered, so its
    // last commit is what the main screen holds.
    heldRef.current ??= committedRef.current;
    exitTranscript = {
      items,
      held: heldRef.current,
      shellSearchDialect,
      workingDirectory,
    };
  }, [chatHidden, isFullscreen, items, shellSearchDialect, workingDirectory]);
  return useCallback((units, streamingCuts) => {
    committedRef.current = { units, streamingCuts };
  }, []);
}

/**
 * The kept chat as scrollback draws it at `width` columns, for the terminal
 * history the alternate screen kept it out of: the rows the main screen
 * doesn't hold yet, newest up to {@link FULLSCREEN_EXIT_PRINT_MAX_LINES}
 * lines, after a line counting the rows left out. Empty when there is none,
 * or when the alternate screen is already gone, as after a logout, and with
 * it the chat this owes. Forgets the chat, so only one exit prints it. A
 * Script's steps and call sites draw no rows of their own in it.
 */
export function takeFullscreenExitTranscript(width: number): string {
  const kept = exitTranscript;
  exitTranscript = undefined;
  if (!kept || kept.items.length === 0 || !isAlternateScreenActive()) {
    return '';
  }

  const settings = getSettingsService();
  const showThinking = settings.getShowThinkingInMainView();
  const toolOutputMode = settings.getToolOutputDisplay();
  const owed = buildUncommittedTranscriptRenderUnits(
    [...kept.items],
    {
      includeHeader: false,
      reskin: true,
      view: { kind: 'chat', showThinking },
      toolOutputMode,
      hookRowsShown: settings.getShowHookOutput(),
      scriptRows: false,
      shellSearchDialect: kept.shellSearchDialect,
      // Cut as scrollback cut them, so a reply it printed the start of owes
      // only the rest.
      streamingCuts: advanceStreamingCutMap(
        kept.held.streamingCuts,
        kept.items.filter(
          (item): item is HistoryMessage => !isToolExecution(item)
        )
      ),
    },
    kept.held.units
  );

  const printed: string[][] = [];
  let lineCount = 0;
  let omitted = 0;
  for (let index = owed.length - 1; index >= 0; index--) {
    const element = renderTranscriptUnit(owed[index]!, {
      contentWidth: Math.max(1, width - MESSAGE_CONTENT_INSET),
      showThinking,
      compact: toolOutputMode !== ToolOutputDisplay.Expanded,
      renderRegion: 'static',
    });
    if (!element) continue;
    // renderToString draws outside the app's tree, so the shell and folder
    // the app provides don't reach it.
    const lines = renderToString(
      createElement(
        TranscriptShellSearchDialectContext.Provider,
        { value: kept.shellSearchDialect },
        createElement(
          TranscriptWorkingDirectoryContext.Provider,
          { value: kept.workingDirectory },
          element
        )
      ),
      { columns: width }
    ).split('\n');
    const room = FULLSCREEN_EXIT_PRINT_MAX_LINES - lineCount;
    if (lines.length > room) {
      // The newest row alone may run past the budget; it keeps its end.
      if (printed.length === 0) {
        printed.push(lines.slice(-room));
        omitted = index;
      } else {
        omitted = index + 1;
      }
      break;
    }
    printed.push(lines);
    lineCount += lines.length;
  }
  if (printed.length === 0) return '';

  const body = printed.reverse().flat().join('\n');
  return omitted > 0
    ? `${getI18n().t('common:process.fullscreenOmitted', { count: omitted })}\n${body}\n`
    : `${body}\n`;
}
