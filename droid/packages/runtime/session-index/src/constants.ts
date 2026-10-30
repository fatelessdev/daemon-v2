import { MISSION_SESSION_TAG } from '@factory/common/session';

/**
 * Ledger of applied migrations, in both databases.
 *
 * A table rather than `PRAGMA user_version`, which is a single integer with
 * nowhere to record which migration a version actually was.
 */
export const MIGRATIONS_TABLE = 'schema_migrations';

/**
 * The ledger's own DDL. Run by the migration runner on every open, and by
 * `schema.ts` when it builds the reference shape a file is compared against.
 */
export const LEDGER_SQL = `
CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  checksum   TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);
`;

/**
 * What separates a derived key's namespace from its name in the `tags` object:
 * `<structured tag name>:<derived name>`. A key is derived only when its
 * namespace is a structured tag this package knows; see `tags.ts`.
 */
export const DERIVED_TAG_KEY_SEPARATOR = ':';

/**
 * The one key in the `tags` object that is derived rather than a tag name: the
 * session's mission role as the structured resolver reads it, or `unknown` for
 * a mission session it cannot resolve. Namespaced under the structured tag's
 * own name, so a rename of that tag moves this key with it. See `tags.ts`.
 */
export const MISSION_ROLE_TAG_KEY = `${MISSION_SESSION_TAG}${DERIVED_TAG_KEY_SEPARATOR}role`;

/**
 * The value of {@link MISSION_ROLE_TAG_KEY} for a mission session whose tags
 * name no role the structured resolver accepts — a legacy-form tag, or metadata
 * without a mission id. The picker reports that session as "known, no role";
 * this is that answer, stored. The resolved values are `DecompSessionType`'s
 * own, not a second copy of them; see `MissionRoleTag` in `types.ts`.
 */
export const MISSION_ROLE_UNKNOWN = 'unknown';

/**
 * The oldest SQLite this package is willing to run on without complaint.
 *
 * 3.51.3 (2026-03-13) is the first release without the WAL-reset bug, a data
 * race between a checkpoint and a concurrent commit that silently corrupts the
 * file — and every release from 3.7.0 up to it has the bug. The index is a WAL
 * database written by the CLI and the daemon at once, which is precisely the
 * exposed shape. It is also comfortably past 3.45.0, where `jsonb()` appeared.
 *
 * `bun:sqlite` links a newer SQLite than this on Linux and Windows, but on
 * macOS it dlopens Apple's build, which is older on every macOS release to
 * date; the CLI supplies its own through `configureSessionIndexHost`. A
 * version below the floor is reported, not refused: the index kept working on
 * those builds before the floor existed, and the report is what tells us where
 * the pin did not take.
 */
export const MIN_SQLITE_VERSION = '3.51.3';
/** `meta` key holding when a refresh last reached every transcript. */
export const LAST_FULL_REFRESH_KEY = 'last_full_refresh_at';
/**
 * `meta` key holding the schema version of the build whose refresh last
 * reached every transcript, which therefore backfilled every row; builds that
 * predate it never write it.
 */
export const LAST_FULL_REFRESH_SCHEMA_VERSION_KEY =
  'last_full_refresh_schema_version';
/** `meta` key holding when `PRAGMA integrity_check` last came back clean. */
export const LAST_INTEGRITY_CHECK_KEY = 'last_integrity_check_at';

/**
 * `meta` key whose value the triggers of `0009_vector_bookkeeping.sql` move
 * on every write that changes what the semantic matrix holds.
 */
export const VECTOR_EPOCH_KEY = 'vector_epoch';

/**
 * A `session_spans` expression, bound to the current embedding space: 1 when
 * the row's vector was made in another. Rows embedded before the column
 * existed carry none and are not foreign.
 */
export const FOREIGN_SPACE_SQL =
  "typeof(embedding_space) = 'blob' AND embedding_space <> ?";

/**
 * A `session_spans` expression, bound to the model's dimensions: 1 when the
 * row's vector can be scored, a blob of those dimensions with a finite,
 * positive scale. `1e999` is SQLite's infinity. The matrix loads only such
 * rows and the embed pass reuses only such rows, so a stored vector nothing
 * can score is never copied onto another span.
 */
export const SCORABLE_VECTOR_SQL =
  "typeof(vector) = 'blob' AND length(vector) = ? AND typeof(scale) IN ('real', 'integer') AND scale > 0 AND scale < 1e999";

/**
 * How long a clean integrity check vouches for the file. Damage no statement
 * raises is found only by the check, and a build that never runs it (an older
 * daemon) can keep a damaged file covered for as long as it runs; so a process
 * that opens a file checked longer ago than this asks for a rebuild, whose
 * refresh runs the check first. About one detached refresh per host per day.
 */
export const INTEGRITY_CHECK_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * `meta` key holding the refresh lease: `<epoch ms until which it is held>:<pid
 * of the holder>`. One refresh at a time per file — several processes can
 * start within milliseconds of each other, and two passes over one file
 * double the writes and the contention for nothing. A refresh claims the
 * lease under an immediate transaction, renews it while it runs, and releases
 * it at the end; a refresh that finds it held returns without reading. See
 * `lease.ts`.
 */
export const REFRESH_LEASE_KEY = 'refresh_lease_until';

/**
 * How long a claim on the refresh lease lasts without renewal. A holder that
 * is still alive renews at half of this; a holder that is gone is reclaimed
 * at once by the pid check, so the expiry only matters for a holder whose pid
 * cannot be checked.
 */
export const REFRESH_LEASE_MS = 60_000;

/**
 * How many transcripts discovery inspects at once: a `stat` and, unless the
 * row still describes the file, a first-line read each. A slow refresh asks
 * for fewer; see `SLOW_DISCOVERY_CONCURRENCY` in `ingest.ts`.
 */
export const DISCOVERY_CONCURRENCY = 50;

/**
 * The directory beside the database that a file this build cannot use is
 * moved into, with its sidecars, so a fresh file can take the path. Never a
 * delete: a copy of the file is what a diagnosis needs.
 */
export const QUARANTINE_DIR = 'quarantine';

/**
 * How many quarantined copies are kept; older ones are removed as new ones
 * arrive, which bounds the disk a machine that keeps damaging its index can
 * spend on copies of it.
 */
export const QUARANTINE_KEEP = 2;

/**
 * The files SQLite keeps beside a WAL-mode database, by suffix. Every place
 * that moves or removes a database as a set is built from this list: a
 * sidecar left behind at a live path is a log SQLite replays onto whatever
 * database sits there next.
 */
export const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm'] as const;

/** Project key used by sessions stored in the dedicated BTW directory. */
export const BTW_SESSION_PROJECT_KEY = 'btw';

/**
 * How long a write waits for another process's writer slot before failing.
 *
 * Two values, because "wait" costs a different thing on either side of this
 * package's seam and a single number cannot be right for both. `busy_timeout` is
 * a *blocking* wait: every SQLite call here is synchronous, so a waiting write
 * holds the thread it was called on for the whole timeout.
 *
 * - {@link OPPORTUNISTIC_BUSY_TIMEOUT_MS} is the resting value of every
 *   connection, and therefore what the per-mutation cache write in `record.ts`
 *   gets. That write runs on the CLI's session-discovery path, which is the
 *   interactive thread rendering the TUI, where any blocking wait freezes the
 *   interface. It therefore waits only {@link MUTATION_BUSY_TIMEOUT_MS} on a
 *   peer's writer slot and defers the row to a retry beyond that.
 * - {@link DELIBERATE_BUSY_TIMEOUT_MS} is raised around work a caller asked for
 *   and is waiting on anyway — migrations, the refresh — where giving up
 *   leaves the file behind this build's schema and
 *   the wait is not on anyone's keystroke. Applied by the driver's
 *   `withBusyTimeout` rather than at open, so the resting value stays the safe
 *   one and raising it is an explicit act.
 */
export const OPPORTUNISTIC_BUSY_TIMEOUT_MS = 0;

/** See {@link OPPORTUNISTIC_BUSY_TIMEOUT_MS}. */
export const DELIBERATE_BUSY_TIMEOUT_MS = 5000;

/**
 * How long the per-mutation write waits on a peer's writer slot.
 *
 * A third value between the two above, for the one write that is both on an
 * interactive path and worth a very short wait. A peer holds the slot for the
 * milliseconds its own row write takes, so a collision is nearly always over
 * within this budget, and a write that gave up at zero would have left the
 * picker showing a stale count until the next daemon refresh. The wait is
 * still synchronous on the calling thread, so it stays far below anything a
 * user could notice,
 * and a peer holding the slot longer — a refresh batch, a migration — defers
 * the row to a retry rather than stalling; see {@link MUTATION_RETRY_DELAY_MS}.
 */
export const MUTATION_BUSY_TIMEOUT_MS = 25;

/**
 * The first pause before a mutation write that a peer's lock or the log cap
 * refused is tried again, doubling per consecutive refusal up to
 * {@link MUTATION_RETRY_MAX_DELAY_MS}.
 *
 * Retried rather than dropped because the refused write is often the
 * session's last one: nothing else repeats it, and with listings answering
 * from the index a dropped create is a session missing from the picker until
 * the next refresh. The cap on the pause bounds what a peer that never lets go
 * costs the calling thread: one {@link MUTATION_BUSY_TIMEOUT_MS} wait per
 * pause.
 */
export const MUTATION_RETRY_DELAY_MS = 100;

/** See {@link MUTATION_RETRY_DELAY_MS}. */
export const MUTATION_RETRY_MAX_DELAY_MS = 5000;

/**
 * How long a session goes without an append before a long-lived host re-reads
 * its transcript, so search sees what a live session added; see
 * `configureSessionIndexHost`'s `refreshesAppendedSessions`.
 */
export const APPEND_REFRESH_DELAY_MS = 5000;

/**
 * How large the write-ahead log is allowed to be left after a checkpoint.
 *
 * Two things depend on this. It is the on-disk cost of the index beyond the
 * database file itself, which is otherwise invisible: on a large
 * corpus an un-drained log is a substantial fraction of the database again. And it
 * bounds the *cost* of a checkpoint, because a checkpoint copies the log into the
 * database and its price is proportional to the log's size — at SQLite's own
 * 1,000-page default, long enough to drop a frame on the thread rendering the
 * TUI.
 */
export const WAL_SIZE_LIMIT_BYTES = 512 * 1024;

/**
 * Writes after which the mutation path asks for a checkpoint on a later turn of
 * the loop.
 *
 * Not "every write". Checkpointing after each one turns a rare stall into a
 * standing tax, an order of magnitude on the median write, because each write then
 * has to restart a log that was just reset. Once every this-many writes leaves the
 * median alone and still drains the log often enough to keep each drain small.
 */
export const WAL_CHECKPOINT_WRITE_INTERVAL = 64;

/**
 * Writes after which the mutation path stops recording until a scheduled
 * checkpoint has run.
 *
 * The backstop, not the mechanism. A caller that writes in a tight synchronous
 * loop never yields, so nothing scheduled can run, and without a bound the log
 * would grow for the whole burst. Reaching this means that happened.
 *
 * Reaching it declines the write rather than checkpointing inline. In WAL mode with
 * `synchronous = NORMAL` SQLite fsyncs at checkpoint and not at commit, so an
 * inline checkpoint here would be the only `fsync` on the thread rendering the
 * TUI, and on a stalled network home nothing bounds it. Declining bounds the log
 * just as well, because the log only grows when something writes to it, and the
 * declined row is retried once the caller has yielded; see
 * {@link MUTATION_RETRY_DELAY_MS}.
 *
 * Below SQLite's own 1,000-page trigger, so the log is held more tightly than the
 * behaviour this replaces. An interactive caller never reaches it: it yields, the
 * scheduled checkpoint runs, and the budget re-opens.
 */
export const WAL_CHECKPOINT_WRITE_CAP = 128;

/**
 * Files a refresh writes between checkpoints of the write-ahead log.
 *
 * A refresh runs on the daemon's loop, and a checkpoint copies the log back
 * synchronously and fsyncs. Left to the end of a pass, a full rebuild's log is
 * copied in one step, which held the loop for ~250 ms on 17k sessions; on the
 * mutation path's cadence of 64 writes, the fsyncs of ~270 checkpoints added
 * more stalls over 100 ms than that one removed. Every this-many files splits
 * the copy into steps of a few tens of milliseconds.
 */
export const REFRESH_CHECKPOINT_INTERVAL = 1024;

/**
 * The `auto_vacuum` mode every file this package builds is created in, as
 * `PRAGMA auto_vacuum` reports it, and the statement that sets it.
 *
 * Set before the pragmas below and only on a file not already in this mode,
 * for two reasons. SQLite accepts a change to `auto_vacuum` only before the
 * first table exists, so it can take effect only on the first open of a file;
 * a database that predates the setting keeps its own mode, because changing it
 * needs a full `VACUUM` — maintenance work that contends with foreground
 * writers, and process startup is the worst moment to pay for. And *asserting*
 * the mode is not free: SQLite implements it as a write transaction that reads
 * the header cookie and rewrites it if it differs, so even on a file already in
 * this mode the statement takes the writer slot — with the resting
 * `busy_timeout` of zero, since the open has not set it yet — and an open that
 * lands on a peer mid-write fails at once with `database is locked`. Reading the
 * mode first takes no lock, and a file already in the mode is left alone.
 */
export const AUTO_VACUUM_INCREMENTAL = 2;
export const AUTO_VACUUM_PRAGMA = 'PRAGMA auto_vacuum = INCREMENTAL';

/**
 * Pragmas applied on every open, in this order, after the `auto_vacuum` mode
 * above has been settled. None of them takes the writer slot on a file that
 * already has the setting, which is what lets an open proceed beside a peer's
 * write until the upgrade itself needs the slot.
 *
 * WAL keeps readers from blocking behind the writer, which is what makes the
 * shared-library model work: any process may read while one writes. The CLI and
 * the daemon can both be running, so `busy_timeout` is what turns a collision
 * into a wait instead of an error — bounded here at the opportunistic value,
 * which is the only safe resting state for a connection whose next caller may be
 * the interactive thread.
 *
 * `wal_autocheckpoint = 0` is the one pragma here that turns a feature *off*, and
 * it is the most important of them. Left on, SQLite hands the checkpoint to
 * whichever connection happens to cross the page threshold, synchronously, inside
 * that connection's write — so one write in every few hundred pays for the whole
 * log while the rest are microseconds, and `busy_timeout` is no defence because
 * nothing is contending: the writer is doing the checkpoint itself. Checkpointing is therefore explicit in this
 * package, on paths where blocking is already accepted; see `record.ts` and
 * {@link WAL_SIZE_LIMIT_BYTES}.
 *
 * `journal_size_limit` is what makes that bounded rather than merely deferred: it
 * caps the log a checkpoint leaves behind, so the index's footprint is the
 * database plus at most that.
 *
 * `foreign_keys` is off by default in SQLite, and the schema here leans on
 * `ON DELETE CASCADE` so that removing a session takes its refs and vectors
 * with it rather than leaving orphans behind.
 */
export const OPEN_PRAGMAS = [
  'PRAGMA journal_mode = WAL',
  'PRAGMA wal_autocheckpoint = 0',
  `PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`,
  'PRAGMA synchronous = NORMAL',
  `PRAGMA busy_timeout = ${OPPORTUNISTIC_BUSY_TIMEOUT_MS}`,
  'PRAGMA foreign_keys = ON',
];

/** Terms shorter than this are everywhere and filter nothing. */
export const TERM_MIN_CHARS = 2;

/**
 * Longer runs are usually message-id fragments, base64 and hash payloads rather
 * than terms a person types.
 *
 * Skipping a term is sound because the rule is decidable from the term alone,
 * so a query holding one knows not to filter on it and scans instead. That is
 * the constraint every rule here has to meet: excluding by which field a value
 * came from would not, because a query pasting that value cannot tell.
 */
export const TERM_MAX_CHARS = 20;

/**
 * Pure hexadecimal of at least this length is a hash or a uuid fragment. Kept
 * separate from the length rule because 12 hex characters carry no more meaning
 * than 20 of them, while a 12-character word usually does.
 */
export const TERM_HEX_MAX_CHARS = 12;

/** Bits set per term. Seven is the optimum near a 1% false positive rate. */
export const BLOOM_HASHES = 7;

/**
 * Bytes of transcript per byte of filter.
 *
 * Tuned to the distinct entries contributed by parsed content, which omits
 * message IDs, thinking signatures and base64 payloads. Whole terms alone held
 * at 133; the word prefixes of {@link TERM_PREFIX_LENGTHS} add 0.81 entries per
 * whole term on a 17.7k-session corpus, so the divisor shrinks by that factor
 * to keep the bits per entry, and the false-positive rate, where they were.
 */
export const BLOOM_BYTES_PER_BIT = 73;

/**
 * Word-prefix lengths each filter also holds, so that a query fragment that
 * begins a word (`foo bar` types `bar` as the start of one) can rule sessions
 * out. A fragment of length L checks the longest of these at most L.
 *
 * Measured on the 31 recall benchmark queries typed keystroke by keystroke over
 * a 17.7k-session corpus, as transcript bytes a scan skips per MB of extra
 * filter: {3,6,10} 2.72 GB/MB (118 of 430 keystrokes checkable), {4,8,12}
 * 2.42, {5,8} 2.27, {4,6,8,12} 1.86.
 */
export const TERM_PREFIX_LENGTHS: readonly number[] = [3, 6, 10];

/**
 * Terms the transcript format contributes rather than the conversation: field
 * names, and the small closed vocabulary their values are drawn from. They are
 * in essentially every session, so they can never narrow anything, and a query
 * containing one simply does not filter on it.
 */
export const TERM_STOPLIST: readonly string[] = [
  'assistant',
  'at',
  'cache',
  'content',
  'created',
  'creation',
  'data',
  'document',
  'ended',
  'error',
  'event',
  'events',
  'false',
  'id',
  'index',
  'input',
  'is',
  'message',
  'metadata',
  'ms',
  'name',
  'null',
  'output',
  'owner',
  'parent',
  'parentuuid',
  'read',
  'reason',
  'result',
  'role',
  'session',
  'signature',
  'source',
  'start',
  'stop',
  'text',
  'thinking',
  'timestamp',
  'tokens',
  'tool',
  'true',
  'type',
  'usage',
  'use',
  'user',
  'uuid',
];

/** Smallest filter a session gets, so a short transcript still narrows. */
export const BLOOM_MIN_BYTES = 256;

/**
 * Largest filter a session gets. A transcript large enough to need more gets a
 * worse false-positive rate rather than a larger allocation, which costs extra
 * transcript reads on a handful of sessions instead of space on every one.
 */
export const BLOOM_MAX_BYTES = 116 * 1024;

/**
 * Room a new filter gets beyond what its transcript needs today, so an appended
 * transcript is extended in place until it outgrows the allocation, and only then
 * re-read from the start. A filter cannot be resized in place: bit positions are
 * taken modulo its length.
 */
export const BLOOM_HEADROOM = 1.5;

// A change to any filter rule above, the parsed-text whitelist, or the
// tokenizer raises TERM_FILTER_SCHEMA_VERSION: rows stamped below it no longer
// trust their filter, and the next building refresh rebuilds it.

/**
 * The schema version from which a stored term filter is trusted; see
 * `isTermFilterTrusted`. 6 introduced spans and term filters
 * (`0006_spans_and_search.sql`); 7 added the word prefixes of
 * {@link TERM_PREFIX_LENGTHS} (`0007_term_prefixes.sql`). A refresh stamps
 * `max(latest migration, this)`.
 */
export const TERM_FILTER_SCHEMA_VERSION = 7;

/** Bytes read from a transcript per filesystem read. */
export const SESSION_TRANSCRIPT_READ_CHUNK_BYTES = 1024 * 1024;

/**
 * The bound on a transcript's summary (first) line, which discovery and the
 * summary re-read read alone, and on the records search frames and verifies
 * around a match (`search.ts`). The refresh reads the records after the
 * summary line whole, whatever their size.
 */
export const SESSION_TRANSCRIPT_MAX_LINE_BYTES = 2 * 1024 * 1024;

/** Settings larger than this are treated as invalid and retried on the next pass. */
export const SESSION_SETTINGS_MAX_BYTES = 2 * 1024 * 1024;
