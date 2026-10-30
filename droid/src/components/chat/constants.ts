/**
 * Constants for chat components
 */

import PropTypes from 'prop-types';

export const TEXT_RANGES_PROP_TYPE = PropTypes.arrayOf(
  PropTypes.shape({
    start: PropTypes.number.isRequired,
    end: PropTypes.number.isRequired,
  }).isRequired
).isRequired;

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
  'Press Ctrl+O to toggle detailed view',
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
  'Press Alt/Option+X to disable auto-compress',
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
