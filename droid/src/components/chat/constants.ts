/**
 * Constants for chat components
 */

import PropTypes from 'prop-types';

import { PromptTokenKind } from '@/components/chat/enums';
import type { ChatInputNavigation } from '@/components/chat/types';

export const PROMPT_TOKENS_PROP_TYPE = PropTypes.arrayOf(
  PropTypes.shape({
    start: PropTypes.number.isRequired,
    end: PropTypes.number.isRequired,
    kind: PropTypes.oneOf(Object.values(PromptTokenKind)).isRequired,
  }).isRequired
).isRequired;

/** For an input whose navigation keys open nothing, so all are its own. */
export const NO_CHAT_INPUT_NAVIGATION: ChatInputNavigation = {
  openHelp: undefined,
  emptyLeft: undefined,
  droidsViewShortcut: undefined,
};

/**
 * Maximum number of lines to display in truncated diffs
 */
export const MAX_DIFF_LINES = 20;

/**
 * Terminal-row budget for one wrapped file-change preview in the detailed
 * (Ctrl+O) transcript. That transcript is written to normal scrollback via
 * <Static>, so an unbounded Create of a large file would stall layout and
 * flood the terminal history.
 */
export const DETAILED_MAX_DIFF_ROWS = 500;

/**
 * The transcript's mark before a droid's message, drawn in `COLORS.primary`;
 * every view of a droid's messages leads them with it.
 */
export const ASSISTANT_MESSAGE_MARKER = '⛬';

/** Columns before a message's text: its marker and the gap after it. */
export const ASSISTANT_MESSAGE_INSET = 3;

/** Columns before a user message's text: its accent bar and padding. */
export const USER_BUBBLE_INSET = 3;

/** Columns the transcript and the startup frame both leave around a message. */
export const MESSAGE_CONTENT_INSET = 6;

/**
 * The text persisted as a system message when a request is aborted.
 * Keep in sync with AgentLoop.ts and any UI code that checks for abort notices.
 */
export const ABORT_NOTICE_TEXT = 'Interrupted';
export const ABORT_NOTICE_DISPLAY_TEXT = '⎿ Interrupted';
export const LEGACY_ABORT_NOTICE_TEXT = ABORT_NOTICE_DISPLAY_TEXT;
export const COMMAND_SUGGESTIONS_MAX_ROWS = 6;

/**
 * How long the composer treats keystrokes as part of an ongoing paste after
 * the last pasted chunk landed. Unframed pastes (no bracketed-paste markers)
 * can deliver a trailing newline as a separate `\r` event, so an Enter inside
 * this window is ambiguous: dropped for unframed pastes, deferred to the end
 * of the window for framed ones.
 */
export const PASTE_KEY_GUARD_WINDOW_MS = 100;

/**
 * Terminal control sequences the CLI writes.
 */
export const ANSI = {
  // Terminal screen control
  EXIT_ALTERNATE_SCREEN: '\x1b[?1049l',
  ENTER_ALTERNATE_SCREEN: '\x1b[?1049h',
  SHOW_CURSOR: '\x1b[?25h',
  HIDE_CURSOR: '\x1b[?25l',
  SYNC_OUTPUT_START: '\x1b[?2026h',
  SYNC_OUTPUT_END: '\x1b[?2026l',

  // Terminal mode control
  ENABLE_FOCUS_REPORTING: '\x1b[?1004h',
  DISABLE_FOCUS_REPORTING: '\x1b[?1004l',
  ENABLE_BRACKETED_PASTE: '\x1b[?2004h',
  DISABLE_BRACKETED_PASTE: '\x1b[?2004l',
  ENABLE_COLOR_SCHEME_REPORTING: '\x1b[?2031h',
  DISABLE_COLOR_SCHEME_REPORTING: '\x1b[?2031l',
  // Button presses and wheel notches (1000), motion only while a button is
  // held (1002), in SGR form (1006). Bare motion (1003) only where pointer
  // shapes show, since it reports every cell the pointer crosses. Off resets
  // each mode On sets.
  ENABLE_MOUSE_REPORTING: '\x1b[?1000h\x1b[?1002h\x1b[?1006h',
  DISABLE_MOUSE_REPORTING: '\x1b[?1006l\x1b[?1002l\x1b[?1000l',
  ENABLE_MOUSE_HOVER_REPORTING: '\x1b[?1003h',
  DISABLE_MOUSE_HOVER_REPORTING: '\x1b[?1003l',
  // Wheel as arrow keys on the alternate screen while mouse reporting is off.
  // Most terminals that implement it default it on.
  ENABLE_ALTERNATE_SCROLL: '\x1b[?1007h',
  DISABLE_ALTERNATE_SCROLL: '\x1b[?1007l',
  // Kitty keyboard flags (disambiguate escape codes), one stack per screen.
  PUSH_KITTY_KEYBOARD: '\x1b[>1u',
  POP_KITTY_KEYBOARD: '\x1b[<u',
  ENABLE_XTERM_MODIFY_OTHER_KEYS: '\x1b[>4;1m',
  DISABLE_XTERM_MODIFY_OTHER_KEYS: '\x1b[>4;0m',
};

/**
 * Default values for components
 */
export const DEFAULTS = {
  // ChatInput defaults
  INPUT_WIDTH: 60,
  INPUT_PLACEHOLDER: '',

  // ChatFileSuggestions defaults
  MAX_SUGGESTIONS: 6,
  SHOW_HIDDEN_FILES: true,

  // ChatTextBuffer defaults
  VIEWPORT_WIDTH: 80,
  VIEWPORT_HEIGHT: 24,

  // File suggestions debounce and loading indicator
  // Debounce rapid typing to reduce redundant async work
  FILE_SUGGESTIONS_DEBOUNCE_MS: 100,
  // Delay before showing loading indicator to avoid flicker for fast completions
  FILE_SUGGESTIONS_LOADING_DELAY_MS: 200,
};

/**
 * ASCII art for the header
 */
const DROID_ASCII = `
█████████    █████████     ████████    ███   █████████
███    ███   ███    ███   ███    ███   ███   ███    ███
███    ███   ███    ███   ███    ███   ███   ███    ███
███    ███   █████████    ███    ███   ███   ███    ███
███    ███   ███    ███   ███    ███   ███   ███    ███
███    ███   ███    ███   ███    ███   ███   ███    ███
█████████    ███    ███    ████████    ███   █████████`;

/**
 * DROID block-letter logo as string array, derived from DROID_ASCII.
 */
export const DROID_HEADER_LOGO = DROID_ASCII.trim().split('\n');

/**
 * Minimal DROID logo for narrow terminals.
 * 21 chars wide, 3 lines tall.
 */
export const DROID_HEADER_LOGO_MINI = [
  '╔═══════════════════╗',
  '║     D R O I D     ║',
  '╚═══════════════════╝',
];

const FACTORY_ROUTER_TOOLTIP =
  'Select Factory Router to automatically pick the best model for each task at lower cost';

/** Shown only when /vim is available; see getRandomTooltip in HeaderFrame. */
export const VIM_TOOLTIP = 'Enable vim keybindings with /vim';

export const CTRL_O_TOOLTIP = 'Press Ctrl+O to toggle detailed view';
/** CTRL_O_TOOLTIP's wording with the two-level Ctrl+O view. */
export const CTRL_O_TWO_LEVEL_TOOLTIP =
  'Press Ctrl+O to see recent turns in full';

const MISSION_CONTROL_TOOLTIP = 'Press Ctrl+T to open Mission Control';
const MISSIONS_TOOLTIP =
  'Use /missions to start or resume complex multi-step tasks';

/** Startup tips that advertise Missions; withheld while Missions are hidden. */
export const MISSION_HEADER_TOOLTIPS: readonly string[] = [
  MISSION_CONTROL_TOOLTIP,
  MISSIONS_TOOLTIP,
];

/**
 * Practical tooltips shown randomly at startup.
 */
export const HEADER_TOOLTIPS = [
  'Press Ctrl+N to cycle AI models',
  'Use @ to mention files in your prompt',
  'Use /review to start a code review',
  CTRL_O_TOOLTIP,
  'Use /sessions to browse previous conversations',
  MISSION_CONTROL_TOOLTIP,
  'Use /settings to customize your experience',
  'Use /rewind-conversation to rewind to a previous message',
  MISSIONS_TOOLTIP,
  'Use /create-skill to teach Droid new reusable skills',
  'Use /share to share your session with your team',
  'Use /new to start a fresh session with clean context',
  'Use /copy to copy the last response to your clipboard',
  'Use /bug to report issues directly from your session',
  'Use /help to see all available commands',
  'Use /themes to customize colors and override terminal colors',
  'Press Alt/Option+X to disable auto-compact',
  'Use /context to see your context window usage breakdown',
  'Use /loop to repeat a prompt on an interval until stopped',
  'Press Ctrl+Enter to queue a message while Droid is working',
  'Press Ctrl+Shift+V to expand a truncated pasted block',
  'Press f in the model selector to favorite models',
  VIM_TOOLTIP,
  FACTORY_ROUTER_TOOLTIP,
];

/** Tips weighted to appear more often than the default weight of 1. */
export const HEADER_TOOLTIP_WEIGHTS: Record<string, number> = {
  [FACTORY_ROUTER_TOOLTIP]: 3,
};
