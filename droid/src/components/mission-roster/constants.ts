import { STANDARD_MENU_VISIBLE_ROW_COUNT } from '@/components/common/constants';
import { MODEL_SELECTOR_CHROME_ROWS } from '@/panes/constants';

/**
 * Rows around the list: title and its gap, the filter and the gap under it,
 * hints and their gap. A pinned lead adds its rows and a gap of its own.
 */
export const MISSION_ROSTER_CHROME_ROWS = 6;

/** The title row, with the tabs, and its gap, within MISSION_ROSTER_CHROME_ROWS. */
export const MISSION_ROSTER_HEADER_ROWS = 2;

/** The filter and the gap under it, within MISSION_ROSTER_CHROME_ROWS. */
export const MISSION_ROSTER_FILTER_ROWS = 2;

/** An agent's title and preview. */
export const MISSION_ROSTER_AGENT_ROWS = 2;

/** The pane's round border. */
export const MISSION_ROSTER_PANE_BORDER_ROWS = 2;

/**
 * How much of the rows around the roster pane it may take: most of them while
 * the main agent is idle, less while a turn streams so the transcript stays in
 * view. Never so little that one agent's title and preview (2 rows) drop out
 * under the pinned lead and its gap (3 rows); the rest scroll.
 */
export const MISSION_ROSTER_PANE_MAX_SHARE = {
  idle: 0.7,
  running: 0.4,
  minRows: MISSION_ROSTER_PANE_BORDER_ROWS + MISSION_ROSTER_CHROME_ROWS + 3 + 2,
};

/** The pane's round border and its padding on each side. */
export const MISSION_ROSTER_PANE_CHROME_COLUMNS = 4;

/** A stop or rename dialog's gap above it and its round border. */
export const MISSION_ROSTER_DIALOG_CHROME_ROWS = 3;

/** A dialog's round border and padding, drawn as the pane's are. */
export const MISSION_ROSTER_DIALOG_CHROME_COLUMNS =
  MISSION_ROSTER_PANE_CHROME_COLUMNS;

/** The rename dialog's title and its one-line editor. */
export const MISSION_ROSTER_RENAME_ROWS = 2;

/** The agent model picker's option that leaves the pick to each agent's machine. */
export const MISSION_SETTINGS_DEFAULT_OPTION_ID = 'mission-settings-default';

/**
 * Rows around a mission's settings: the roster's header, the gap above the
 * description, a notice row kept even when empty, and hints and their gap.
 */
export const MISSION_SETTINGS_CHROME_ROWS = 6;

/**
 * What a mission takes from Mission Defaults, under its own settings: the gap
 * above, a heading, and where agents run and the compaction budget. A short
 * terminal drops the gap.
 */
export const MISSION_SETTINGS_INHERITED_ROWS = 4;

/** A setting's picker, drawn as the model picker's pane draws it. */
export const MISSION_SETTINGS_PICKER_ROWS =
  STANDARD_MENU_VISIBLE_ROW_COUNT + MODEL_SELECTOR_CHROME_ROWS;
