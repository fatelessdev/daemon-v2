import { Box, type DOMElement } from 'ink';
import {
  type Dispatch,
  forwardRef,
  type ReactNode,
  type Ref,
  type RefObject,
  type SetStateAction,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import { ASSISTANT_MESSAGE_INSET } from '@/components/chat/constants';
import { getComposerFrameInset } from '@/components/chat/viewportBudget';
import { ReportRows } from '@/components/common/ReportRows';
import type { MouseTarget } from '@/components/common/types';
import {
  createMouseTargetHoverTracker,
  getMouseTargetAt,
  getMouseTargetHover,
  MouseTargetsContext,
  pressMouseTarget,
} from '@/components/common/useMouseTarget';
import { FULLSCREEN_MIN_TRANSCRIPT_ROWS } from '@/components/fullscreen-chat/constants';
import type {
  FullscreenChatRef,
  FullscreenKeptView,
  FullscreenTranscriptHistory,
} from '@/components/fullscreen-chat/types';
import { useFullscreenMouse } from '@/components/fullscreen-chat/useFullscreenMouse';
import { useFullscreenTranscript } from '@/components/fullscreen-chat/useFullscreenTranscript';
import {
  getFullscreenPinnedRows,
  getTranscriptPullRequestUrls,
} from '@/components/fullscreen-chat/utils';
import { MouseSelectionAreaKind } from '@/components/mouse/enums';
import { MouseRowSourcesContext } from '@/components/mouse/MouseRowSources';
import type {
  MouseSelectionArea,
  MouseSelectionAreas,
} from '@/components/mouse/types';
import { MousePointerHover } from '@/components/mouse/useMouseHover';
import { MouseSelectionRedraw } from '@/components/mouse/useMouseSelection';
import type { MissionToolsMission } from '@/components/tools/implementations/types';
import {
  LeadChatSegmentRows,
  NewerLinesNotice,
} from '@/components/transcript-rows/LeadChatSegmentRows';
import { handleTranscriptKey } from '@/components/transcript-rows/useTranscriptViewport';
import {
  getLeadChatNewerRule,
  getLeadChatRowCopy,
  groupLeadChatRows,
} from '@/components/transcript-rows/utils';
import type { FooterNotice } from '@/components/types';
import { KeypressLayer } from '@/contexts/enums';
import {
  KeypressContext,
  useKeypressProvider,
  useTextFieldWatch,
} from '@/contexts/KeypressProvider';
import type { HistoryMessage } from '@/hooks/types';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { TerminalDimensionsOverrideContext } from '@/hooks/useTerminalDimensions';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import {
  getSettingsService,
  subscribeToSettingsAndFlags,
} from '@/services/SettingsService';
import type { ToolExecution } from '@/types/types';
import { displayWidth } from '@/utils/displayWidth';
import { TranscriptHistoryDirection } from '@/utils/enums';

interface FullscreenChatProps {
  /** The main chat's messages, paired with their tool calls. */
  items: readonly (HistoryMessage | ToolExecution)[];
  width: number;
  height: number;
  /** Tool calls waiting on the user's answer. */
  waitingToolIds: ReadonlySet<string>;
  /** See `LeadChatToolGroups.promptActive`. */
  promptActive: boolean;
  /**
   * Changes when what the transcript shows does without a message changing,
   * such as Show thinking, so every unit is built and drawn again.
   */
  repaintKey?: number;
  /** The turn is adding calls to its last tool group; see getGrowingUnitId. */
  addingCalls?: boolean;
  /** A pending approval's diffs take Ctrl+O to expand them, as in scrollback. */
  promptTakesCtrlO?: boolean;
  /**
   * A prompt or another surface owns Alt+↑/↓, so they reach it rather than
   * scrolling the transcript: a picker moves its highlight with them.
   */
  promptTakesAltArrows?: boolean;
  /**
   * Whether the composer, holding a draft, has Ctrl+Home and End, asked as
   * each arrives, so they move its cursor rather than the transcript; it
   * has End and Shift+↓ then too. A text field with focus in `pinned` has
   * Ctrl+Home and End, and End and Shift+↓ while it holds text.
   */
  ctrlHomeEndTaken: () => boolean;
  /**
   * Whether something in `pinned` acts on ↓ and takes Shift+↓ with it: a
   * picker or list, or a composer whose ↓ steps through history, opens a
   * pane or moves to a list.
   */
  pinnedTakesDown: () => boolean;
  /** Whether the transcript takes its keys; false while a pane in the pinned rows owns them. */
  takesKeys: boolean;
  /** What stays at the bottom: prompts, the composer and the footer. */
  pinned: ReactNode;
  pinnedRef?: Ref<DOMElement>;
  /** Shows a short notice in the footer, such as where a copy went, or hides it. */
  setNotice: Dispatch<SetStateAction<FooterNotice | undefined>>;
  /** The pull request of the branch the session works on, which a `#N` reference can name. */
  pullRequestUrl?: string;
  /**
   * Shown in the transcript area while open: the wheel pages it, and its
   * rows take no clicks, links or selection.
   */
  history?: FullscreenTranscriptHistory;
  /**
   * Opens the session's history older than `items`, if it has any, and
   * says whether it did: Alt+↑ on the oldest row calls it.
   */
  openHistory?: () => boolean;
  /** Reports the transcript area's rows, which a history page fills. */
  onTranscriptRows?: (rows: number) => void;
  sessionId?: string;
  /**
   * Its scroll and open tool calls, kept above it so a chat mounted again
   * for `sessionId`, such as back from the editor, returns to them.
   */
  keptViewRef?: RefObject<FullscreenKeptView | undefined>;
  /** The mission whose roster names the agents its agent tool calls address. */
  mission?: MissionToolsMission;
}

/**
 * The main chat filling the screen: its transcript above, drawn from the
 * newest rows that fit until it is scrolled back, and `pinned` below at its
 * own height. It takes the mouse: the wheel scrolls the transcript, a
 * click opens or folds a tool call or acts on a target in the pinned rows,
 * such as a prompt's option, a click on a link or a known pull request's
 * `#N` opens it, and a drag elsewhere selects text and copies it. A press
 * that only focused the terminal does none of these.
 */
export const FullscreenChat = forwardRef<
  FullscreenChatRef,
  FullscreenChatProps
>(function FullscreenChat(
  {
    items,
    width,
    height,
    waitingToolIds,
    promptActive,
    repaintKey,
    addingCalls = false,
    promptTakesCtrlO = false,
    promptTakesAltArrows = false,
    ctrlHomeEndTaken,
    pinnedTakesDown,
    takesKeys,
    pinned,
    pinnedRef,
    setNotice,
    pullRequestUrl,
    history,
    openHistory,
    onTranscriptRows,
    sessionId,
    keptViewRef,
    mission,
  },
  ref
) {
  const transcriptRef = useRef<DOMElement>(null);
  // The layout gives the transcript what the pinned rows leave; until it is
  // measured, the rows past it are clipped.
  const [transcriptBoxRows, setTranscriptBoxRows] = useState<number>();
  const transcriptRows =
    transcriptBoxRows === undefined ? height : Math.max(1, transcriptBoxRows);
  // Its messages inset their text by this much again, so they wrap at the
  // main chat's width.
  const chatWidth = Math.max(1, width - ASSISTANT_MESSAGE_INSET);
  const toolOutputMode = useSyncExternalStore(subscribeToSettingsAndFlags, () =>
    getSettingsService().getToolOutputDisplay()
  );
  const hookRowsShown = useSyncExternalStore(subscribeToSettingsAndFlags, () =>
    getSettingsService().getShowHookOutput()
  );
  const transcript = useFullscreenTranscript({
    items,
    width: chatWidth,
    rows: transcriptRows,
    rowsMeasured: transcriptBoxRows !== undefined,
    waitingToolIds,
    promptActive,
    repaintKey,
    toolOutputMode,
    hookRowsShown,
    addingCalls,
    sessionId,
    keptViewRef,
    mission,
  });
  useImperativeHandle(ref, () => ({ followNewest: transcript.followNewest }));

  const [mouseTargets] = useState(() => new Set<MouseTarget>());
  const { getArrival } = useKeypressProvider();
  const [promptHover] = useState(() =>
    createMouseTargetHoverTracker(mouseTargets, getArrival)
  );
  // Read only when a `#N` is pointed at, then kept until the items change.
  const pullRequestUrlsRef = useRef<{
    items: FullscreenChatProps['items'];
    urls: string[];
  }>(undefined);
  // A drag selects in the transcript, by its lines' keys so the selection
  // follows them as it scrolls, or in the pinned rows below it.
  const getSelectionArea = (
    kind: MouseSelectionAreaKind
  ): MouseSelectionArea | undefined => {
    switch (kind) {
      case MouseSelectionAreaKind.Chat:
        return {
          kind,
          left: 0,
          top: 0,
          // Its rows' width, at which a selection rejoins the lines they wrap.
          width: chatWidth,
          rows: transcriptRows,
          // A short or scrolled transcript starts on the top line; one
          // following its newest rows fills every line.
          rowKeys: Array.from(
            { length: transcriptRows },
            (_, row) => transcript.rows[row]?.key
          ),
          // Every row, since a held drag's anchor can leave the rows built
          // to follow the newest.
          keys: transcript.getAllKeys(),
          scroll: transcript.scroll,
          rejoins: true,
          rowCopy: getLeadChatRowCopy(
            transcript.getAllRows,
            chatWidth,
            transcript.rowSources
          ),
          clippedAt: transcript.newer > 0 ? transcriptRows - 1 : undefined,
        };
      case MouseSelectionAreaKind.Composer: {
        const rows = height - transcriptRows;
        if (rows <= 0) return undefined;
        const rowKeys = Array.from({ length: rows }, (_, row) => String(row));
        return {
          kind,
          left: 0,
          top: transcriptRows,
          width,
          rows,
          rowKeys,
          keys: rowKeys,
          rejoins: true,
          frame: getComposerFrameInset(),
        };
      }
      default:
        return undefined;
    }
  };
  // A frame paints, and a drag reports, through the same render's areas.
  const selectionAreaCache = new Map<
    MouseSelectionAreaKind,
    MouseSelectionArea | undefined
  >();
  const selectionAreas: MouseSelectionAreas = {
    at: (column, row) => {
      if (column < 0 || column >= width || row < 0 || row >= height) {
        return undefined;
      }
      if (row >= transcriptRows) return MouseSelectionAreaKind.Composer;
      return history ? undefined : MouseSelectionAreaKind.Chat;
    },
    get: (kind) => {
      // A selection made in the live chat neither paints over the history
      // nor takes the Esc that closes it.
      if (history && kind === MouseSelectionAreaKind.Chat) return undefined;
      if (!selectionAreaCache.has(kind)) {
        selectionAreaCache.set(kind, getSelectionArea(kind));
      }
      return selectionAreaCache.get(kind);
    },
  };
  const mouse = useFullscreenMouse({
    areas: selectionAreas,
    onWheel: (rows) => {
      if (!history) {
        transcript.scroll(rows);
      } else if (rows !== 0) {
        history.page(
          rows > 0
            ? TranscriptHistoryDirection.Older
            : TranscriptHistoryDirection.Newer
        );
      }
    },
    // The transcript starts on the screen's first row. A click on a target
    // below it is the target's even when it does nothing, so a click that
    // places the cursor in the draft never opens a link typed there.
    onPress: (event) => {
      if (event.row >= transcriptRows) {
        return pressMouseTarget(mouseTargets, event.column, event.row);
      }
      return !history && transcript.click(event.row);
    },
    // An open call's call rows still fold it, except on a link drawn there.
    linksWinAt: (_column, row) =>
      row < transcriptRows && !history && transcript.linksWinAt(row),
    // A pinned prompt's options are remounted for each request, so the
    // target an answered one leaves is gone when the next draws there. A
    // transcript row's is its fold, which new rows can scroll away.
    getPressTarget: (column, row) => {
      if (row >= transcriptRows) {
        return getMouseTargetAt(mouseTargets, column, row);
      }
      return history ? undefined : transcript.getClickKey(row);
    },
    // Only the pinned rows hold targets, so a move over the transcript is off
    // them all without looking.
    onPointerMove: (cell) => {
      if (cell.row >= transcriptRows) return promptHover.move(cell);
      promptHover.leave();
      return false;
    },
    getPressHover: (column, row) => {
      if (row >= transcriptRows) {
        return getMouseTargetHover(mouseTargets, column, row);
      }
      if (history) return undefined;
      const lines = transcript.getClickLines(row);
      if (lines === 'newer') {
        const { label, before } = getLeadChatNewerRule(width, transcript.newer);
        return [
          {
            row,
            start: before + 1,
            end: Math.min(width - 1, before + displayWidth(label)),
          },
        ];
      }
      return lines.length > 0
        ? lines.map((line) => ({ row: line, start: 0, end: chatWidth - 1 }))
        : undefined;
    },
    getKnownPullRequestUrls: () => {
      if (history) return [];
      if (pullRequestUrlsRef.current?.items !== items) {
        pullRequestUrlsRef.current = {
          items,
          urls: getTranscriptPullRequestUrls(items),
        };
      }
      return pullRequestUrl === undefined
        ? pullRequestUrlsRef.current.urls
        : [pullRequestUrl, ...pullRequestUrlsRef.current.urls];
    },
    setNotice,
  });
  // A page keeps the line it ended on, under the newer-lines notice.
  const page = Math.max(1, transcriptRows - 2);
  const pinnedFields = useTextFieldWatch();
  useKeypressHandler(
    (event) => {
      if (
        promptTakesAltArrows &&
        (matchKeyboardChord(event, 'alt-arrow-up') ||
          matchKeyboardChord(event, 'alt-arrow-down'))
      ) {
        return false;
      }
      if (
        openHistory &&
        transcript.atOldest &&
        matchKeyboardChord(event, 'alt-arrow-up')
      ) {
        // The history opens at its newest page, so leaving it lands on the
        // newest rows.
        if (openHistory()) transcript.followNewest();
        return true;
      }
      if (
        handleTranscriptKey(event, transcript, {
          page,
          scrolledBack: transcript.isScrolled,
          ctrlHomeEndTaken: () =>
            pinnedFields.textFieldFocused() || ctrlHomeEndTaken(),
          endTaken: () =>
            pinnedFields.textFieldHoldsText() || ctrlHomeEndTaken(),
          shiftDownTaken: () =>
            pinnedTakesDown() ||
            pinnedFields.textFieldHoldsText() ||
            ctrlHomeEndTaken(),
        })
      ) {
        return true;
      }
      if (!promptTakesCtrlO && matchKeyboardChord(event, 'ctrl-o')) {
        transcript.cycleFolds();
        return true;
      }
      return false;
    },
    // History pages take the transcript's keys in the app.
    { layer: KeypressLayer.Navigation, isActive: takesKeys && !history }
  );

  // The pinned rows get what the transcript's fewest rows leave, so a prompt
  // that sizes itself to the terminal fits them rather than losing its top.
  const pinnedBounds = useMemo(
    () => ({
      width,
      height: getFullscreenPinnedRows(height),
    }),
    [width, height]
  );

  return (
    <Box
      width={width}
      height={height}
      flexDirection="column"
      paintCells={mouse.paint}
    >
      <MousePointerHover hover={mouse.hover} />
      <MouseSelectionRedraw selection={mouse.selection} />
      <Box
        ref={transcriptRef}
        flexGrow={1}
        flexBasis={0}
        minHeight={FULLSCREEN_MIN_TRANSCRIPT_ROWS}
        flexDirection="column"
        overflow="hidden"
      >
        {history ? (
          <Box
            flexGrow={1}
            flexBasis={0}
            flexDirection="column"
            justifyContent="flex-end"
            overflow="hidden"
          >
            {history.panel}
          </Box>
        ) : (
          <>
            <Box
              flexGrow={1}
              flexBasis={0}
              flexDirection="column"
              // A short or scrolled transcript starts at the top; one
              // following its newest rows gives up its oldest when the box
              // is shorter than the rows built for it.
              justifyContent={
                transcript.short || transcript.newer > 0
                  ? 'flex-start'
                  : 'flex-end'
              }
              overflow="hidden"
            >
              <MouseRowSourcesContext.Provider value={transcript.rowSources}>
                {groupLeadChatRows(transcript.rows).map((segment) => (
                  // Keyed by unit and kind, so new rows keep each unit mounted.
                  <LeadChatSegmentRows
                    key={`${segment.unit.key}:${segment.kind}`}
                    segment={segment}
                    width={chatWidth}
                    awaitingApproval={waitingToolIds}
                    repaintKey={repaintKey}
                    onDrawnRows={transcript.reportDrawnRows}
                  />
                ))}
              </MouseRowSourcesContext.Provider>
            </Box>
            {transcript.newer > 0 && (
              <NewerLinesNotice width={width} count={transcript.newer} />
            )}
          </>
        )}
      </Box>
      <ReportRows target={transcriptRef} onRows={setTranscriptBoxRows} />
      {onTranscriptRows && (
        <ReportRows target={transcriptRef} onRows={onTranscriptRows} />
      )}
      <Box
        flexShrink={1}
        flexDirection="column"
        justifyContent="flex-end"
        overflow="hidden"
      >
        <Box ref={pinnedRef} flexShrink={0} width="100%">
          <TerminalDimensionsOverrideContext.Provider value={pinnedBounds}>
            <MouseTargetsContext.Provider value={mouseTargets}>
              <KeypressContext.Provider value={pinnedFields.keypress}>
                {pinned}
              </KeypressContext.Provider>
            </MouseTargetsContext.Provider>
          </TerminalDimensionsOverrideContext.Provider>
        </Box>
      </Box>
    </Box>
  );
});
