import path from 'path';

import { z } from 'zod';

import {
  SessionArtifactsSchema,
  SessionWorktreeMetadataSchema,
} from '@factory/droid-sdk-core/protocol/session';
import { logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { sessionFilePathsForProjectKey } from '../../session-paths/src';
import {
  LAST_FULL_REFRESH_KEY,
  LAST_FULL_REFRESH_SCHEMA_VERSION_KEY,
  LAST_INTEGRITY_CHECK_KEY,
  MUTATION_BUSY_TIMEOUT_MS,
  WAL_CHECKPOINT_WRITE_CAP,
  WAL_CHECKPOINT_WRITE_INTERVAL,
} from './constants';
import {
  bestEffort,
  databaseFailureMetadata,
  databaseVersion,
  isBusyDatabaseError,
  isCorruptDatabaseError,
} from './driver';
import { embedSessionSpans } from './embed-pass';
import { QuarantineOperation, RefreshPace, WalCheckpointMode } from './enums';
import {
  SCHEMA_VERSION,
  emptyRefreshResult,
  forgetSessionFile,
  hasRowToBackfill,
  lowerSchemaVersion,
  refreshSessionFile,
  refreshSessions,
  settingsFacts,
  writeSettingsColumns,
} from './ingest';
import {
  readInt,
  readOptionalBool,
  readOptionalInt,
  readOptionalText,
  readText,
} from './row';
import {
  createSessionSearchCache,
  emptySearchResult,
  searchSessions,
} from './search';
import { createSemanticVectorCache, searchSessionsSemantic } from './semantic';
import { clearSpanVectorsOnRetitle } from './spans';
import { decodeSessionTags, encodeSessionTags, missionRoleOf } from './tags';

import type {
  DecodedSessionTags,
  IndexedSession,
  IndexedSessionEntry,
  RefreshOptions,
  SessionAppendFacts,
  SessionIndexScope,
  SessionIndexStore,
  SessionMutationFacts,
  SessionSettingsMutationFacts,
  SettingsFacts,
  SqlRow,
  SqliteDriver,
} from './types';

/**
 * The row operations over an open cache, and the SQL that implements them.
 *
 * Everything here takes the driver as an argument and none of it can reach the
 * process-level lifecycle, which is what keeps the driver from escaping the
 * package: `access.ts` builds a {@link SessionIndexStore} out of these and hands
 * out that, never the handle. The dependency runs one way only — `access.ts`
 * imports this module and this module imports nothing from it — because the
 * import cycle the other arrangement creates is banned by `lint:ox`.
 *
 * The write path is driven by the CLI's existing per-session indexing hook
 * (`SessionDiscoveryIndex.noteSessionMutation`) rather than by a trigger of its
 * own. The index has one producer, and it is the code that already notices a
 * session changed.
 *
 * Only the columns the hook can answer from a `stat` and the session's settings
 * are written. Of the ingest bookkeeping, only the settings mtime is recorded
 * here (`SETTINGS_SEEN_SQL`), so the transcript pass still reads a session it
 * has never seen from byte zero. The `sessions` row written here is the same
 * one that pass updates.
 */

const WRITE_SQL_HEAD = `
INSERT INTO sessions (
  session_id,
  project_key,
  cwd,
  title,
  org_id,
  owner,
  mission,
  tags,
  has_user_visible_messages,
  archived_at,
  last_event_at,
  messages_count,
  host_id,
  parent,
  calling_session_id,
  calling_tool_use_id,
  worktree,
  artifacts,
  settings_write_seq,
  first_event_at
-- \`jsonb(?)\` rather than a bound blob: the parameter is the JSON text
-- \`tags.ts\` produces, and SQLite converts it to its binary form once here
-- instead of re-parsing text on every read. A new row's sequence starts even
-- without the summary line: its bookkeeping holds no summary fingerprint, so
-- the next refresh reads its transcript from the start regardless.
) VALUES (?, ?, ?, ?, ?, ?, ?, jsonb(?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
ON CONFLICT(session_id) DO UPDATE SET
  -- A session that moved between layouts is at a new path under the same id, and
  -- the key is the only record of which one it is now.
  project_key = excluded.project_key,`;

/**
 * The columns that come from the transcript's summary line, overwritten only
 * by a producer that read or wrote that line for this report; see
 * `SessionMutationFacts.summaryRead`.
 */
const WRITE_SQL_SUMMARY = `
  cwd = excluded.cwd,
  title = excluded.title,
  org_id = excluded.org_id,
  owner = excluded.owner,
  host_id = excluded.host_id,
  parent = excluded.parent,
  calling_session_id = excluded.calling_session_id,
  calling_tool_use_id = excluded.calling_tool_use_id,`;

/**
 * The settings-derived columns are not here: an existing row takes them
 * through `writeSettingsColumns`, and only from a writer whose settings read
 * is current; see {@link settingsReadIsCurrent}. A new row takes them from the
 * insert.
 */
const WRITE_SQL_TAIL = `
  -- Kept once set: a later producer's file time is no better an answer, and
  -- the refresh replaces it with the first event's own timestamp.
  first_event_at = COALESCE(sessions.first_event_at, excluded.first_event_at),
  -- Never lowered by this path, for the reason the count is not: a producer
  -- that has not re-read the transcript is behind the row. NULL is
  -- "undetermined" and yields to either value.
  has_user_visible_messages = MAX(
    COALESCE(sessions.has_user_visible_messages, excluded.has_user_visible_messages),
    COALESCE(excluded.has_user_visible_messages, sessions.has_user_visible_messages)
  ),
  -- Whichever writer saw the transcript last wins. The mutation path carries
  -- the file's mtime, the ingest pass the last event's timestamp; both are epoch
  -- milliseconds on the same clock, and an append the mutation path reports
  -- after an ingest is newer than anything the ingest recorded. Never lower it:
  -- a mutation that raced an ingest must not roll recency back.
  last_event_at =
    MAX(COALESCE(sessions.last_event_at, 0), excluded.last_event_at),
  -- Never lowered by this path either. The count a mutation carries is the
  -- producer's own tally, incremented per append from whatever it last knew,
  -- and a producer that missed a peer's appends is behind the row rather than
  -- ahead of it; taking its smaller number would undercount until the next
  -- refresh. Only the ingest pass, which counts the transcript itself, may set
  -- the count lower — a transcript restarted from its summary, say — and it
  -- does so through its own statements in \`ingest.ts\`, not this one.
  messages_count = MAX(sessions.messages_count, excluded.messages_count)
`;

const WRITE_SQL = `${WRITE_SQL_HEAD}${WRITE_SQL_SUMMARY}${WRITE_SQL_TAIL}`;
const WRITE_KEEPING_SUMMARY_SQL = `${WRITE_SQL_HEAD}${WRITE_SQL_TAIL}`;

/**
 * An append from a producer that holds no copy of the summary, so it can say
 * how many lines it added and nothing else about the session. Adding to the
 * count rather than taking a maximum is what lets it move a row it never
 * read; the ingest pass sets the count from its own tally, not from this
 * column, so a later pass replaces whatever drift these leave. Only an
 * existing row moves. The count added is only the lines a refresh has not
 * already counted; see {@link linesNotYetRead}.
 */
const APPEND_SQL = `
UPDATE sessions SET
  messages_count = messages_count + ?,
  last_event_at = MAX(COALESCE(last_event_at, 0), ?),
  has_user_visible_messages =
    CASE WHEN ? = 1 THEN 1 ELSE has_user_visible_messages END
WHERE session_id = ?
`;

/**
 * The mutation path's half of the ingest bookkeeping: the settings mtime the
 * row's settings-derived columns reflect. Only that column, and only on
 * conflict — the transcript offsets and fingerprint stay whatever the ingest
 * pass left, or their defaults. A session the ingest pass has never seen is
 * restarted from its transcript on its first pass regardless (`plan` in
 * `ingest.ts` restarts anything whose summary fingerprint it does not hold),
 * so a bookkeeping row created here costs that pass nothing it was not going
 * to do; a session it has seen compares this mtime with the file's and skips a
 * settings read the row already reflects.
 */
const SETTINGS_SEEN_SQL = `
INSERT INTO session_ingest (session_id, settings_mtime_ms) VALUES (?, ?)
ON CONFLICT(session_id) DO UPDATE SET
  settings_mtime_ms = excluded.settings_mtime_ms
`;

/**
 * How many of an append's lines end past the transcript offset the ingest
 * bookkeeping has read to. A refresh that read past a line set the count from
 * its own tally, which includes it, and an append that a retry or the startup
 * gate held can land after that refresh. Offsets hold while the transcript
 * only grows. A rewrite of its summary line at another length shifts them,
 * and what that costs a held line is repaired by the next refresh's count.
 */
function linesNotYetRead(
  driver: SqliteDriver,
  facts: SessionAppendFacts
): number {
  const row = driver.get(
    'SELECT transcript_offset FROM session_ingest WHERE session_id = ?',
    [facts.sessionId]
  );
  const readTo =
    (row === undefined
      ? undefined
      : readOptionalInt(row, 'transcript_offset')) ?? 0;
  return facts.lineEnds.filter((end) => end > readTo).length;
}

function boolParam(value: boolean | undefined): number {
  return value === true ? 1 : 0;
}

const READ_COLUMNS = `
SELECT
  sessions.session_id AS session_id,
  project_key,
  cwd,
  title,
  org_id,
  owner,
  parent,
  calling_session_id,
  mission,
  -- \`json(tags)\` rather than the column, because a JSONB blob is SQLite's binary
  -- encoding and \`JSON.parse\` cannot read it. See \`decodeSessionTags\`.
  json(tags) AS tags,
  has_user_visible_messages,
  archived_at,
  first_event_at,
  last_event_at,
  messages_count,
  -- The newest recency any writer recorded, so an append the mutation path
  -- reported after the last ingest is what the picker sorts by. NULL only when
  -- neither has written one.
  NULLIF(
    MAX(COALESCE(i.transcript_mtime_ms, 0), COALESCE(sessions.last_event_at, 0)),
    0
  ) AS modified_time_ms,
  i.settings_mtime_ms AS settings_mtime_ms`;

const READ_FROM = `
FROM sessions
LEFT JOIN session_ingest i ON i.session_id = sessions.session_id
`;

const READ_SQL = `${READ_COLUMNS}${READ_FROM}
-- The picker's visibility rule, bound rather than applied afterwards; see
-- \`SessionIndexScope\`. \`org_id = NULL\` is never true, so an absent active
-- organization shows only unattributed rows, as the rule always has.
`;

/** The listing's columns and the daemon's; see `IndexedSessionEntry`. */
const ENTRY_READ_SQL = `${READ_COLUMNS},
  host_id,
  calling_tool_use_id,
  worktree,
  artifacts${READ_FROM}`;

/**
 * Columns are named rather than `SELECT *`, and read through `row.ts` rather
 * than asserted, so a schema drift fails naming the column instead of handing a
 * caller an object with a silently missing field.
 *
 * The two paths are derived here rather than stored, which is why `sessionsDir`
 * has to reach this far in. A row whose key and id cannot produce a path inside
 * the sessions directory is a row written by something that was not this package,
 * and that is worth naming rather than papering over with a path nobody should
 * open.
 */
function toIndexedSession(
  sessionsDir: string,
  row: SqlRow,
  tags: DecodedSessionTags = decodeSessionTags(row, 'tags')
): IndexedSession {
  const sessionId = readText(row, 'session_id');
  const projectKey = readText(row, 'project_key');
  const paths = sessionFilePathsForProjectKey({
    sessionsDir,
    projectKey,
    sessionId,
  });
  if (paths === null) {
    // No `projectKey` in the metadata. It is `sanitizePathToDirectoryName` over
    // the user's working directory, so it carries their account name and
    // directory names — the very thing `databaseFailureMetadata` exists to keep
    // out of telemetry, and `MetaError.metadata` is merged into the log record by
    // `logException`, so the first caller that catches and logs this would ship
    // the path. The session id identifies the row without describing the user.
    throw new MetaError('Indexed session resolves outside the sessions dir', {
      source: 'session-index',
      sessionId,
      state: 'outside-sessions-dir',
    });
  }
  const settingsMtimeMs = readOptionalInt(row, 'settings_mtime_ms');
  return {
    sessionId,
    projectKey,
    transcriptPath: paths.transcriptPath,
    settingsPath: paths.settingsPath,
    cwd: readOptionalText(row, 'cwd'),
    title: readOptionalText(row, 'title'),
    orgId: readOptionalText(row, 'org_id'),
    owner: readOptionalText(row, 'owner'),
    parent: readOptionalText(row, 'parent'),
    callingSessionId: readOptionalText(row, 'calling_session_id'),
    mission: readOptionalText(row, 'mission'),
    missionRole: missionRoleOf(tags.missionRole),
    // The picker's rule: a role was resolved, or a settings file was read. Both
    // producers record a read as the file's mtime in the ingest bookkeeping;
    // tag names are kept as evidence for rows written before the mutation path
    // did, since a name only ever comes from a settings read.
    isMissionRoleKnown:
      tags.missionRole !== undefined ||
      tags.names.length > 0 ||
      (settingsMtimeMs ?? 0) > 0,
    tags: tags.names,
    hasUserVisibleMessages: readOptionalBool(row, 'has_user_visible_messages'),
    archivedAt: readOptionalText(row, 'archived_at'),
    firstEventAtMs: readOptionalInt(row, 'first_event_at'),
    lastEventAtMs: readOptionalInt(row, 'last_event_at'),
    modifiedTimeMs: readOptionalInt(row, 'modified_time_ms'),
    settingsMtimeMs,
    messagesCount: readInt(row, 'messages_count'),
  };
}

/** A JSON column through its schema, or undefined when it does not parse. */
function readJsonColumn<Value>(
  row: SqlRow,
  column: string,
  schema: z.ZodType<Value, z.ZodTypeDef, unknown>
): Value | undefined {
  const text = readOptionalText(row, column);
  if (text === undefined) return undefined;
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function toIndexedSessionEntry(
  sessionsDir: string,
  row: SqlRow
): IndexedSessionEntry {
  const tags = decodeSessionTags(row, 'tags');
  return {
    ...toIndexedSession(sessionsDir, row, tags),
    hostId: readOptionalText(row, 'host_id'),
    callingToolUseId: readOptionalText(row, 'calling_tool_use_id'),
    sessionTags: tags.entries,
    worktree: readJsonColumn(row, 'worktree', SessionWorktreeMetadataSchema),
    artifacts: readJsonColumn(row, 'artifacts', SessionArtifactsSchema),
  };
}

/**
 * Whether a writer's read of the settings file is at least as new as the
 * read the row reflects, so that its settings-derived columns may replace the
 * row's. A writer whose read is older lost a race to a peer that rewrote the
 * file since, a write refused and retried or one that simply ran slower, and
 * writing would put the peer's archive or tags back as they were. A writer
 * that saw no settings file loses only to a recorded read of one, and `-1`,
 * the unread marker, loses to any read.
 */
function settingsReadIsCurrent(
  driver: SqliteDriver,
  sessionId: string,
  settingsMtimeMs: number | undefined
): boolean {
  const row = driver.get(
    'SELECT settings_mtime_ms FROM session_ingest WHERE session_id = ?',
    [sessionId]
  );
  const recorded =
    row === undefined ? undefined : readOptionalInt(row, 'settings_mtime_ms');
  if (settingsMtimeMs === undefined) return (recorded ?? 0) <= 0;
  return settingsMtimeMs >= (recorded ?? -1);
}

function writeSessionRow(
  driver: SqliteDriver,
  facts: SessionMutationFacts
): void {
  const settingsCurrent = settingsReadIsCurrent(
    driver,
    facts.sessionId,
    facts.settingsMtimeMs
  );
  const settings: SettingsFacts = {
    missionId: facts.mission,
    archivedAt: facts.archivedAt,
    tagsJson: encodeSessionTags(facts.tags, { missionRole: facts.missionRole }),
    ...(facts.worktree ? { worktreeJson: JSON.stringify(facts.worktree) } : {}),
    ...(facts.artifacts
      ? { artifactsJson: JSON.stringify(facts.artifacts) }
      : {}),
  };
  if (facts.summaryRead) {
    clearSpanVectorsOnRetitle(driver, facts.sessionId, facts.title ?? null);
  }
  driver.run(facts.summaryRead ? WRITE_SQL : WRITE_KEEPING_SUMMARY_SQL, [
    facts.sessionId,
    facts.projectKey,
    facts.cwd ?? null,
    facts.title ?? null,
    facts.orgId ?? null,
    facts.owner ?? null,
    settings.missionId ?? null,
    settings.tagsJson,
    // Tri-state: `null` means undetermined, which the schema keeps distinct from
    // an explicit "has none" because only the latter hides a session.
    facts.hasUserVisibleMessages === undefined
      ? null
      : boolParam(facts.hasUserVisibleMessages),
    settings.archivedAt ?? null,
    facts.modifiedTimeMs,
    facts.messagesCount,
    facts.hostId ?? null,
    facts.parent ?? null,
    facts.callingSessionId ?? null,
    facts.callingToolUseId ?? null,
    settings.worktreeJson ?? null,
    settings.artifactsJson ?? null,
    facts.firstEventAtMs ?? null,
  ]);
  lowerSchemaVersion(driver, facts.sessionId);
  if (!settingsCurrent) return;
  writeSettingsColumns(driver, facts.sessionId, settings);
  // After the update, whose trigger marks the settings unread: this is the
  // version just applied, so the refresh need not read it again.
  if (facts.settingsMtimeMs !== undefined) {
    driver.run(SETTINGS_SEEN_SQL, [facts.sessionId, facts.settingsMtimeMs]);
  }
}

/**
 * The settings-derived columns by the refresh's own rules (`settingsFacts`), so
 * the two writers cannot disagree about a row. A session with no row yet is left
 * to the refresh, because a row needs the transcript's summary and count.
 */
function writeSessionSettings(
  driver: SqliteDriver,
  facts: SessionSettingsMutationFacts
): void {
  const row = driver.get(
    'SELECT project_key FROM sessions WHERE session_id = ?',
    [facts.sessionId]
  );
  if (row === undefined) return;
  if (!settingsReadIsCurrent(driver, facts.sessionId, facts.settingsMtimeMs)) {
    return;
  }
  writeSettingsColumns(
    driver,
    facts.sessionId,
    settingsFacts(readText(row, 'project_key'), facts.settings, undefined)
  );
  lowerSchemaVersion(driver, facts.sessionId);
  // After the update, whose trigger marks the settings unread: this is the
  // version just applied, so the refresh need not read it again.
  driver.run(SETTINGS_SEEN_SQL, [facts.sessionId, facts.settingsMtimeMs]);
}

/**
 * Wrap one open cache in the operations a caller outside this package may use.
 *
 * The driver is a closure variable and appears in no returned value, which is
 * the mechanism behind {@link SessionIndexStore}'s promise that a consumer
 * cannot obtain a handle. `close` is supplied by the owner of the file rather
 * than called on the driver here, because closing is a lifecycle concern and
 * `access.ts` has bookkeeping of its own to do first.
 *
 * The write-ahead log has to be copied back into the database by somebody, and
 * SQLite's default answer is "whichever connection crosses 1,000 dirty pages,
 * inside the write that crossed it" — so one write in every few hundred pays for
 * the whole log while the rest are microseconds, which on the thread rendering the
 * TUI is a visible dropped frame. `wal_autocheckpoint` is
 * therefore off — see `OPEN_PRAGMAS` — and the work happens here instead: off the
 * writing frame, and coalesced to at most one pending checkpoint however many
 * mutations asked for it.
 *
 * Rate-limited rather than continuous, because checkpointing after every write
 * costs more in standing overhead than the stall it removes; see
 * {@link WAL_CHECKPOINT_WRITE_INTERVAL}. `PASSIVE` so it can never block a peer,
 * and `unref` so a pending checkpoint cannot hold a short-lived `droid exec`
 * open.
 *
 * The cadence state lives per store rather than per module so that a reopen
 * starts from zero: a counter carried across a close would schedule a checkpoint
 * against a handle the previous round had already closed.
 *
 * `sessionsDir` is here because the store returns paths it does not store; see
 * {@link toIndexedSession}. It is passed in rather than resolved here so that this
 * module stays free of the process-level lifecycle `access.ts` owns.
 */
export function createSessionIndexStore(
  driver: SqliteDriver,
  sessionsDir: string,
  closeCache: () => void,
  /**
   * Told when a read or a refresh has met corruption that `PRAGMA quick_check`
   * confirms, when a mutation write meets corruption, or when the integrity
   * check before the first refresh finds it.
   * The owner of the file decides what to do about it; the store itself only
   * stops trusting the handle. See `access.ts`.
   */
  onCorruption: (
    error: unknown,
    operation: QuarantineOperation
  ) => void = () => {},
  /**
   * Whether refreshes build and extend each session's search projection, read
   * at the start of each refresh. Off unless the owner says otherwise, as the
   * gate is; see `isSessionIndexSearchEnabled` in `access.ts`.
   */
  searchProjection: () => boolean = () => false,
  /** Files already changed while the lifecycle owner holds their bookkeeping. */
  hasPendingWrites: () => boolean = () => false
): SessionIndexStore {
  let scheduledCheckpoint: NodeJS.Immediate | undefined;
  let writesSinceCheckpoint = 0;
  let closed = false;
  let integrityChecked = false;
  let entriesRead:
    | {
        readonly version: string;
        readonly entries: readonly IndexedSessionEntry[];
      }
    | undefined;

  /**
   * The daemon lists once per page while a client syncs, and reading every
   * row costs ~70 ms on a 17k-session corpus; see {@link databaseVersion}.
   */
  function readEntriesVersion(): string {
    return databaseVersion(driver);
  }
  const searchCache = createSessionSearchCache();
  const vectorCache = createSemanticVectorCache();

  /**
   * Damage that no statement trips over is otherwise never answered: an
   * index entry left pointing at another session's row passes every scan,
   * and a refresh then writes one session's facts onto the other's row and
   * reports a complete pass. `integrity_check` rather than `quick_check`,
   * because only the full check compares index entries with the rows they
   * point at. It reads every page, so it runs before a store's first
   * refresh, and otherwise only to confirm a corruption error `quick_check`
   * passed; see {@link confirmsCorruption}.
   */
  function findsIntegrityDamage(): boolean {
    const rows = driver.all('PRAGMA integrity_check');
    return !(rows.length === 1 && rows[0]?.integrity_check === 'ok');
  }

  /**
   * Whether an error means the file is damaged, checked rather than assumed:
   * corruption is answered by quarantining the file, and a single mis-classified
   * error must not take a good database out of service. `quick_check` first;
   * when it passes, `integrity_check`, because the one damage `quick_check`
   * cannot see is one a statement still trips over: index entries that
   * disagree with the rows they point at. With `quick_check` alone, a file
   * damaged that way is never quarantined, and every write to it fails. Both
   * read every page (the full check takes about 25 ms on 17k sessions), which
   * is affordable on a store that has just failed with a corruption error, and
   * neither runs otherwise. A check that itself throws is corruption too.
   */
  function confirmsCorruption(error: unknown): boolean {
    if (!isCorruptDatabaseError(error)) return false;
    try {
      const rows = driver.all('PRAGMA quick_check');
      if (!(rows.length === 1 && rows[0]?.quick_check === 'ok')) return true;
      return findsIntegrityDamage();
    } catch (checkError) {
      logWarnOnce(
        'session-index-quick-check-failed',
        'Could not check the session index for corruption',
        databaseFailureMetadata(checkError)
      );
      return true;
    }
  }

  function readMetaNumber(key: string): number | undefined {
    const row = driver.get(`SELECT value FROM meta WHERE key = ?`, [key]);
    const value = row === undefined ? undefined : Number(row.value);
    return value !== undefined && Number.isFinite(value) ? value : undefined;
  }

  function checkpointNow(): void {
    writesSinceCheckpoint = 0;
    driver.checkpoint(WalCheckpointMode.Passive);
  }

  function cancelScheduledCheckpoint(): void {
    if (scheduledCheckpoint === undefined) return;
    clearImmediate(scheduledCheckpoint);
    scheduledCheckpoint = undefined;
  }

  /**
   * Whether an unyielding caller has already added as much log as it may.
   *
   * The log grows only when something writes to it, so declining the write bounds
   * it exactly as an inline checkpoint would — and costs a row that is a
   * projection of a transcript still on disk, which is the same trade already
   * made for a contended write. See {@link WAL_CHECKPOINT_WRITE_CAP}.
   */
  function isWalAtCap(): boolean {
    return writesSinceCheckpoint >= WAL_CHECKPOINT_WRITE_CAP;
  }

  /**
   * {@link isWalAtCap}, reported. Once and then silent: the caller is
   * bookkeeping on the session path and can do nothing with the news, but a
   * caller that never yields loses every row past the cap, and without this
   * nothing distinguishes "the index is up to date" from "the index dropped
   * half a corpus because something held the event loop". The per-row silence
   * after the first is deliberate — the burst that reaches here writes
   * thousands.
   */
  function declinesAtWalCap(): boolean {
    if (!isWalAtCap()) return false;
    logWarnOnce(
      'session-index-write-cap',
      'Declined a session index write because the write-ahead log is at its cap',
      { source: 'session-index', state: 'wal-cap' }
    );
    return true;
  }

  function noteWalGrowth(): void {
    writesSinceCheckpoint += 1;
    if (writesSinceCheckpoint < WAL_CHECKPOINT_WRITE_INTERVAL) return;
    if (scheduledCheckpoint !== undefined) return;
    // `setImmediate` rather than a zero timer, because a timer is not merely
    // later, it is a *lower priority* later: Node drains the check phase before
    // it looks at timers, so a caller that yields with `setImmediate` between
    // mutations — a stream, a queue drain — starves a `setTimeout(0)`
    // indefinitely, and a checkpoint that never runs is a log that only stops
    // growing when the cap declines the write. The check phase runs after the
    // current operation completes, which is exactly "off this frame and no
    // later".
    scheduledCheckpoint = setImmediate(() => {
      scheduledCheckpoint = undefined;
      // Checkpointing a closed handle throws where doing nothing is correct, and
      // a close can land between scheduling this and running it.
      if (closed) {
        writesSinceCheckpoint = 0;
        return;
      }
      bestEffort(
        'session-index-checkpoint-failed',
        'Could not checkpoint the session index write-ahead log',
        checkpointNow
      );
    });
    scheduledCheckpoint.unref();
  }

  /**
   * True when the write landed. False when it was refused for a reason that
   * passes with time, a peer holding the writer slot past the mutation wait or
   * the log at its cap, for the caller to try again once it has yielded. Any
   * other failure throws.
   */
  function recordWrite(write: () => void): boolean {
    // Declining rather than checkpointing inline is the whole of the cap; see
    // `isWalAtCap`.
    if (declinesAtWalCap()) return false;
    try {
      // A short wait rather than the connection's resting zero: see
      // `MUTATION_BUSY_TIMEOUT_MS` for why this write is worth it.
      driver.withBusyTimeout(MUTATION_BUSY_TIMEOUT_MS, () => {
        // One transaction: the bookkeeping must not say the settings were
        // read for a row that does not hold what was read. Immediate, because
        // the writes read the row first (`settingsReadIsCurrent`), and a
        // transaction that starts by reading cannot wait for the writer slot.
        driver.transaction(write, { immediate: true });
      });
    } catch (error) {
      // SQLite's verdict is trusted here, without the `quick_check` second
      // opinion the read paths ask for. Damage that only a write traverses,
      // such as a primary-key entry pointing at the wrong row, is met by
      // nothing else, and `quick_check` does not compare index entries with
      // rows, so it passes exactly that damage. A deferred check would also
      // never run in a `droid exec` that closes the store before its next turn.
      if (isCorruptDatabaseError(error)) {
        onCorruption(error, QuarantineOperation.Recover);
      }
      if (isBusyDatabaseError(error)) {
        logWarnOnce(
          'session-index-write-deferred',
          'Deferred a session index write a peer held the lock for',
          databaseFailureMetadata(error)
        );
        return false;
      }
      throw error;
    }
    noteWalGrowth();
    return true;
  }

  /**
   * The per-session refresh or removal running for each session, keyed by
   * transcript file name, so a second one starts once the first has written.
   * Each reads the files as they are when it starts, and without this an
   * earlier read that finished last would put the older title back.
   * A refresh pass is ordered against these by the check in its own write;
   * see `refreshFileRows`.
   */
  const sessionRefreshes = new Map<string, Promise<boolean>>();

  /**
   * One session's re-read or removal. False when refused for a reason that
   * passes with time; see `recordWrite`.
   */
  async function writeOneSession(
    write: (options: RefreshOptions) => Promise<boolean>
  ): Promise<boolean> {
    if (closed) return true;
    if (declinesAtWalCap()) return false;
    try {
      const written = await write({ searchProjection: searchProjection() });
      noteWalGrowth();
      return written;
    } catch (error) {
      if (!closed && isBusyDatabaseError(error)) {
        logWarnOnce(
          'session-index-session-refresh-deferred',
          'Deferred a session index re-read a peer held the lock for',
          databaseFailureMetadata(error)
        );
        return false;
      }
      // Once per process, like the mutation write's: the caller changed the
      // session's files and can do nothing with the news, and the next
      // refresh reads the file again.
      logWarnOnce(
        'session-index-session-refresh-failed',
        'Could not refresh one session in the session index',
        databaseFailureMetadata(error)
      );
      // A write, so corruption is answered as the mutation write answers
      // it; see `recordWrite`.
      if (!closed && isCorruptDatabaseError(error)) {
        onCorruption(error, QuarantineOperation.Recover);
      }
      return true;
    }
  }

  /** Runs after the session's earlier re-read or removal; never rejects. */
  async function queueSessionWrite(
    transcriptPath: string,
    write: (options: RefreshOptions) => Promise<boolean>
  ): Promise<boolean> {
    const sessionFile = path.basename(transcriptPath);
    const writing = (
      sessionRefreshes.get(sessionFile) ?? Promise.resolve(true)
    ).then(() => writeOneSession(write));
    sessionRefreshes.set(sessionFile, writing);
    try {
      return await writing;
    } finally {
      if (sessionRefreshes.get(sessionFile) === writing) {
        sessionRefreshes.delete(sessionFile);
      }
    }
  }

  function recordMutations(all: readonly SessionMutationFacts[]): boolean {
    if (all.length === 0) return true;
    return recordWrite(() => {
      for (const facts of all) writeSessionRow(driver, facts);
    });
  }

  return {
    async embedSpans(scope, options) {
      return await embedSessionSpans(driver, scope, options, searchProjection);
    },
    async refresh(pace = RefreshPace.Fast) {
      const startedAt = Date.now();
      try {
        // Marked only once a check comes back clean: a check that throws has
        // verified nothing, and a store whose check found damage is never
        // refreshed, however often the owner asks before replacing it.
        if (!integrityChecked) {
          if (findsIntegrityDamage()) {
            onCorruption(
              // Worded so that `isCorruptDatabaseError` classifies it, which
              // is what the quarantine record reports as its reason.
              new MetaError(
                'Session index integrity check found the database is corrupt',
                { source: 'session-index' }
              ),
              QuarantineOperation.Check
            );
            return emptyRefreshResult(startedAt, 1);
          }
          integrityChecked = true;
          bestEffort(
            'session-index-integrity-mark-failed',
            'Could not record that the session index passed its integrity check',
            () => {
              driver.run(
                `INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`,
                [LAST_INTEGRITY_CHECK_KEY, String(Date.now())]
              );
            }
          );
        }
        const result = await refreshSessions(
          driver,
          sessionsDir,
          { searchProjection: searchProjection() },
          pace
        );
        if (result.covered) {
          // The pass itself succeeded; failing to note that costs the reader
          // one more fallback to the old listing, not a row.
          bestEffort(
            'session-index-refresh-mark-failed',
            'Could not record that the session index refresh reached every transcript',
            () => {
              driver.transaction(() => {
                driver.run(
                  `INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`,
                  [LAST_FULL_REFRESH_KEY, String(Date.now())]
                );
                // Only a pass that left no row to backfill vouches for every
                // row; otherwise opens keep asking for the rebuild.
                if (hasRowToBackfill(driver)) {
                  driver.run(`DELETE FROM meta WHERE key = ?`, [
                    LAST_FULL_REFRESH_SCHEMA_VERSION_KEY,
                  ]);
                } else {
                  driver.run(
                    `INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`,
                    [
                      LAST_FULL_REFRESH_SCHEMA_VERSION_KEY,
                      String(SCHEMA_VERSION),
                    ]
                  );
                }
              });
            }
          );
        }
        bestEffort(
          'session-index-refresh-checkpoint-failed',
          'Could not checkpoint the session index after refresh',
          checkpointNow
        );
        return result;
      } catch (error) {
        logWarnOnce(
          'session-index-refresh-failed',
          'Could not refresh the session index',
          databaseFailureMetadata(error)
        );
        if (confirmsCorruption(error)) {
          onCorruption(error, QuarantineOperation.Recover);
        }
        return emptyRefreshResult(startedAt, 1);
      }
    },
    refreshSession(transcriptPath, skipIfMoved = false) {
      return queueSessionWrite(transcriptPath, (options) =>
        refreshSessionFile(
          driver,
          sessionsDir,
          transcriptPath,
          options,
          skipIfMoved
        )
      );
    },
    forgetSession(transcriptPath) {
      return queueSessionWrite(transcriptPath, (options) =>
        forgetSessionFile(driver, sessionsDir, transcriptPath, options)
      );
    },
    recordMutations,
    recordMutation(facts: SessionMutationFacts): boolean {
      return recordMutations([facts]);
    },
    recordSettingsMutations(
      all: readonly SessionSettingsMutationFacts[]
    ): boolean {
      if (all.length === 0) return true;
      return recordWrite(() => {
        for (const facts of all) writeSessionSettings(driver, facts);
      });
    },
    recordAppends(all: readonly SessionAppendFacts[]): boolean {
      if (all.length === 0) return true;
      return recordWrite(() => {
        for (const facts of all) {
          driver.run(APPEND_SQL, [
            linesNotYetRead(driver, facts),
            facts.modifiedTimeMs,
            boolParam(facts.userVisible),
            facts.sessionId,
          ]);
        }
      });
    },
    listSessions(scope: SessionIndexScope): readonly IndexedSession[] {
      try {
        return driver
          .all(
            scope.airgapEnabled
              ? READ_SQL
              : `${READ_SQL} WHERE org_id IS NULL OR org_id = ?`,
            scope.airgapEnabled ? [] : [scope.activeOrganizationId ?? null]
          )
          .map((row) => toIndexedSession(sessionsDir, row));
      } catch (error) {
        // Rethrown either way: the caller's answer to a failed read is its
        // fallback, whatever the cause. What changes is whether the file is
        // still there for the next caller.
        if (confirmsCorruption(error)) {
          onCorruption(error, QuarantineOperation.Recover);
        }
        throw error;
      }
    },
    listSessionEntries(): readonly IndexedSessionEntry[] {
      try {
        const version = readEntriesVersion();
        if (entriesRead?.version === version) return entriesRead.entries;
        const entries = driver
          .all(ENTRY_READ_SQL)
          .map((row) => toIndexedSessionEntry(sessionsDir, row));
        entriesRead = { version, entries };
        return entries;
      } catch (error) {
        if (confirmsCorruption(error)) {
          onCorruption(error, QuarantineOperation.Recover);
        }
        throw error;
      }
    },
    lastFullRefreshAtMs(): number | undefined {
      return readMetaNumber(LAST_FULL_REFRESH_KEY);
    },
    lastFullRefreshSchemaVersion(): number | undefined {
      return readMetaNumber(LAST_FULL_REFRESH_SCHEMA_VERSION_KEY);
    },
    lastIntegrityCheckAtMs(): number | undefined {
      return readMetaNumber(LAST_INTEGRITY_CHECK_KEY);
    },
    async searchSessions(scope, options) {
      const started = Date.now();
      if (!searchProjection()) return emptySearchResult(started);
      const reusableCache = hasPendingWrites() ? undefined : searchCache;
      if (reusableCache === undefined) {
        searchCache.generation += 1;
        searchCache.scans.clear();
      }
      const result = await searchSessions(
        driver,
        sessionsDir,
        scope,
        options,
        reusableCache
      );
      return searchProjection() ? result : emptySearchResult(started);
    },
    async searchSessionsSemantic(scope, options) {
      const started = Date.now();
      try {
        return await searchSessionsSemantic(
          driver,
          sessionsDir,
          scope,
          options,
          vectorCache
        );
      } catch (error) {
        // The index is a disposable projection. Never make an unavailable
        // cache interrupt the caller or turn into a cross-tenant disk fallback.
        logWarnOnce(
          'session-index-semantic-read-failed',
          'Could not read semantic session index',
          databaseFailureMetadata(error)
        );
        return {
          hits: [],
          stats: {
            status: 'incomplete',
            scannedVectors: 0,
            totalMs: Date.now() - started,
          },
        };
      }
    },
    checkpoint(): void {
      checkpointNow();
    },
    close(): void {
      closed = true;
      cancelScheduledCheckpoint();
      closeCache();
    },
  };
}
