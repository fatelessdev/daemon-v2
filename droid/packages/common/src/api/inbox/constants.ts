import { InboxItemQueue, InboxItemType } from './enums';

export const INBOX_SCHEMA_VERSION = 1;
export const ATTENTION_EVENT_SCHEMA_VERSION = 1;

/** Upper bound on item rows per flat-queue list page. */
export const INBOX_LIST_MAX_LIMIT = 100;
export const INBOX_LIST_DEFAULT_LIMIT = 50;

/** Queues a list `mode` selects; hidden items are never listed. */
export const INBOX_LISTED_QUEUES: readonly InboxItemQueue[] = [
  InboxItemQueue.NeedsAction,
  InboxItemQueue.Updates,
];

/** Badge display cap; the API still returns the exact count. */
export const INBOX_BADGE_DISPLAY_CAP = 99;

/** Maximum events accepted in one attention-events request. */
export const ATTENTION_EVENT_BATCH_MAX = 100;
/** Maximum pending requests accepted in one attention snapshot. */
export const ATTENTION_SNAPSHOT_MAX_PENDING = 500;
/**
 * Request body cap shared by every attention ingest route (hosted and Prem)
 * so no deployment rejects a batch another accepts.
 */
export const ATTENTION_INGEST_MAX_BODY_BYTES = 256 * 1024;

/** Bound on every inbox id and key: item, dedupe, scope, request, tool call. */
export const INBOX_ID_MAX_LENGTH = 256;

/** Dedupe-key and `originId` prefix of a session mention item. */
export const INBOX_SESSION_MENTION_KEY_PREFIX = 'mention:';

/** Dedupe-key and `originId` prefix of a session reaction item. */
export const INBOX_SESSION_REACTION_KEY_PREFIX = `${InboxItemType.Reaction}:`;

/**
 * The `utm_source` every link in an inbox email carries; the web app counts
 * a landing as an email visit only when it matches, with `utm_campaign`
 * naming the template (`InboxEmailCampaign`).
 */
export const INBOX_EMAIL_UTM_SOURCE = 'inbox-email';
export const INBOX_TITLE_MAX_LENGTH = 200;
/**
 * Stored bound of `summary`, the one-line context the queue shows under an
 * item's title. Kept at the width earlier producers wrote so every stored
 * item still reads; new producers write to `INBOX_SUMMARY_LINE_MAX_LENGTH`.
 */
export const INBOX_SUMMARY_MAX_LENGTH = 280;
/**
 * What a producer writes into `summary`: a single line (the question asked,
 * the tool awaiting approval, the first line of a specification or error)
 * short enough for one queue row; the row truncates the rest. Must stay at
 * or under `INBOX_SUMMARY_MAX_LENGTH`, or a line would fail to store.
 */
export const INBOX_SUMMARY_LINE_MAX_LENGTH = 140;
/**
 * What a daemon writes into `detail`: a concise snapshot built from safe
 * fields (the questions asked, the tools awaiting approval, why a run
 * stopped), never a prompt body, tool argument, or file content. It is also
 * the bound the ingest routes enforce on the attention wire: a daemon
 * writing past what a deployed server accepts has that event rejected, so
 * raising it is a server change first and a daemon change only once every
 * server carries it.
 */
export const ATTENTION_DISPLAY_DETAIL_MAX_LENGTH = 2_000;
/**
 * Machine, folder, and workstream display names: one path segment, hostname,
 * or title, truncated by the producer when the source allows longer text.
 */
export const INBOX_ORIGIN_LABEL_MAX_LENGTH = 128;
/**
 * Display name of the person who resolved a request, as the daemon read it
 * from the answering connection's verified identity. A snapshot, not a
 * lookup key: the user id beside it is.
 */
export const INBOX_ACTOR_NAME_MAX_LENGTH = 128;
/** Joins the typed title label and the subject: `Response needed: <subject>`. */
export const INBOX_TITLE_SEPARATOR = ': ';

/**
 * Markdown body of a message an agent composed; the reader's body, so it
 * may run well past the daemon's attention detail. The item it writes keeps
 * the whole body, which the client renders as Markdown.
 */
export const INBOX_MESSAGE_BODY_MAX_LENGTH = 8_000;
/** Members one message addresses; a wider audience is a broadcast, not a note. */
export const INBOX_MESSAGE_RECIPIENTS_MAX = 20;
/** One recipient token, bounded at the longest address the mailbox standards allow. */
export const INBOX_MESSAGE_RECIPIENT_MAX_LENGTH = 320;
/** The recipient token that names the caller's own inbox. */
export const INBOX_MESSAGE_SELF_RECIPIENT = 'me';

export const INBOX_API_PATH = '/api/inbox';
export const INBOX_COUNTS_API_PATH = `${INBOX_API_PATH}/counts`;
export const INBOX_SCOPE_SUMMARIES_API_PATH = `${INBOX_API_PATH}/scope-summaries`;
/**
 * Scopes one scope-summaries read may name: two per row (its mission and its
 * session scope) for a 50-row page.
 */
export const INBOX_SCOPE_SUMMARIES_MAX_SCOPES = 100;
export const INBOX_READ_ALL_API_PATH = `${INBOX_API_PATH}/read-all`;
export const INBOX_ARCHIVE_RESOLVED_API_PATH = `${INBOX_API_PATH}/archive-resolved`;

/**
 * Error code of the 409 refusing a bare client-side `resolve` (`opened` /
 * `ignored`) on a pending session or workstream invite that requires explicit
 * acceptance or decline.
 */
export const INBOX_INVITE_REQUIRES_DECISION_ERROR_CODE =
  'inbox_invite_requires_decision';
