import { InboxItemQueue } from './enums';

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
 * Stored bound of `detail`, the body the reader shows beneath the title: a
 * pull request description, a specification, an error report, the
 * questions asked. A producer truncates to it on the write path; the read
 * schema carries no bound, so a stored item reads whatever its producer
 * wrote. Raising it is a two-step change: a reader deployed with a bound
 * in its read schema throws on a longer stored row, and a rollback to one
 * would break the recipient's list for good once such rows exist, so the
 * read schema is loosened in one release and the value raised only once
 * every deployed reader (Prem and hosted) carries that loosening.
 */
export const INBOX_DETAIL_MAX_LENGTH = 2_000;
/**
 * What a daemon writes into `detail`: a concise snapshot built from safe
 * fields (the questions asked, the tools awaiting approval, why a run
 * stopped), never a prompt body, tool argument, or file content. Separate
 * from `INBOX_DETAIL_MAX_LENGTH`, and never above it, because it is also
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
 * The link an item's pull request pill opens: the request page itself
 * (origin and path), with no query or fragment the source text carried. A
 * producer omits a longer URL rather than cutting it into a dead link.
 */
export const INBOX_PULL_REQUEST_URL_MAX_LENGTH = 512;
/** Joins the typed title label and the subject: `Response needed: <subject>`. */
export const INBOX_TITLE_SEPARATOR = ': ';

export const INBOX_API_PATH = '/api/inbox';
export const INBOX_COUNTS_API_PATH = `${INBOX_API_PATH}/counts`;
export const INBOX_READ_ALL_API_PATH = `${INBOX_API_PATH}/read-all`;
export const INBOX_ARCHIVE_RESOLVED_API_PATH = `${INBOX_API_PATH}/archive-resolved`;
