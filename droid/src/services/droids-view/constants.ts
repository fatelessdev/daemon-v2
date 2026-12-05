import { PullRequestFieldGroup } from '@factory/common/api/pull-requests';

import { DroidGroup } from '@/services/droids-view/enums';
import type {
  CatalogLoadState,
  DroidPreview,
  PullRequestStatus,
} from '@/services/droids-view/types';

/** The order status groups are listed in, and subagents under their droid. */
export const DROID_GROUP_ORDER: readonly DroidGroup[] = [
  DroidGroup.NeedsAttention,
  DroidGroup.Working,
  DroidGroup.Ready,
  DroidGroup.Unavailable,
  DroidGroup.Archived,
];

/** Ready droids kept listed (and their sessions kept open), newest first. */
export const DROIDS_VIEW_READY_LIMIT = 20;

/** One shared object, since droids compare previews by reference. */
export const EMPTY_PREVIEW: DroidPreview = {
  text: '',
  toolName: null,
  awaitingFirstStep: false,
};

/**
 * Idle droids other clients started are listed when they were active this
 * recently; "Load older" reaches further back.
 */
export const DROIDS_VIEW_ELSEWHERE_WINDOW_MS = 48 * 60 * 60 * 1000;

/** Idle droids a status group or machine shows before "Show more". */
export const DROIDS_VIEW_IDLE_DISPLAY_LIMIT = 5;

/**
 * Top-level droids other clients started that are listed however old: when
 * fewer were active in the window, the newest older ones fill in, so the list
 * isn't left empty behind "Load older".
 */
export const DROIDS_VIEW_ELSEWHERE_MIN_LISTED = DROIDS_VIEW_IDLE_DISPLAY_LIMIT;

/** Hidden idle droids one "Show more" reveals. */
export const DROIDS_VIEW_SHOW_MORE_STEP = 10;

/** The load state while nothing is loading and nothing older remains. */
export const IDLE_CATALOG_LOAD_STATE: CatalogLoadState = {
  loading: false,
  relisted: false,
  older: undefined,
};

/**
 * Prefix of the placeholder machine id a template launch carries until its
 * computer exists.
 */
export const TEMPLATE_LAUNCH_MACHINE_ID_PREFIX = 'template:';

/**
 * Pages of the backend session list a full read reads at most; other reads
 * read the first page only.
 */
export const DROIDS_VIEW_BACKEND_SESSION_PAGE_LIMIT = 3;

/**
 * How long a relist waits for the inventory's first computer list before
 * placing backend rows on the machines it knows so far.
 */
export const DROIDS_VIEW_MACHINES_LOAD_WAIT_MS = 10_000;

/**
 * A view entered again this soon after a full read of the backend list
 * reads its first page only.
 */
export const DROIDS_VIEW_RECENT_FULL_READ_MS = 60_000;

/**
 * How long opening a droid runs before its row says what it waits on, its
 * machine or its session, so a droid that opens at once doesn't flash it.
 */
export const DROIDS_VIEW_LOADING_SESSION_DELAY_MS = 150;

/** How long opening a droid runs before its row says it is still trying. */
export const DROIDS_VIEW_OPEN_STILL_TRYING_MS = 10_000;

/**
 * How long after a dial that ignores a recent failure the same machine is
 * dialed that way again: the relay limits how often a client connects.
 */
export const DROIDS_VIEW_WARM_RETRY_GAP_MS = 30_000;

/**
 * How long a session started ahead of the composer's first message is
 * handed to a new droid: kept under its machine's daemon's default timeout
 * for idle sessions, so the session handed over is still open.
 */
export const DROIDS_VIEW_PRE_INIT_TTL_MS = 25 * 60_000;

/**
 * At most this many of the latest idle droids the view lists have the open
 * view wake their computers and load them ahead of being opened, as it does
 * for every droid that works or waits. Each one its daemon has closed starts
 * a worker there.
 */
export const DROIDS_VIEW_IDLE_PRELOAD_LIMIT = 5;

/**
 * How long typing in the Droids view's filter pauses before the backend
 * lists are searched for older droids.
 */
export const DROIDS_VIEW_SEARCH_DEBOUNCE_MS = 300;

/**
 * Characters a filter needs before the backend lists are searched: shorter
 * text matches most sessions, so the loaded list already answers it.
 */
export const DROIDS_VIEW_SEARCH_MIN_CHARS = 3;

/**
 * How long rows stay on screen before the view dials their machines, so
 * scrolling past rows doesn't dial them.
 */
export const DROIDS_VIEW_ON_SCREEN_DIAL_DELAY_MS = 300;

/** How often the open view reads the first page of the backend list. */
export const DROIDS_VIEW_CATALOG_REFRESH_MS = 60_000;

/** How long a backend list page read waits before it fails. */
export const DROIDS_VIEW_BACKEND_PAGE_TIMEOUT_MS = 15_000;

/** How often the open view checks that Factory's backend answers. */
export const DROIDS_VIEW_REACHABILITY_CHECK_MS = 5_000;

/** How long a check that the backend answers waits before it fails. */
export const DROIDS_VIEW_REACHABILITY_TIMEOUT_MS = 4_000;

/** Failed checks in a row before the view says it can't reach Factory. */
export const DROIDS_VIEW_OFFLINE_AFTER_FAILURES = 2;

/**
 * Notifications for droids nobody listed read the first page of the backend
 * list once after this wait.
 */
export const DROIDS_VIEW_UNKNOWN_DROID_READ_MS = 1_000;

/**
 * Preview reads in flight at once; each reads a transcript from its daemon
 * or the backend.
 */
export const DROIDS_VIEW_PREVIEW_CONCURRENCY = 2;

/**
 * Assistant steps a transcript preview read asks for, so a turn stopped at
 * a tool call still reaches the reply before it.
 */
export const DROIDS_VIEW_PREVIEW_READ_LIMIT = 6;

/** Characters of a droid's latest response kept for its preview line. */
export const DROIDS_VIEW_PREVIEW_MAX_CHARS = 400;

/**
 * How long a new untitled droid shows "Generating title…" before its first
 * message stands in, in case generation fails.
 */
export const DROIDS_VIEW_TITLE_WAIT_MS = 10_000;

/**
 * How often a view that lists sessions on remote machines relists them
 * while one of the machines is starting, not listed yet, or not connected
 * with an active session on it, so it follows that session soon.
 */
export const LIVE_REMOTE_RELIST_UNCONNECTED_MS = 15_000;

/**
 * The same while one is paused, so a session that wakes it is noticed
 * within a minute; the relist never wakes it.
 */
export const LIVE_REMOTE_RELIST_PAUSED_MS = 60_000;

/** The same once every machine is connected and pushes its changes. */
export const LIVE_REMOTE_RELIST_CONNECTED_MS = 5 * 60_000;

/** How often held pull requests are reread. */
export const PULL_REQUEST_STATUS_POLL_INTERVAL_MS = 60_000;

/** A hold within this long of the last read of every held pull request shows it without reading again. */
export const PULL_REQUEST_STATUS_FRESH_MS = 15_000;

/** How often a hold looks for pull requests no read has asked about yet. */
export const PULL_REQUEST_STATUS_NEW_URL_CHECK_MS = 1_000;

/** What is known of pull requests before any read. */
export const EMPTY_PULL_REQUEST_STATUS: PullRequestStatus = {
  metadataByUrl: new Map(),
  readUrls: new Set(),
  failed: false,
};

/** What is known of pull requests nothing can read: only what sessions recorded. */
export const UNREADABLE_PULL_REQUEST_STATUS: PullRequestStatus = {
  ...EMPTY_PULL_REQUEST_STATUS,
  unreadable: true,
};

/** The groups pull requests are read with besides `core`: comment totals and checks. */
export const PULL_REQUEST_STATUS_FIELDS: readonly PullRequestFieldGroup[] = [
  PullRequestFieldGroup.Stats,
  PullRequestFieldGroup.Status,
];

/** The file under the Factory home's state directory that keeps seen droids. */
export const DROIDS_SEEN_FILE_NAME = 'droids-seen.json';

/** The seen droids file format this build reads and writes. */
export const DROIDS_SEEN_FORMAT_VERSION = 1;

/** The file under the Factory home's cache directory that keeps environment names. */
export const ENVIRONMENT_NAMES_FILE_NAME = 'droids-view-environment-names.json';

/**
 * Seen droids the file keeps; older ones fold into its baseline, so they
 * stay seen.
 */
export const DROIDS_SEEN_MAX_ENTRIES = 2000;

/**
 * The backend's latest messages of an archived droid searched for the newest
 * message on its template computer, which Cloud Sync must hold before the
 * computer is deleted. More than one, since the two can order messages
 * written at nearly the same time differently.
 */
export const TEMPLATE_COMPUTER_SYNC_CHECK_MESSAGES = 20;

/**
 * Sessions read from an archived droid's template computer to check that it
 * holds only the droid and its subagents. A computer with more is kept.
 */
export const TEMPLATE_COMPUTER_SESSION_LIMIT = 100;
