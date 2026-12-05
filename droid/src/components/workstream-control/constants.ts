import { PullRequestFieldGroup } from '@factory/common/api/pull-requests';

/** Below this size the frame shows a resize notice instead of the panes. */
export const WORKSTREAM_CONTROL_MIN_WIDTH = 60;
export const WORKSTREAM_CONTROL_MIN_HEIGHT = 16;

/**
 * Narrower than this, the Overview shows one side at a time: the
 * orchestrator, or the sidebar of agents and pull requests.
 */
export const WORKSTREAM_CONTROL_TWO_COLUMN_MIN_WIDTH = 120;

/**
 * Share of the frame width the orchestrator pane takes in two-column mode,
 * before the sidebar's width limits apply.
 */
export const WORKSTREAM_CONTROL_SPLIT_RATIO = 0.55;

export const WORKSTREAM_CONTROL_SIDEBAR_MIN_WIDTH = 52;
export const WORKSTREAM_CONTROL_SIDEBAR_MAX_WIDTH = 100;

/**
 * A dragged split leaves the orchestrator pane at least this many columns:
 * room for the composer's prompt and cursor, and for its autonomy label.
 */
export const WORKSTREAM_CONTROL_DRAGGED_MIN_LEAD_WIDTH = 41;

/**
 * A dragged split leaves the sidebar at least this many columns, for each
 * list's row to keep its glyphs and truncate its text.
 */
export const WORKSTREAM_CONTROL_DRAGGED_MIN_SIDEBAR_WIDTH = 30;

/** A dragged rule leaves each section at least its heading rows and a row. */
export const WORKSTREAM_CONTROL_DRAGGED_MIN_ROWS = 3;

/** Top border, header, divider. */
export const WORKSTREAM_CONTROL_TOP_ROWS = 3;

/** The frame row of the header, whose one target is the notice of what waits on the user. */
export const WORKSTREAM_CONTROL_HEADER_ROW = 1;

/** Footer divider, hints row, bottom border. */
export const WORKSTREAM_CONTROL_FOOTER_ROWS = 3;

/** A pane's tab row and the rule under it. */
export const WORKSTREAM_CONTROL_TAB_BAR_ROWS = 2;

/**
 * Agents' tab labels shorten to these widths in turn, before the left
 * pane's tab bar scrolls.
 */
export const WORKSTREAM_CONTROL_TAB_LABEL_WIDTHS: readonly number[] = [18, 12];

/** An agent's tab: the row under its tab bar on where it runs and how it does, and a blank row. */
export const WORKSTREAM_CONTROL_AGENT_DETAILS_ROWS = 2;

/** The most columns a footer hint gives the name of the tab it returns to. */
export const WORKSTREAM_CONTROL_HINT_TAB_NAME_WIDTH = 20;

/** An Overview section's heading row and the row under it. */
export const WORKSTREAM_CONTROL_SECTION_HEADING_ROWS = 2;

/** The lead's banner and the blank row under it. */
export const WORKSTREAM_CONTROL_BANNER_ROWS = 2;

/** The composer's rows, frame included, until it is first measured. */
export const WORKSTREAM_CONTROL_COMPOSER_ROWS = 3;

/**
 * The rows a composer notice may always wrap to, so a refusal's reason stays
 * whole; a taller pane gives a longer notice more.
 */
export const WORKSTREAM_CONTROL_NOTICE_MAX_ROWS = 3;

/** The Overview's agents keep at least their heading rows and two rows. */
export const WORKSTREAM_CONTROL_MIN_AGENTS_ROWS = 4;

/** The Overview's pull requests keep at least their heading rows and a row. */
export const WORKSTREAM_CONTROL_MIN_PULL_REQUEST_ROWS = 3;

/**
 * Rows the Overview's pull requests grow to, heading included, before they
 * take more only while the agents still fit theirs.
 */
export const WORKSTREAM_CONTROL_PULL_REQUEST_ROWS = 8;

/** The Overview shows pull requests only with at least this many rows under its tab bar. */
export const WORKSTREAM_CONTROL_PULL_REQUESTS_MIN_SIDEBAR_ROWS = 20;

/**
 * How long the selection rests on a participant before its Cloud Sync copy
 * is read, or, idle with a copy that can't show it, its session loads live,
 * so moving through the list doesn't read or start a worker for every agent
 * passed.
 */
export const WORKSTREAM_CONTROL_SESSION_LOAD_DELAY_MS = 250;

/** Live loads the Overview runs at once; the focused participant's goes first. */
export const WORKSTREAM_CONTROL_LIVE_LOAD_CONCURRENCY = 3;

/** Messages per read of Cloud Sync's copy of a transcript. */
export const WORKSTREAM_CONTROL_SYNCED_PAGE_SIZE = 50;

/**
 * Waits before each read again of a stored copy that lagged the messages its
 * session heard live; the last repeats until the copy catches up.
 */
export const WORKSTREAM_CONTROL_LAGGING_READ_BACKOFF_MS = [
  10_000, 30_000, 60_000,
] as const;

/** A pull request row's number starts after its state glyph and a space. */
export const WORKSTREAM_CONTROL_PR_REFERENCE_COLUMN = 2;

/** Between a pull request row's columns. */
export const WORKSTREAM_CONTROL_PR_COLUMN_GAP = 2;

/** The narrowest title a pull request row keeps before dropping columns. */
export const WORKSTREAM_CONTROL_PR_MIN_TITLE_WIDTH = 16;

/**
 * Read besides the pull request store's default groups: the counts for the
 * checks bar, and the head commit the PRs tab keys its details by.
 */
export const WORKSTREAM_CONTROL_PULL_REQUEST_FIELDS: readonly PullRequestFieldGroup[] =
  [PullRequestFieldGroup.Checks, PullRequestFieldGroup.Revision];

/**
 * The PRs tab's list shows this many pull requests at least, as long as the
 * details keep {@link WORKSTREAM_CONTROL_PR_DETAILS_MIN_ROWS}.
 */
export const WORKSTREAM_CONTROL_PR_TAB_MIN_LIST_ROWS = 3;

/**
 * The PRs tab's details keep at least this many rows under the list: the
 * title and a summary row for each section. Short terminals fold the
 * details to these before the list scrolls.
 */
export const WORKSTREAM_CONTROL_PR_DETAILS_MIN_ROWS = 4;

/**
 * In fewer rows than this the PRs tab's details are compact: a one-row
 * title, then each section folded to its heading, with no blank rows.
 */
export const WORKSTREAM_CONTROL_PR_DETAILS_FULL_ROWS = 12;

/** The rows the PRs tab's title wraps to while the details aren't compact. */
export const WORKSTREAM_CONTROL_PR_DETAILS_TITLE_ROWS = 2;

/**
 * Checks listed before one row counts the passed ones left: failing,
 * canceled, running and queued ones always list, and passed ones fill the
 * rest.
 */
export const WORKSTREAM_CONTROL_PR_DETAILS_CHECKS = 12;

/** Files listed, the row counting the rest included. */
export const WORKSTREAM_CONTROL_PR_DETAILS_FILES = 5;

/** Between the two columns of checks. */
export const WORKSTREAM_CONTROL_PR_DETAILS_CHECK_GAP = 3;

/** Each changed file's bar of added and deleted lines, in cells. */
export const WORKSTREAM_CONTROL_PR_DETAILS_BAR_CELLS = 8;

/** Narrower than this, the changed files drop their bars. */
export const WORKSTREAM_CONTROL_PR_DETAILS_BAR_MIN_WIDTH = 44;

/**
 * How long the PRs tab's selection rests on a pull request before its
 * checks, reviews and files are read, so moving through the list doesn't
 * read every one passed.
 */
export const WORKSTREAM_CONTROL_PR_DETAILS_READ_DELAY_MS = 300;
