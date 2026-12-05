import {
  COMMAND_SUGGESTIONS_MAX_ROWS,
  DEFAULTS,
} from '@/components/chat/constants';
import type { RenderedInputRegion } from '@/components/chat/types';
import { isWindowsLike } from '@/utils/isWsl';

const INPUT_VIEWPORT_SAFETY_ROWS = 8;
const INPUT_VIEWPORT_CHROME_ROWS = 2;
const INPUT_VIEWPORT_INDICATOR_ROWS = 2;
const MIN_INPUT_VIEWPORT_ROWS = 3;
/**
 * Reserved unconditionally: whether the row below the input carries a hint
 * depends on the draft being clipped, which is only known once this budget has
 * been applied. Like the other sibling reserves it bounds the available rows
 * rather than the ratio cap, so it is not counted against the input's share.
 */
const INPUT_HINT_ROWS = 1;
const ACTIVE_INPUT_MAX_HEIGHT_RATIO = 0.33;
const IDLE_INPUT_MAX_HEIGHT_RATIO = 0.9;
const ACTIVE_PLAN_MAX_HEIGHT_RATIO = 0.1;
const IDLE_PLAN_TOTAL_MAX_HEIGHT_RATIO = 0.95;
const IDLE_PLAN_MIN_HEIGHT_RATIO = 0.05;
const MIN_PLAN_ROWS = 2;
const FILE_SUGGESTIONS_RESERVED_ROWS = 10;
const LOADING_SUGGESTIONS_RESERVED_ROWS = 1;
const IMAGE_ATTACHMENTS_RESERVED_ROWS = 3;
/**
 * Rows the bottom-anchored chrome claims around the input while a turn streams:
 * status/spinner line, input box borders, hint row, a pinned-plan slice, and
 * the anti-wipe gap. Deliberately generous: undercounting lets the live tail
 * push the frame to `terminalRows` and trip Ink's scrollback-erasing repaint.
 */
const STREAMING_LIVE_TAIL_CHROME_ROWS = 8;
const MIN_STREAMING_LIVE_TAIL_ROWS = 2;
/**
 * Fixed upper bound on the live tail. Finished lines of a streaming block
 * commit to Static at safe markdown boundaries, so the remainder is usually a
 * few rows; the cap only bites when no boundary exists yet (open code fence,
 * one long paragraph). Small so the tail never pushes history off the top.
 */
const STREAMING_LIVE_TAIL_MAX_ROWS = 10;
// Navigation footer, input/status/help chrome, and the anti-wipe gap. The page
// label shares the navigation footer, so it does not consume a separate row.
const TRANSCRIPT_HISTORY_CHROME_ROWS = 7;
const TRANSCRIPT_HISTORY_STATUS_SAFETY_ROWS = 1;
/** The history navigation footer and the blank row above it. */
const TRANSCRIPT_HISTORY_FOOTER_ROWS = 2;
/**
 * The row Ink leaves for the cursor below a frame shorter than the terminal;
 * a frame that fills the terminal switches Ink to its fullscreen repaint.
 */
const INK_CURSOR_ROWS = 1;
const MIN_TRANSCRIPT_HISTORY_ROWS = 3;

interface InputFrameLayout {
  hasBorder: boolean;
  horizontalColumns: number;
  paddingX: number;
  paddingY: number;
}

/**
 * The single owner of the input frame vocabulary, so every consumer renders
 * the same chrome. Windows-like terminals use padding instead of Ink's
 * rounded border.
 */
export function resolveInputFrameLayout(
  windowsLike: boolean
): InputFrameLayout {
  const paddingX = 1;
  const hasBorder = !windowsLike;
  return {
    hasBorder,
    horizontalColumns: paddingX * 2 + (hasBorder ? 2 : 0),
    paddingX,
    paddingY: windowsLike ? 1 : 0,
  };
}

/**
 * The columns the composer's frame takes on each side, inside which it
 * draws its prompt.
 */
export function getComposerFrameInset(): number {
  const frame = resolveInputFrameLayout(isWindowsLike());
  return (frame.hasBorder ? 1 : 0) + frame.paddingX;
}

/** Inner text width of the chat composer for a terminal width. */
export function calculateChatInputMaxLineWidth(width?: number): number {
  return width ? Math.max(width - 10, 1) : 80;
}

/**
 * Help footer (1 row) plus the status line, which wraps by width (~2 rows at
 * 120 cols). Over-reserving is free: the frame shrinking at handoff moves
 * nothing, only growth scrolls.
 */
export function resolveStartupFooterReservedRows(width: number): number {
  return 1 + Math.min(5, Math.max(2, Math.ceil(280 / Math.max(1, width))));
}

function normalizeTerminalHeight(terminalHeight?: number): number {
  return terminalHeight !== undefined && Number.isFinite(terminalHeight)
    ? Math.max(1, Math.floor(terminalHeight))
    : DEFAULTS.VIEWPORT_HEIGHT;
}

/**
 * Measures the input region rendered into the shared viewport. The input
 * budget reserves both potential overflow-indicator rows and the hint row
 * before selecting content rows; this measurement adds back only the ones
 * actually shown, plus the vim mode indicator row when vim keybindings are on.
 */
export function measureRenderedInputRegion({
  contentRows,
  hasBelowInputRow,
  hasHiddenRowsAbove,
  hasHiddenRowsBelow,
  hasVimModeRow = false,
}: {
  contentRows: number;
  hasBelowInputRow: boolean;
  hasHiddenRowsAbove: boolean;
  hasHiddenRowsBelow: boolean;
  hasVimModeRow?: boolean;
}): RenderedInputRegion {
  return {
    rows:
      Math.max(0, Math.floor(contentRows)) +
      Number(hasHiddenRowsAbove) +
      Number(hasHiddenRowsBelow) +
      Number(hasBelowInputRow) +
      Number(hasVimModeRow),
  };
}

/** Resolves the chat input content rows available for the current agent state. */
export function resolveChatInputMaxVisibleRows({
  terminalHeight,
  isAgentActive,
  hasImageAttachments,
  isLoadingSuggestions,
  showCommands,
  showSuggestions,
}: {
  terminalHeight?: number;
  isAgentActive: boolean;
  hasImageAttachments: boolean;
  isLoadingSuggestions: boolean;
  showCommands: boolean;
  showSuggestions: boolean;
}): number {
  const normalizedTerminalHeight = normalizeTerminalHeight(terminalHeight);
  const suggestionsReserve = showSuggestions
    ? FILE_SUGGESTIONS_RESERVED_ROWS
    : showCommands
      ? COMMAND_SUGGESTIONS_MAX_ROWS
      : isLoadingSuggestions
        ? LOADING_SUGGESTIONS_RESERVED_ROWS
        : 0;
  const siblingReserve =
    suggestionsReserve +
    INPUT_HINT_ROWS +
    (hasImageAttachments ? IMAGE_ATTACHMENTS_RESERVED_ROWS : 0);
  const availableViewportRows =
    normalizedTerminalHeight -
    INPUT_VIEWPORT_SAFETY_ROWS -
    INPUT_VIEWPORT_CHROME_ROWS -
    siblingReserve;
  const viewportRatioRows = Math.floor(
    normalizedTerminalHeight *
      (isAgentActive
        ? ACTIVE_INPUT_MAX_HEIGHT_RATIO
        : IDLE_INPUT_MAX_HEIGHT_RATIO)
  );
  const maxViewportRows = Math.max(
    MIN_INPUT_VIEWPORT_ROWS,
    Math.min(availableViewportRows, viewportRatioRows)
  );

  return Math.max(1, maxViewportRows - INPUT_VIEWPORT_INDICATOR_ROWS);
}

/**
 * Caps the live (dynamic) transcript tail while assistant text or thinking is
 * streaming progressively in the normal chat view: the smaller of a fixed
 * cap and what the viewport leaves after the input chrome. Without a bound a
 * streamed row that reaches the terminal height makes Ink repaint through
 * its scrollback-erasing path and the bottom of the block never lands
 * (CLI-619). Shorter tails keep their natural height; the window is
 * bottom-anchored downstream so the newest rows stay visible.
 */
export function resolveStreamingLiveTailMaxRows({
  terminalHeight,
  renderedInputRegion,
}: {
  terminalHeight?: number;
  renderedInputRegion: RenderedInputRegion;
}): number {
  const normalizedTerminalHeight = normalizeTerminalHeight(terminalHeight);
  const normalizedInputRegionRows = Math.max(
    0,
    Math.floor(renderedInputRegion.rows)
  );
  const viewportRows = Math.max(
    MIN_STREAMING_LIVE_TAIL_ROWS,
    normalizedTerminalHeight -
      normalizedInputRegionRows -
      STREAMING_LIVE_TAIL_CHROME_ROWS
  );
  return Math.min(STREAMING_LIVE_TAIL_MAX_ROWS, viewportRows);
}

/**
 * Rows available to the durable-history viewport while the normal input remains
 * interactive. Once the input area below the history is measured, the viewport
 * gets what that area, the history footer and the cursor row leave, so status,
 * plan and queue rows shown during a turn never push the frame to the terminal
 * height. Until then a fixed reserve covers the history navigation hint, input
 * borders, status/footer rows, and the anti-wipe gap. Either way one row is
 * held back for a status line that appears before the next measurement.
 */
export function resolveTranscriptHistoryMaxRows({
  terminalHeight,
  renderedInputRegion,
  inputAreaRows,
}: {
  terminalHeight?: number;
  renderedInputRegion: RenderedInputRegion;
  inputAreaRows?: number;
}): number {
  const normalizedTerminalHeight = normalizeTerminalHeight(terminalHeight);
  if (inputAreaRows !== undefined) {
    return Math.max(
      MIN_TRANSCRIPT_HISTORY_ROWS,
      normalizedTerminalHeight -
        Math.max(0, Math.floor(inputAreaRows)) -
        TRANSCRIPT_HISTORY_FOOTER_ROWS -
        INK_CURSOR_ROWS -
        TRANSCRIPT_HISTORY_STATUS_SAFETY_ROWS
    );
  }
  const normalizedInputRegionRows = Math.max(
    0,
    Math.floor(renderedInputRegion.rows)
  );
  return Math.max(
    MIN_TRANSCRIPT_HISTORY_ROWS,
    normalizedTerminalHeight -
      normalizedInputRegionRows -
      TRANSCRIPT_HISTORY_CHROME_ROWS -
      TRANSCRIPT_HISTORY_STATUS_SAFETY_ROWS
  );
}

/**
 * Rows the durable-history viewport gets in the fullscreen chat: its
 * transcript area's, less the `footerRows` the history footer takes there,
 * and at least one. The alternate screen has no cursor row or late status
 * line to hold rows back for.
 */
export function resolveFullscreenTranscriptHistoryMaxRows(
  transcriptRows: number,
  footerRows: number
): number {
  return Math.max(1, Math.floor(transcriptRows) - footerRows);
}

/**
 * Resolves pinned-plan content rows from the same terminal-height basis as the
 * input budget. The idle shared pool already leaves room for surrounding UI.
 */
export function resolvePinnedTodoMaxRows({
  terminalHeight,
  isAgentActive,
  renderedInputRegion,
}: {
  terminalHeight?: number;
  isAgentActive: boolean;
  renderedInputRegion: RenderedInputRegion;
}): number {
  const normalizedTerminalHeight = normalizeTerminalHeight(terminalHeight);
  if (isAgentActive) {
    return Math.max(
      MIN_PLAN_ROWS,
      Math.floor(normalizedTerminalHeight * ACTIVE_PLAN_MAX_HEIGHT_RATIO)
    );
  }

  const idlePlanFloor = Math.max(
    MIN_PLAN_ROWS,
    Math.floor(normalizedTerminalHeight * IDLE_PLAN_MIN_HEIGHT_RATIO)
  );
  // This is the complete input-plus-plan budget. Do not subtract the input's
  // safety, chrome, or sibling reserves again when allocating the remainder.
  const sharedViewportRows = Math.floor(
    normalizedTerminalHeight * IDLE_PLAN_TOTAL_MAX_HEIGHT_RATIO
  );
  const normalizedInputRegionRows = Math.max(
    0,
    Math.floor(renderedInputRegion.rows)
  );

  return Math.max(
    idlePlanFloor,
    sharedViewportRows - normalizedInputRegionRows
  );
}
