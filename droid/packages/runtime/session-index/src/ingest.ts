import fs from 'fs';
import path from 'path';

import { SESSION_TAG_BTW_FORK } from '@factory/common/session';
import {
  SessionSettingsSchema,
  type SessionSettings,
} from '@factory/common/session/settings';
import {
  SessionSummaryEventSchema,
  type SessionSummaryEvent,
} from '@factory/common/session/summary';
import { readSessionEventTimestampMs } from '@factory/droid-sdk-core/protocol/session';
import { logInfo, logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { assertNever, getErrorCode } from '@factory/utils/errors';
import {
  deriveSessionListingFallbackTitle,
  isSessionListingPlaceholderTitle,
  projectSessionListingMessage,
} from '@factory/utils/messages';
import { promisePool } from '@factory/utils/promise';
import {
  getMissionSessionTagMetadata,
  sanitizeSessionTitle,
} from '@factory/utils/session';
import {
  isSessionSearchVisibleEvent,
  searchableTextOfEvent,
  messageEventIdOf,
  SpanComposer,
  utteranceOfEvent,
  type ComposedSpans,
  type SessionSpanTail,
} from '@factory/utils/session-search';
import { sleep } from '@factory/utils/time';

import {
  readFirstJsonlLine,
  sessionFilePathsForProjectKey,
} from '../../session-paths/src';
import {
  BTW_SESSION_PROJECT_KEY,
  DELIBERATE_BUSY_TIMEOUT_MS,
  DISCOVERY_CONCURRENCY,
  LAST_FULL_REFRESH_SCHEMA_VERSION_KEY,
  MUTATION_BUSY_TIMEOUT_MS,
  SESSION_SETTINGS_MAX_BYTES,
  SESSION_TRANSCRIPT_MAX_LINE_BYTES,
  SESSION_TRANSCRIPT_READ_CHUNK_BYTES,
  REFRESH_CHECKPOINT_INTERVAL,
  REFRESH_LEASE_MS,
  TERM_FILTER_SCHEMA_VERSION,
} from './constants';
import {
  discoverSessionFile,
  discoverSessionFiles,
  sessionSummaryFingerprint,
} from './discovery';
import {
  bestEffort,
  databaseFailureMetadata,
  isCorruptDatabaseError,
  loggableSessionId,
} from './driver';
import { BackfillSource, RefreshPace, WalCheckpointMode } from './enums';
import {
  claimRefreshLease,
  releaseRefreshLease,
  renewRefreshLease,
} from './lease';
import { knowsEveryAppliedMigration } from './migrate';
import { CACHE_MIGRATIONS } from './migrations';
import {
  readBlob,
  readInt,
  readOptionalInt,
  readOptionalText,
  readText,
} from './row';
import { clearSpanVectorsOnRetitle, writeSessionSpans } from './spans';
import { encodeSessionTags } from './tags';
import {
  addTermsToBloom,
  bloomBytesFor,
  createTermFilter,
  isTermFilterTrusted,
} from './term';

import type {
  DiscoveredSessionFile,
  RefreshLease,
  RefreshOptions,
  SessionIndexIngestRow,
  SessionIndexRefreshReads,
  SessionIndexRefreshResult,
  SessionIndexSessionRow,
  SettingsFacts,
  SqliteDriver,
  SqlParam,
} from './types';
import type { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/**
 * `title` and `cwd` are here for the fence (`isRowAsStored`) as much as for the
 * plan: a mutation write that rewrote either since the pass read its states
 * leaves the row to the next pass, which reads the line it wrote.
 */
type StoredState = Partial<
  Pick<SessionIndexSessionRow, 'projectKey' | 'title' | 'cwd'>
> &
  SessionIndexIngestRow & {
    exists: boolean;
    ingested: boolean;
    /** Size of the stored term filter, or 0 when the session has none. */
    termFilterBytes: number;
    /** `sessions.messages_count`, which the mutation path raises on append. */
    rowMessagesCount: number;
    /**
     * Whether a build that knows migration 004 wrote the row's settings
     * columns, and no older build has rewritten them since; see
     * `0004_daemon_session_fields.sql`.
     */
    daemonSettingsCurrent: boolean;
  };

const EMPTY_STATE: StoredState = {
  transcriptOffset: 0,
  transcriptMtimeMs: 0,
  transcriptSize: 0,
  transcriptSkippedLines: 0,
  transcriptMessagesCount: 0,
  settingsMtimeMs: 0,
  spanTailOffset: 0,
  spanTailLine: 0,
  spanTailIndex: 0,
  rowMessagesCount: 0,
  exists: false,
  daemonSettingsCurrent: false,
  ingested: false,
  termFilterBytes: 0,
};

const TRANSCRIPT_START: SessionSpanTail = {
  spanTailOffset: 0,
  spanTailLine: 0,
  spanTailIndex: 0,
};

interface TranscriptFacts extends Required<
  Pick<
    SessionIndexSessionRow,
    'hasUserVisibleMessages' | 'messagesCount' | 'title'
  >
> {
  summary?: SessionSummaryEvent;
  firstEventAtMs?: SessionIndexSessionRow['firstEventAtMs'];
  lastEventAtMs?: SessionIndexSessionRow['lastEventAtMs'];
  endOffset: SessionIndexIngestRow['transcriptOffset'];
  /**
   * Lines counted in `messagesCount` that contributed nothing else, because they
   * were not valid JSON. Cumulative with the stored value across resumed
   * passes, exactly like `messagesCount`, since a resumed pass only ever sees
   * the bytes appended since the last one.
   */
  skippedLines: SessionIndexIngestRow['transcriptSkippedLines'];
  /**
   * What *this* pass skipped, so a refresh summary counts each skip once instead
   * of re-reporting a session's accumulated history on every pass.
   */
  skippedLinesAdded: number;
  complete: boolean;
  /** Undefined when the pass builds no search projection. */
  spans?: ComposedSpans;
  bytesRead: number;
}

enum TranscriptRefreshMode {
  Restart = 'restart',
  Resume = 'resume',
  Skip = 'skip',
}

interface RefreshPlan {
  transcript: TranscriptRefreshMode;
  shouldRefreshSettings: boolean;
  /**
   * Read the summary line and write every column taken from it
   * (`SUMMARY_LINE_COLUMNS`), for a row whose transcript is not otherwise read
   * from its start.
   */
  shouldReadSummaryLine: boolean;
  /**
   * Set when only the summary line was rewritten: the bytes after it moved by
   * this much, and the stored offsets move with them; see `plan`.
   */
  summaryLineShift?: number;
  /**
   * For a restart, whether the row describes this same transcript and is only
   * read again (a backfill, or a projection that cannot be extended). Such a
   * restart rewrites the row in place, so the columns the summary line leaves
   * out keep their values; a rewritten transcript's row is deleted first.
   */
  keepsRow?: boolean;
}

/**
 * This build's schema version, which every refresh write stamps on a row; see
 * `Migration.backfill`.
 */
export const SCHEMA_VERSION = Math.max(
  ...CACHE_MIGRATIONS.map((migration) => migration.version),
  TERM_FILTER_SCHEMA_VERSION
);

interface Backfills {
  restartTranscript: boolean;
  refreshSettings: boolean;
  readSummaryLine: boolean;
}

/** What the refresh reads for each source; a new source fails to compile here. */
const BACKFILL_READS: Record<BackfillSource, keyof Backfills> = {
  [BackfillSource.SummaryLine]: 'readSummaryLine',
  [BackfillSource.Settings]: 'refreshSettings',
  [BackfillSource.Transcript]: 'restartTranscript',
};

/**
 * What a row at `schemaVersion` must have backfilled: every source a
 * migration newer than that version names. A row at a newer build's schema
 * version needs none of this build's, and a row without one needs all of them.
 */
function backfillsSince(schemaVersion: number | undefined): Backfills {
  const backfills: Backfills = {
    restartTranscript: false,
    refreshSettings: false,
    readSummaryLine: false,
  };
  for (const migration of CACHE_MIGRATIONS) {
    if (migration.version <= (schemaVersion ?? 0)) continue;
    for (const source of migration.backfill ?? []) {
      backfills[BACKFILL_READS[source]] = true;
    }
  }
  return backfills;
}

/**
 * The newest migration that backfills, if any does. A row stamped at it has
 * read every source this build names; a later migration that backfills
 * nothing leaves it stamped there, since a refresh rewrites only what changed.
 */
export const LATEST_BACKFILL_VERSION = Math.max(
  0,
  ...CACHE_MIGRATIONS.filter(
    (migration) => (migration.backfill ?? []).length > 0
  ).map((migration) => migration.version)
);

/**
 * Whether a file whose last covering refresh ran at `schemaVersion` still has
 * a backfill this build asks for; see `needsRebuild` in `access.ts`.
 */
export function needsBackfillSince(schemaVersion: number | undefined): boolean {
  return (schemaVersion ?? 0) < LATEST_BACKFILL_VERSION;
}

const ROW_TO_BACKFILL_SQL = `
SELECT 1 FROM session_ingest
 WHERE schema_version IS NULL OR schema_version < ?
 LIMIT 1
`;

/**
 * Whether a row is still at a schema version older than the newest migration
 * that backfills. A covering pass can leave one: the fence leaves a row a peer
 * moved mid-pass to the next pass, which is not an error.
 */
export function hasRowToBackfill(driver: SqliteDriver): boolean {
  return (
    LATEST_BACKFILL_VERSION > 0 &&
    driver.get(ROW_TO_BACKFILL_SQL, [LATEST_BACKFILL_VERSION]) !== undefined
  );
}

const LOWER_COVERED_SCHEMA_VERSION_SQL = `
UPDATE meta SET value = ?
 WHERE key = ? AND CAST(value AS INTEGER) > ?
`;

/**
 * Lower a newer build's schema version on a row this build's mutation write
 * just rewrote, so that build backfills what this write may have written
 * under older rules. Never raises it: a mutation write reads no source a
 * backfill names.
 *
 * The last covering refresh's schema version comes down with it, since that
 * refresh no longer vouches for every row. A host that only lists asks for
 * the rebuild on that version alone (`needsRebuild` in `access.ts`).
 */
export function lowerSchemaVersion(
  driver: SqliteDriver,
  sessionId: string
): void {
  const row = driver.get(
    'SELECT schema_version FROM session_ingest WHERE session_id = ?',
    [sessionId]
  );
  const stamped =
    row === undefined ? undefined : readOptionalInt(row, 'schema_version');
  if (stamped === undefined || stamped <= SCHEMA_VERSION) return;
  driver.run(
    'UPDATE session_ingest SET schema_version = ? WHERE session_id = ?',
    [SCHEMA_VERSION, sessionId]
  );
  driver.run(LOWER_COVERED_SCHEMA_VERSION_SQL, [
    String(SCHEMA_VERSION),
    LAST_FULL_REFRESH_SCHEMA_VERSION_KEY,
    SCHEMA_VERSION,
  ]);
}

function planReadsAnything(refreshPlan: RefreshPlan): boolean {
  return (
    refreshPlan.transcript !== TranscriptRefreshMode.Skip ||
    refreshPlan.shouldRefreshSettings ||
    refreshPlan.shouldReadSummaryLine
  );
}

const REFRESH_CONCURRENCY = 10;

/**
 * How many transcripts a slow pass's discovery inspects at once, against
 * `DISCOVERY_CONCURRENCY` for a fast one. Discovery is most of a long slow
 * pass, and fifty opens at once are felt, most of all on Windows, where
 * antivirus scans every file opened.
 */
const SLOW_DISCOVERY_CONCURRENCY = 8;

/**
 * How long a slow pass works before it rests, and how many times as long as
 * it worked it then rests, so upkeep yields the machine to the user. Most
 * passes end inside the first slice and never rest.
 */
const SLOW_REFRESH_SLICE_MS = 250;
const SLOW_REFRESH_REST_RATIO = 2;
/**
 * The longest one rest lasts. A renewal just before it leaves at least half
 * the lease, so a rest this long cannot outlast the lease however long the
 * slice before it took.
 */
const SLOW_REFRESH_MAX_REST_MS = REFRESH_LEASE_MS / 4;

/** An unusable settings file reads as this, as the JSON listing reads it. */
const EMPTY_SETTINGS: SessionSettings = {};

/** The content faults a pass skips, reported as the warning's `subtype`. */
const SKIPPED_FILE_REASONS = [
  'missing-summary',
  'oversized-summary',
  'invalid-summary',
  'oversized-settings',
  'invalid-settings',
] as const;

type SkippedFileReason = (typeof SKIPPED_FILE_REASONS)[number];

function isSkippedFileReason(value: unknown): value is SkippedFileReason {
  return SKIPPED_FILE_REASONS.some((reason) => reason === value);
}

/**
 * The error that ends a file's refresh over a fault in its content: a summary
 * line that is missing, oversized or invalid. The pass skips such a session
 * with a warning, as the JSON listing leaves it out, and still covers; the
 * fault does not go away by retrying, so letting it withhold coverage would
 * withhold it for good. A file that fails to read at all is not one of these,
 * and stays an error the next pass retries.
 */
function skippedSessionFileError({
  message,
  reason,
  file,
  cause,
}: {
  message: string;
  reason: SkippedFileReason;
  file: DiscoveredSessionFile;
  cause?: unknown;
}): MetaError {
  return new MetaError(message, {
    source: 'session-index',
    state: 'skipped-file',
    subtype: reason,
    sessionId: loggableSessionId(file.sessionId),
    ...(cause === undefined ? {} : { cause }),
  });
}

function skippedSessionFileReason(
  error: unknown
): SkippedFileReason | undefined {
  if (!(error instanceof MetaError)) return undefined;
  if (error.metadata?.state !== 'skipped-file') return undefined;
  const reason = error.metadata.subtype;
  return isSkippedFileReason(reason) ? reason : undefined;
}

/** A refresh's error when a writer rewrote the summary line after discovery. */
const SUMMARY_CHANGED = 'summary-changed';

function isSummaryChangedError(error: unknown): boolean {
  return (
    error instanceof MetaError && error.metadata?.state === SUMMARY_CHANGED
  );
}

/**
 * The `logWarnOnce` arguments for a skipped file: once per reason per process.
 * Every pass meets the fault again until the file changes, and a home can
 * hold thousands of such files, so a warning per file repeats thousands of
 * times. The session named is the first one met, which is how someone finds a
 * file to repair; the pass's summary counts the rest.
 */
function skippedFileWarning(
  file: DiscoveredSessionFile,
  reason: SkippedFileReason
): Parameters<typeof logWarnOnce> {
  const sessionId = loggableSessionId(file.sessionId);
  return [
    `session-index-skipped-file:${reason}`,
    'Skipped a session file the index cannot use',
    {
      source: 'session-index',
      state: 'skipped-file',
      subtype: reason,
      sessionId,
    },
  ];
}

function parseSummaryLine(
  line: string,
  file: DiscoveredSessionFile
): SessionSummaryEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    throw skippedSessionFileError({
      message: 'Session summary is not valid JSON',
      reason: 'invalid-summary',
      file,
      cause,
    });
  }
  const result = SessionSummaryEventSchema.safeParse(parsed);
  if (result.success) return result.data;
  throw skippedSessionFileError({
    message: 'Session summary failed validation',
    reason: 'invalid-summary',
    file,
  });
}

const STORED_STATE_SQL = `
SELECT s.session_id,
       s.project_key,
       s.title,
       s.cwd,
       i.session_id AS ingest_session_id,
       i.transcript_summary_fingerprint,
       i.transcript_offset,
       i.transcript_mtime_ms,
       i.transcript_size,
       i.transcript_skipped_lines,
       i.transcript_messages_count,
       i.settings_mtime_ms,
       i.span_tail_offset,
       i.span_tail_line,
       i.span_tail_index,
       length(f.filter) AS term_filter_bytes,
       i.schema_version,
       s.settings_write_seq IS NOT NULL AS daemon_settings_current,
       s.messages_count AS row_messages_count
  FROM sessions s
  LEFT JOIN session_ingest i ON i.session_id = s.session_id
  LEFT JOIN session_term_filters f ON f.session_id = s.session_id`;

function readStoredStates(
  driver: SqliteDriver,
  sessionId?: string
): Map<string, StoredState> {
  const rows =
    sessionId === undefined
      ? driver.all(STORED_STATE_SQL)
      : driver.all(`${STORED_STATE_SQL} WHERE s.session_id = ?`, [sessionId]);
  return new Map(
    rows.map((row) => [
      readText(row, 'session_id'),
      {
        projectKey: readOptionalText(row, 'project_key'),
        title: readOptionalText(row, 'title'),
        cwd: readOptionalText(row, 'cwd'),
        transcriptSummaryFingerprint: readOptionalText(
          row,
          'transcript_summary_fingerprint'
        ),
        transcriptOffset: readOptionalInt(row, 'transcript_offset') ?? 0,
        transcriptMtimeMs: readOptionalInt(row, 'transcript_mtime_ms') ?? 0,
        transcriptSize: readOptionalInt(row, 'transcript_size') ?? 0,
        transcriptSkippedLines:
          readOptionalInt(row, 'transcript_skipped_lines') ?? 0,
        transcriptMessagesCount:
          readOptionalInt(row, 'transcript_messages_count') ?? 0,
        settingsMtimeMs: readOptionalInt(row, 'settings_mtime_ms') ?? 0,
        spanTailOffset: readOptionalInt(row, 'span_tail_offset') ?? 0,
        spanTailLine: readOptionalInt(row, 'span_tail_line') ?? 0,
        spanTailIndex: readOptionalInt(row, 'span_tail_index') ?? 0,
        termFilterBytes: readOptionalInt(row, 'term_filter_bytes') ?? 0,
        rowMessagesCount: readOptionalInt(row, 'row_messages_count') ?? 0,
        schemaVersion: readOptionalInt(row, 'schema_version'),
        exists: true,
        ingested: readOptionalText(row, 'ingest_session_id') !== undefined,
        daemonSettingsCurrent:
          readOptionalInt(row, 'daemon_settings_current') === 1,
      },
    ])
  );
}

/** Read the transcript from its start, with the settings and the summary line. */
const RESTART_PLAN: RefreshPlan = {
  transcript: TranscriptRefreshMode.Restart,
  shouldRefreshSettings: true,
  shouldReadSummaryLine: false,
};

/**
 * The default for a caller that tests this module's rules; the store passes
 * its owner's gate.
 */
const BUILDS_SEARCH_PROJECTION: RefreshOptions = { searchProjection: true };

/**
 * Whether this pass builds or extends spans and term filters. Only a binary
 * that knows every applied cache migration does: a newer one may have changed
 * how the projection is derived, and this one's rules would then write rows
 * that build cannot tell from its own. Everything else, the listing included,
 * runs as it would without the projection. Read once per pass, since a newer
 * peer can migrate the file while this process holds it open.
 */
function buildsSearchProjection(
  driver: SqliteDriver,
  options: RefreshOptions
): boolean {
  return (
    options.searchProjection &&
    knowsEveryAppliedMigration(driver, CACHE_MIGRATIONS)
  );
}

function plan(
  file: DiscoveredSessionFile,
  stored: StoredState,
  buildsProjection: boolean
): RefreshPlan {
  const backfill = backfillsSince(stored.schemaVersion);
  if (
    file.unusableSummary !== undefined ||
    !stored.ingested ||
    file.transcriptSize < stored.transcriptSize ||
    (file.transcriptSize === stored.transcriptSize &&
      file.transcriptMtimeMs !== stored.transcriptMtimeMs) ||
    stored.projectKey !== file.projectKey
  ) {
    return { ...RESTART_PLAN };
  }
  // A missing or untrusted term filter is what "not built" means: a pass
  // that builds reads the transcript again from its start for it, as it does
  // for a filter the transcript has outgrown or a span tail past the listing
  // offset. A pass that does not build schedules none of that. Either, like a
  // migration that backfills the transcript, rewrites the row in place unless
  // the transcript itself was rewritten.
  const rebuildsProjection =
    buildsProjection &&
    (stored.spanTailOffset > stored.transcriptOffset ||
      !isTermFilterTrusted(stored) ||
      stored.termFilterBytes < bloomBytesFor(file.transcriptSize));
  const settingsChanged =
    file.settingsMtimeMs !== stored.settingsMtimeMs ||
    !stored.daemonSettingsCurrent ||
    backfill.refreshSettings;
  if (
    file.transcriptSummaryFingerprint !== stored.transcriptSummaryFingerprint
  ) {
    // Like incremental resume, this trusts canonical append-only bodies.
    // In-tree metadata rewrites replace line 1 without changing the body;
    // `keptBody` also checks first/tail anchors before shifting offsets.
    // Mutation-created rows have size 0 and were never read.
    const shiftsSummaryLine =
      !!stored.transcriptSummaryFingerprint &&
      stored.transcriptSize > 0 &&
      stored.transcriptOffset === stored.transcriptSize &&
      stored.rowMessagesCount === stored.transcriptMessagesCount &&
      !backfill.restartTranscript &&
      !rebuildsProjection;
    return shiftsSummaryLine
      ? {
          transcript: TranscriptRefreshMode.Skip,
          shouldRefreshSettings:
            settingsChanged || file.settingsPath === undefined,
          shouldReadSummaryLine: true,
          summaryLineShift: file.transcriptSize - stored.transcriptSize,
        }
      : { ...RESTART_PLAN };
  }
  const transcriptChanged =
    file.transcriptMtimeMs !== stored.transcriptMtimeMs ||
    file.transcriptSize !== stored.transcriptSize;
  const transcript = !transcriptChanged
    ? TranscriptRefreshMode.Skip
    : TranscriptRefreshMode.Resume;
  if (backfill.restartTranscript || rebuildsProjection) {
    return { ...RESTART_PLAN, keepsRow: true };
  }
  return {
    transcript,
    shouldRefreshSettings: settingsChanged,
    // A row from before migration 004, or one an older build wrote, has the
    // metadata its settings re-read restores but no host, and a migration
    // newer than the row's schema version may backfill the line. Both
    // need the summary line; the rest of the transcript need not be read.
    shouldReadSummaryLine:
      !stored.daemonSettingsCurrent || backfill.readSummaryLine,
  };
}

/**
 * One transcript line as `readLines` hands it over. `number` is 1-based and
 * counts blank lines too, so it is the line an editor would show; `offset` is
 * the byte the line starts at.
 */
interface TranscriptLine {
  text: string;
  number: number;
  offset: number;
}

/** Where a read starts or stopped: a byte offset and the lines before it. */
interface TranscriptPosition {
  offset: number;
  lineCount: number;
}

async function readLines(
  filePath: string,
  start: TranscriptPosition,
  onLine: (line: TranscriptLine) => void
): Promise<TranscriptPosition & { complete: boolean; bytesRead: number }> {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const chunk = Buffer.alloc(SESSION_TRANSCRIPT_READ_CHUNK_BYTES);
    // A valid JSON object without a final newline was already counted as a
    // line. If the next append begins with its delimiter, that byte finishes
    // the old line rather than starting a new blank one.
    const previous = Buffer.alloc(1);
    const { bytesRead: previousBytes } =
      start.offset > 0
        ? await handle.read(previous, 0, 1, start.offset - 1)
        : { bytesRead: 0 };
    const previousLineWasUnterminated =
      previousBytes === 1 && previous[0] !== 0x0a;
    let parts: Buffer[] = [];
    let pendingBytes = 0;
    let endOffset = start.offset;
    let lineCount = start.lineCount;
    let position = start.offset;

    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      const chunkStart = position;
      position += bytesRead;
      let cursor = 0;

      for (;;) {
        const newline = chunk.indexOf(0x0a, cursor);
        const segmentEnd =
          newline === -1 || newline >= bytesRead ? bytesRead : newline;
        const segment = chunk.subarray(cursor, segmentEnd);
        if (segment.length > 0) {
          parts.push(Buffer.from(segment));
          pendingBytes += segment.length;
        }

        if (newline === -1 || newline >= bytesRead) break;
        const completesPreviousLine =
          previousLineWasUnterminated &&
          chunkStart + newline === start.offset &&
          pendingBytes === 0;
        if (!completesPreviousLine) lineCount += 1;
        if (pendingBytes > 0) {
          onLine({
            text: Buffer.concat(parts, pendingBytes).toString('utf-8'),
            number: lineCount,
            offset: endOffset,
          });
        }
        endOffset = chunkStart + newline + 1;
        parts = [];
        pendingBytes = 0;
        cursor = newline + 1;
      }
    }

    let complete = true;
    if (pendingBytes > 0) {
      const text = Buffer.concat(parts, pendingBytes).toString('utf-8');
      try {
        JSON.parse(text);
        lineCount += 1;
        onLine({ text, number: lineCount, offset: endOffset });
        endOffset = position;
      } catch (cause) {
        if (!(cause instanceof SyntaxError)) throw cause;
        // A live session may be partway through its final line. Leave the offset
        // at the fragment so the next refresh retries it.
        logWarnOnce(
          'session-index-deferred-trailing-line',
          'Deferred an incomplete trailing session transcript line',
          { source: 'session-index', state: 'incomplete-line' }
        );
        complete = false;
      }
    }
    return {
      offset: endOffset,
      lineCount,
      complete,
      bytesRead: position - start.offset,
    };
  } finally {
    await handle.close();
  }
}

function parseJsonLine(text: string, sessionId: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    // A tail reread may encounter a malformed line from the prior pass. Use
    // the same key as that pass, so the warning is still once per process.
    logWarnOnce(
      'session-index-unparseable-line',
      'Skipped an unparseable session transcript line',
      {
        source: 'session-index',
        state: 'unparseable-line',
        sessionId: loggableSessionId(sessionId),
      }
    );
    return undefined;
  }
}

/**
 * What a pass that builds the search projection extends: span building
 * resumes at `spanStart`, and `filter` is extended in place.
 */
interface ProjectionBuild {
  spanStart: SessionSpanTail;
  filter: Uint8Array;
}

/**
 * Read a transcript and fold what it says into listing facts and, given a
 * `projection`, spans and the term filter.
 *
 * Without a projection the read starts at `listingOffset`. With one it starts
 * at the first line of the transcript's last span, which can lie before where
 * the listing stopped; lines before `listingOffset` were already counted by an
 * earlier pass and are read again only for their spans.
 */
async function readTranscript({
  file,
  listingOffset,
  priorMessagesCount,
  priorSkippedLines,
  projection,
}: {
  file: DiscoveredSessionFile;
  listingOffset: number;
  priorMessagesCount: number;
  priorSkippedLines: number;
  projection: ProjectionBuild | undefined;
}): Promise<TranscriptFacts> {
  const restarting = listingOffset === 0;
  // Accepted gap: a resumed composer's seen-id set starts empty, so a message
  // id that already appeared before the span tail can be indexed again. That
  // duplicates a passage locally, and the cloud rejects that span's vector
  // (text mismatch) and embeds the span itself; see the README.
  const spans = projection && new SpanComposer(projection.spanStart);
  const filter = projection?.filter;
  const readFrom: TranscriptPosition = projection
    ? {
        offset: projection.spanStart.spanTailOffset,
        lineCount: projection.spanStart.spanTailLine,
      }
    : { offset: listingOffset, lineCount: 0 };
  let summary: SessionSummaryEvent | undefined;
  let titleText: string | undefined;
  let messagesCount = priorMessagesCount;
  let skippedLines = priorSkippedLines;
  let hasUserVisibleMessages = false;
  let firstEventAtMs: number | undefined;
  let lastEventAtMs: number | undefined;
  let sawFirstRecord = !restarting;

  const onLine = ({ text: line, number, offset }: TranscriptLine) => {
    if (offset < listingOffset) {
      // Counted and warned about by the pass that first read it.
      if (!spans) return;
      const event = parseJsonLine(line, file.sessionId);
      spans.add({
        number,
        offset,
        eventId: messageEventIdOf(event),
        utterance: utteranceOfEvent(
          event,
          projectSessionListingMessage(event)?.isUserVisible === true
        ),
      });
      return;
    }
    if (!sawFirstRecord) {
      sawFirstRecord = true;
      if (
        sessionSummaryFingerprint(line) !== file.transcriptSummaryFingerprint
      ) {
        throw new MetaError('Session summary changed during refresh', {
          source: 'session-index',
          state: SUMMARY_CHANGED,
          sessionId: loggableSessionId(file.sessionId),
        });
      }
      summary = parseSummaryLine(line, file);
      if (filter) {
        for (const text of searchableTextOfEvent(summary)) {
          addTermsToBloom(text, filter);
        }
      }
      return;
    }

    if (line.trim().length === 0) return;
    messagesCount += 1;

    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause;
      hasUserVisibleMessages ||= isSessionSearchVisibleEvent(line);
      skippedLines += 1;
      // A later lexical scan may find text in this unparsed line. Saturating
      // the filter preserves its "possibly or certainly not" contract: this
      // session can no longer be ruled out by any term.
      filter?.fill(0xff);
      logWarnOnce(
        'session-index-unparseable-line',
        'Skipped an unparseable session transcript line',
        {
          source: 'session-index',
          state: 'unparseable-line',
          sessionId: loggableSessionId(file.sessionId),
        }
      );
      return;
    }

    hasUserVisibleMessages ||= isSessionSearchVisibleEvent(event);
    const projected = projectSessionListingMessage(event);
    if (filter && spans) {
      for (const text of searchableTextOfEvent(event)) {
        addTermsToBloom(text, filter);
      }
      spans.add({
        number,
        offset,
        eventId: messageEventIdOf(event),
        utterance: utteranceOfEvent(event, projected?.isUserVisible === true),
      });
    }
    titleText ??= projected?.visibleUserText;
    const timestampMs = readSessionEventTimestampMs(event);
    if (timestampMs !== undefined) {
      firstEventAtMs ??= timestampMs;
      // A session's recency is its newest message, as the cloud's is, even
      // when a message written later carries an earlier time. A todo or
      // compaction record carries the time it was written, not a message's.
      if (projected) {
        lastEventAtMs = Math.max(lastEventAtMs ?? timestampMs, timestampMs);
      }
    }
  };

  const end = await readLines(file.transcriptPath, readFrom, onLine);
  const endOffset = end.offset;
  const { complete } = end;
  if (restarting && !summary) {
    throw skippedSessionFileError({
      message: 'Session transcript has no summary',
      reason: 'missing-summary',
      file,
    });
  }

  let title = titleText
    ? (deriveSessionListingFallbackTitle(titleText) ?? '')
    : '';
  if (restarting && summary) {
    const repaired =
      !summary.isSessionTitleManuallySet &&
      isSessionListingPlaceholderTitle(summary.title) &&
      titleText
        ? deriveSessionListingFallbackTitle(titleText)
        : undefined;
    title = repaired ?? sanitizeSessionTitle(summary.title);
  }

  return {
    ...(summary ? { summary } : {}),
    title,
    messagesCount,
    hasUserVisibleMessages,
    firstEventAtMs,
    lastEventAtMs,
    endOffset,
    skippedLines,
    skippedLinesAdded: skippedLines - priorSkippedLines,
    complete,
    ...(spans
      ? { spans: spans.finish({ endOffset, lineCount: end.lineCount }) }
      : {}),
    bytesRead: end.bytesRead,
  };
}

export function settingsFacts(
  projectKey: string,
  settings: SessionSettings | undefined,
  summary: SessionSummaryEvent | undefined
): SettingsFacts {
  const encode = (
    tags: readonly SessionTag[],
    missionRole: DecompSessionType | undefined
  ): string =>
    encodeSessionTags(
      projectKey === BTW_SESSION_PROJECT_KEY
        ? [...tags, { name: SESSION_TAG_BTW_FORK }]
        : tags,
      { missionRole }
    );
  if (!settings) {
    if (!summary) {
      throw new MetaError('Missing transcript summary for settings fallback', {
        source: 'session-index',
      });
    }
    // No settings file: the JSON listing takes the role straight from the
    // summary, so this does too, and the tags stay empty — nothing was read
    // that could have carried any.
    return {
      missionId: summary.decompMissionId,
      tagsJson: encode([], summary.decompSessionType),
    };
  }

  const tags = settings.tags ?? [];
  // Mission id and role both come from the structured tag's metadata, which is
  // how the JSON listing reads them: a legacy-form tag that only names a role
  // resolves to neither there, so it must not resolve to either here. The role
  // itself is left to `encodeSessionTags`.
  return {
    missionId: getMissionSessionTagMetadata(tags)?.missionId,
    archivedAt: settings.archivedAt,
    tagsJson: encode(tags, undefined),
    ...(settings.worktree
      ? { worktreeJson: JSON.stringify(settings.worktree) }
      : {}),
    ...(settings.artifacts
      ? { artifactsJson: JSON.stringify(settings.artifacts) }
      : {}),
  };
}

/** The file's text, or undefined when it is larger than `maxBytes`. */
async function readUtf8File(
  filePath: string,
  maxBytes: number
): Promise<string | undefined> {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const chunks: Buffer[] = [];
    const chunk = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1));
    let totalBytes = 0;
    for (;;) {
      const { bytesRead } = await handle.read(
        chunk,
        0,
        chunk.length,
        totalBytes
      );
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) return undefined;
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, totalBytes).toString('utf-8');
  } finally {
    await handle.close();
  }
}

/** The settings a file's content holds, or undefined when it holds none. */
function parseSettingsContent(content: string): SessionSettings | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (cause) {
    if (cause instanceof SyntaxError) return undefined;
    throw cause;
  }
  const result = SessionSettingsSchema.safeParse(parsed);
  return result.success ? result.data : undefined;
}

/**
 * The settings as read, none when there is no file, or a skip, warned about
 * here, when the file's content cannot be used. A file that cannot be read at
 * all throws, and stays an error the next pass retries.
 */
async function readSettings(
  file: DiscoveredSessionFile
): Promise<
  | { readonly skipped: false; readonly settings: SessionSettings | undefined }
  | { readonly skipped: true }
> {
  if (!file.settingsPath) return { skipped: false, settings: undefined };
  let content: string | undefined;
  try {
    content = await readUtf8File(file.settingsPath, SESSION_SETTINGS_MAX_BYTES);
  } catch (error) {
    // Removed since discovery found it: the session has no settings file now,
    // as a session discovery found without one.
    if (getErrorCode(error) === 'ENOENT') {
      return { skipped: false, settings: undefined };
    }
    throw error;
  }
  const settings =
    content === undefined ? undefined : parseSettingsContent(content);
  if (settings !== undefined) return { skipped: false, settings };
  logWarnOnce(
    ...skippedFileWarning(
      file,
      content === undefined ? 'oversized-settings' : 'invalid-settings'
    )
  );
  return { skipped: true };
}

/** The summary, from the line discovery kept or from the file. */
async function readSummary(
  file: DiscoveredSessionFile
): Promise<SessionSummaryEvent> {
  const line =
    file.summaryLine ??
    (await readFirstJsonlLine(file.transcriptPath, {
      chunkSize: 4096,
      maxBytes: SESSION_TRANSCRIPT_MAX_LINE_BYTES,
    }));
  if (!line) {
    throw skippedSessionFileError({
      message: 'Session transcript has no summary',
      reason: 'missing-summary',
      file,
    });
  }
  return parseSummaryLine(line, file);
}

/**
 * Every column taken from the summary line, written together by both refresh
 * statements that read it, so a re-read of the line alone cannot write some of
 * them and leave the rest as an older build left them. Bound by
 * {@link summaryLineParams}.
 *
 * A value the line lacks keeps the row's: the CLI's mutation write carries an
 * organization from what it knew of the session when the line has none, and a
 * row without one is visible to every organization. A full read starts from a
 * new row, so it writes the line as it is.
 */
const SUMMARY_LINE_COLUMNS = `
  cwd = COALESCE(?, cwd),
  org_id = COALESCE(?, org_id),
  owner = COALESCE(?, owner),
  host_id = COALESCE(?, host_id),
  parent = COALESCE(?, parent),
  calling_session_id = COALESCE(?, calling_session_id),
  calling_tool_use_id = COALESCE(?, calling_tool_use_id)`;

function summaryLineParams(summary: SessionSummaryEvent): SqlParam[] {
  return [
    summary.lastCwd ?? summary.cwd ?? null,
    summary.organizationId ?? null,
    summary.owner || null,
    summary.hostId ?? null,
    summary.parent ?? null,
    summary.callingSessionId ?? null,
    summary.callingToolUseId ?? null,
  ];
}

/**
 * A restart's transcript and summary-line columns, and the sequence started.
 * The settings columns go through `SETTINGS_UPDATE_SQL` in the same
 * transaction when the settings were read, so a kept row whose settings file
 * is unusable keeps the ones an earlier read stored.
 */
const RESTART_UPDATE_SQL = `
UPDATE sessions SET
  project_key = ?,
  title = ?,
  has_user_visible_messages = ?,
  first_event_at = ?,
  last_event_at = ?,
  messages_count = ?,
  settings_write_seq = COALESCE(settings_write_seq, 0) + 1,${SUMMARY_LINE_COLUMNS}
WHERE session_id = ?
`;

/**
 * The summary line's columns, and the sequence started: with this and the
 * settings read in the same pass, a row that needed both has both. See
 * `SETTINGS_UPDATE_SQL`.
 */
const SUMMARY_LINE_UPDATE_SQL = `
UPDATE sessions SET
  settings_write_seq = COALESCE(settings_write_seq, 0) + 1,${SUMMARY_LINE_COLUMNS}
WHERE session_id = ?
`;

const RESUME_UPDATE_SQL = `
UPDATE sessions SET
  title = COALESCE(?, title),
  has_user_visible_messages =
    CASE WHEN ? = 1 THEN 1 ELSE has_user_visible_messages END,
  first_event_at =
    CASE
      WHEN last_event_at IS NULL AND ? IS NOT NULL THEN ?
      ELSE first_event_at
    END,
  last_event_at = COALESCE(MAX(last_event_at, ?), ?, last_event_at),
  messages_count = ?
WHERE session_id = ?
`;

/**
 * Advances the sequence without starting it (NULL + 1 is NULL): a row whose
 * sequence is NULL also needs the host from its summary line, which this
 * statement does not write; `SUMMARY_LINE_UPDATE_SQL` or `RESTART_UPDATE_SQL`
 * starts it.
 */
const SETTINGS_UPDATE_SQL = `
UPDATE sessions SET
  mission = ?,
  tags = jsonb(?),
  archived_at = ?,
  worktree = ?,
  artifacts = ?,
  settings_write_seq = settings_write_seq + 1
WHERE session_id = ?
`;

/** Rewrite an existing row's settings-derived columns. */
export function writeSettingsColumns(
  driver: SqliteDriver,
  sessionId: string,
  settings: SettingsFacts
): void {
  driver.run(SETTINGS_UPDATE_SQL, [
    settings.missionId ?? null,
    settings.tagsJson,
    settings.archivedAt ?? null,
    settings.worktreeJson ?? null,
    settings.artifactsJson ?? null,
    sessionId,
  ]);
}

const INGEST_UPDATE_SQL = `
INSERT INTO session_ingest (
  session_id,
  transcript_mtime_ms,
  transcript_size,
  transcript_summary_fingerprint,
  transcript_offset,
  transcript_skipped_lines,
  transcript_messages_count,
  settings_mtime_ms,
  span_tail_offset,
  span_tail_line,
  span_tail_index,
  schema_version
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET
  transcript_mtime_ms = excluded.transcript_mtime_ms,
  transcript_size = excluded.transcript_size,
  transcript_summary_fingerprint = excluded.transcript_summary_fingerprint,
  transcript_offset = excluded.transcript_offset,
  transcript_skipped_lines = excluded.transcript_skipped_lines,
  transcript_messages_count = excluded.transcript_messages_count,
  settings_mtime_ms = excluded.settings_mtime_ms,
  span_tail_offset = excluded.span_tail_offset,
  span_tail_line = excluded.span_tail_line,
  span_tail_index = excluded.span_tail_index,
  -- \`plan\` read every source a newer migration names, so the row is now at
  -- this build's schema version. A newer build's is lowered too: this
  -- write may have rewritten what that build backfilled, and lowering it is
  -- what has that build backfill it again.
  schema_version = excluded.schema_version
`;

const TERM_FILTER_UPSERT_SQL = `
INSERT INTO session_term_filters (session_id, filter) VALUES (?, ?)
ON CONFLICT(session_id) DO UPDATE SET filter = excluded.filter
`;

/**
 * The filter a resumed pass extends. A pass that builds restarts any session
 * without a trusted one, so a missing row here means a peer restarted the
 * session, or advanced it without extending its filter, since this pass read
 * its state; failing the file lets the next pass plan it again, where
 * extending an empty filter would hide every term read before.
 */
function readStoredTermFilter(
  driver: SqliteDriver,
  sessionId: string
): Uint8Array {
  const row = driver.get(
    'SELECT filter FROM session_term_filters WHERE session_id = ?',
    [sessionId]
  );
  if (!row) {
    throw new MetaError('Session term filter is missing on resume', {
      source: 'session-index',
      sessionId: loggableSessionId(sessionId),
    });
  }
  return readBlob(row, 'filter');
}

/**
 * What one file's refresh read, for the pass's {@link SessionIndexRefreshReads}.
 * Filled in as each read finishes, so a refresh that fails afterwards (a busy
 * row write, a settings file that cannot be read) still reports it.
 */
interface RefreshFileReads {
  transcript: TranscriptRefreshMode;
  transcriptBytes: number;
  summaryGuardBytes?: number;
  /** First lines read on their own, apart from a whole transcript's. */
  firstLines: number;
  settings: boolean;
}

interface RefreshFileInput {
  driver: SqliteDriver;
  file: DiscoveredSessionFile;
  stored: StoredState;
  plan: RefreshPlan;
  /**
   * How long the row write waits on a peer's writer slot: the deliberate wait
   * for a refresh, the mutation wait for one file refreshed on the thread
   * that renders the TUI.
   */
  busyTimeoutMs: number;
  /** Whether the pass builds the search projection; see {@link plan}. */
  buildsProjection: boolean;
  /**
   * Leave the row alone when another writer has committed it since `stored`
   * was read; see {@link isRowAsStored}. A pass's states are read at its
   * start, and its files over many seconds, so a per-session refresh after a
   * daemon write can read the newer file and commit first. A per-session
   * refresh writes regardless: it was asked for after the change it reads.
   */
  skipIfMoved: boolean;
  /** Filled in as the refresh reads; see {@link RefreshFileReads}. */
  reads?: RefreshFileReads;
}

function sameStoredState(left: StoredState, right: StoredState): boolean {
  return (
    left.exists === right.exists &&
    left.ingested === right.ingested &&
    left.projectKey === right.projectKey &&
    left.title === right.title &&
    left.cwd === right.cwd &&
    left.transcriptSummaryFingerprint === right.transcriptSummaryFingerprint &&
    left.transcriptOffset === right.transcriptOffset &&
    left.transcriptMtimeMs === right.transcriptMtimeMs &&
    left.transcriptSize === right.transcriptSize &&
    left.transcriptSkippedLines === right.transcriptSkippedLines &&
    left.transcriptMessagesCount === right.transcriptMessagesCount &&
    left.settingsMtimeMs === right.settingsMtimeMs &&
    left.spanTailOffset === right.spanTailOffset &&
    left.spanTailLine === right.spanTailLine &&
    left.spanTailIndex === right.spanTailIndex &&
    left.termFilterBytes === right.termFilterBytes &&
    left.daemonSettingsCurrent === right.daemonSettingsCurrent &&
    left.schemaVersion === right.schemaVersion
  );
}

/**
 * Whether the row is still as `stored` describes it. Read inside the write's
 * transaction, so nothing commits between the check and the write. A row
 * another writer has moved on is as new as this read at least, so the next
 * pass, not this one, reads the file again.
 */
function isRowAsStored(
  driver: SqliteDriver,
  sessionId: string,
  stored: StoredState
): boolean {
  return sameStoredState(
    readStoredStates(driver, sessionId).get(sessionId) ?? EMPTY_STATE,
    stored
  );
}

/**
 * The writer slot from `BEGIN`, for a row write that may first read the row:
 * a transaction that starts by reading cannot take the slot once a peer has
 * committed after that read, and fails at once with `database is locked`
 * rather than waiting out the busy timeout.
 */
const WRITE_AFTER_CHECK: { readonly immediate: boolean } = { immediate: true };

interface RefreshFileOutcome {
  complete: boolean;
  skippedLines: number;
  skippedSettings: boolean;
  /** Left to another writer by `skipIfMoved`. */
  moved?: boolean;
}

const UNUSABLE_SUMMARY_MESSAGES = {
  'missing-summary': 'Session transcript has no summary',
  'oversized-summary': 'Session summary exceeds the line limit',
  'invalid-summary': 'Session summary failed validation',
} as const satisfies Record<
  NonNullable<DiscoveredSessionFile['unusableSummary']>,
  string
>;

/** How far past line 1 a summary-line rewrite looks for its first span. */
const KEPT_BODY_PROBE_BYTES = 256 * 1024;

/** Whether `offset` starts a line: a newline before it, `{` or the end at it. */
async function startsLine(
  handle: fs.promises.FileHandle,
  offset: number,
  onRead: (bytesRead: number) => void
): Promise<boolean> {
  if (offset <= 0) return false;
  const bytes = Buffer.alloc(2);
  const { bytesRead } = await handle.read(bytes, 0, 2, offset - 1);
  onRead(bytesRead);
  return (
    bytesRead >= 1 &&
    bytes[0] === 0x0a &&
    (bytesRead === 1 || bytes[1] === 0x7b)
  );
}

/**
 * Whether a transcript whose summary line changed kept the rest: the event
 * its first stored span starts at still begins the same line, found within
 * {@link KEPT_BODY_PROBE_BYTES} after line 1, and the shifted span tail still
 * starts at its recorded event. This applies even when file times were kept:
 * line boundaries alone cannot distinguish a summary change from an append.
 * With no verifiable tail span the caller restarts. Throws when the line
 * changed again since discovery.
 */
async function keptBody(
  driver: SqliteDriver,
  file: DiscoveredSessionFile,
  stored: StoredState,
  shift: number,
  reads: RefreshFileReads | undefined
): Promise<boolean> {
  const onRead = (bytesRead: number): void => {
    if (reads)
      reads.summaryGuardBytes = (reads.summaryGuardBytes ?? 0) + bytesRead;
  };
  if (reads) reads.firstLines += 1;
  const line = await readFirstJsonlLine(file.transcriptPath, {
    chunkSize: 4096,
    maxBytes: SESSION_TRANSCRIPT_MAX_LINE_BYTES,
    onRead,
  });
  if (
    !line ||
    sessionSummaryFingerprint(line) !== file.transcriptSummaryFingerprint
  ) {
    throw new MetaError('Session summary changed during refresh', {
      source: 'session-index',
      state: SUMMARY_CHANGED,
      sessionId: loggableSessionId(file.sessionId),
    });
  }
  const handle = await fs.promises.open(file.transcriptPath, 'r');
  try {
    if (!(await startsLine(handle, stored.transcriptOffset + shift, onRead)))
      return false;
    const anchor = stored.spanTailOffset;
    if (
      anchor <= 0 ||
      anchor >= stored.transcriptOffset ||
      !(await startsLine(handle, anchor + shift, onRead))
    )
      return false;
    const tail = driver.get(
      'SELECT first_event_id FROM session_spans WHERE session_id = ? AND span_index = ?',
      [file.sessionId, stored.spanTailIndex]
    );
    const tailId =
      tail === undefined ? undefined : readOptionalText(tail, 'first_event_id');
    if (tailId === undefined) return false;
    const expectedTail = Buffer.from(
      `{"type":"message","id":${JSON.stringify(tailId)}`
    );
    const actualTail = Buffer.alloc(expectedTail.length);
    const tailRead = await handle.read(
      actualTail,
      0,
      actualTail.length,
      anchor + shift
    );
    onRead(tailRead.bytesRead);
    if (!actualTail.equals(expectedTail)) return false;
    const span = driver.get(
      'SELECT first_event_id, line_start FROM session_spans WHERE session_id = ? AND span_index = 0',
      [file.sessionId]
    );
    const expected =
      span === undefined ? undefined : readOptionalText(span, 'first_event_id');
    if (span === undefined || expected === undefined) return false;
    const head = Buffer.alloc(KEPT_BODY_PROBE_BYTES);
    const { bytesRead } = await handle.read(
      head,
      0,
      head.length,
      Buffer.byteLength(line) + 1
    );
    onRead(bytesRead);
    const body = head.subarray(0, bytesRead);
    // Line 2 starts the body; walk to the line the span records.
    let at = 0;
    for (let n = 2; n < readInt(span, 'line_start'); n += 1) {
      const newline = body.indexOf(0x0a, at);
      if (newline < 0) return false;
      at = newline + 1;
    }
    const event = Buffer.from(
      `{"type":"message","id":${JSON.stringify(expected)}`
    );
    return body.subarray(at, at + event.length).equals(event);
  } finally {
    await handle.close();
  }
}

async function refreshFileRows(
  input: RefreshFileInput
): Promise<RefreshFileOutcome> {
  if (
    input.plan.summaryLineShift !== undefined &&
    !(await keptBody(
      input.driver,
      input.file,
      input.stored,
      input.plan.summaryLineShift,
      input.reads
    ))
  ) {
    return await refreshFileRows({ ...input, plan: { ...RESTART_PLAN } });
  }
  const {
    driver,
    file,
    stored,
    plan: refreshPlan,
    busyTimeoutMs,
    buildsProjection,
    skipIfMoved,
    reads,
  } = input;
  if (
    file.unusableSummary !== undefined &&
    file.unusableSummary !== 'invalid-summary'
  ) {
    throw skippedSessionFileError({
      message: UNUSABLE_SUMMARY_MESSAGES[file.unusableSummary],
      reason: file.unusableSummary,
      file,
    });
  }
  const restarting = refreshPlan.transcript === TranscriptRefreshMode.Restart;
  const shift = refreshPlan.summaryLineShift;
  const readsTranscript = refreshPlan.transcript !== TranscriptRefreshMode.Skip;
  const projection: ProjectionBuild | undefined =
    readsTranscript && buildsProjection
      ? {
          spanStart: restarting ? TRANSCRIPT_START : stored,
          filter: restarting
            ? createTermFilter(file.transcriptSize)
            : readStoredTermFilter(driver, file.sessionId),
        }
      : undefined;
  const transcript = readsTranscript
    ? await readTranscript({
        file,
        listingOffset: restarting ? 0 : stored.transcriptOffset,
        priorMessagesCount: restarting ? 0 : stored.transcriptMessagesCount,
        priorSkippedLines: restarting ? 0 : stored.transcriptSkippedLines,
        projection,
      })
    : undefined;
  if (reads && transcript) {
    reads.transcript = refreshPlan.transcript;
    reads.transcriptBytes = transcript.bytesRead;
  }
  const readSummaryCounted = async (): Promise<SessionSummaryEvent> => {
    if (reads && file.summaryLine === undefined) reads.firstLines += 1;
    return await readSummary(file);
  };
  let summary = transcript?.summary;
  let repairedTitle: string | undefined;
  if (
    refreshPlan.transcript === TranscriptRefreshMode.Resume &&
    transcript?.title &&
    isSessionListingPlaceholderTitle(stored.title)
  ) {
    summary = await readSummaryCounted();
    if (!summary.isSessionTitleManuallySet) {
      repairedTitle = transcript.title;
    }
  }
  let settings: SettingsFacts | undefined;
  let skippedSettings = false;
  if (refreshPlan.shouldRefreshSettings) {
    if (reads && file.settingsPath !== undefined) reads.settings = true;
    const read = await readSettings(file);
    skippedSettings = read.skipped;
    // An unusable settings file is skipped until it changes (its mtime is
    // still recorded below): a row an earlier read filled keeps those facts,
    // and a row written from scratch reads the file as empty, as the JSON
    // listing does. Neither withholds coverage.
    const keepsEarlierSettings =
      read.skipped &&
      stored.exists &&
      (refreshPlan.transcript !== TranscriptRefreshMode.Restart ||
        refreshPlan.keepsRow === true);
    if (!keepsEarlierSettings) {
      const persisted = read.skipped ? EMPTY_SETTINGS : read.settings;
      if (!persisted && !summary) {
        summary = await readSummaryCounted();
      }
      settings = settingsFacts(file.projectKey, persisted, summary);
    }
  }
  if (refreshPlan.shouldReadSummaryLine && !summary) {
    summary = await readSummaryCounted();
  }

  let moved = false;
  driver.withBusyTimeout(busyTimeoutMs, () =>
    driver.transaction(() => {
      if (skipIfMoved && !isRowAsStored(driver, file.sessionId, stored)) {
        moved = true;
        return;
      }
      // A peer may migrate while file reads yield. Every projection write
      // uses the ledger as checked under this write transaction.
      const writesProjection =
        buildsProjection &&
        knowsEveryAppliedMigration(driver, CACHE_MIGRATIONS);
      if (
        refreshPlan.transcript === TranscriptRefreshMode.Restart &&
        stored.exists &&
        refreshPlan.keepsRow !== true
      ) {
        driver.run('DELETE FROM sessions WHERE session_id = ?', [
          file.sessionId,
        ]);
      }
      driver.run(
        'INSERT OR IGNORE INTO sessions (session_id, project_key) VALUES (?, ?)',
        [file.sessionId, file.projectKey]
      );

      if (
        refreshPlan.transcript === TranscriptRefreshMode.Restart &&
        transcript &&
        summary
      ) {
        clearSpanVectorsOnRetitle(driver, file.sessionId, transcript.title);
        driver.run(RESTART_UPDATE_SQL, [
          file.projectKey,
          transcript.title,
          transcript.hasUserVisibleMessages ? 1 : 0,
          transcript.firstEventAtMs ?? file.transcriptBirthtimeMs,
          transcript.lastEventAtMs ?? null,
          transcript.messagesCount,
          ...summaryLineParams(summary),
          file.sessionId,
        ]);
      } else if (transcript) {
        if (repairedTitle !== undefined) {
          clearSpanVectorsOnRetitle(driver, file.sessionId, repairedTitle);
        }
        driver.run(RESUME_UPDATE_SQL, [
          repairedTitle ?? null,
          transcript.hasUserVisibleMessages ? 1 : 0,
          transcript.firstEventAtMs ?? null,
          transcript.firstEventAtMs ?? null,
          transcript.lastEventAtMs ?? null,
          transcript.lastEventAtMs ?? null,
          transcript.messagesCount,
          file.sessionId,
        ]);
      }

      if (settings) {
        writeSettingsColumns(driver, file.sessionId, settings);
      }
      if (refreshPlan.shouldReadSummaryLine && summary) {
        driver.run(SUMMARY_LINE_UPDATE_SQL, [
          ...summaryLineParams(summary),
          file.sessionId,
        ]);
      }
      if (shift !== undefined && summary) {
        const title = sanitizeSessionTitle(summary.title);
        if (
          summary.isSessionTitleManuallySet ||
          !isSessionListingPlaceholderTitle(title)
        ) {
          clearSpanVectorsOnRetitle(driver, file.sessionId, title);
          driver.run('UPDATE sessions SET title = ? WHERE session_id = ?', [
            title,
            file.sessionId,
          ]);
        }
        // A filter only gains bits: the old title's terms stay as false
        // positives, and the new line's are added so they can be found.
        const filter = writesProjection
          ? readStoredTermFilter(driver, file.sessionId)
          : undefined;
        if (filter) {
          for (const text of searchableTextOfEvent(summary)) {
            addTermsToBloom(text, filter);
          }
          driver.run(TERM_FILTER_UPSERT_SQL, [file.sessionId, filter]);
        }
      }

      // A restart that deleted the row deleted its spans with it.
      let spanTail: SessionSpanTail =
        restarting && refreshPlan.keepsRow !== true ? TRANSCRIPT_START : stored;
      if (transcript?.spans && projection && writesProjection) {
        writeSessionSpans(driver, file.sessionId, {
          fromIndex: projection.spanStart.spanTailIndex,
          spans: transcript.spans.spans,
        });
        driver.run(TERM_FILTER_UPSERT_SQL, [file.sessionId, projection.filter]);
        spanTail = transcript.spans.tail;
      } else if (
        transcript ||
        (shift !== undefined && !writesProjection) ||
        ((stored.termFilterBytes ?? 0) > 0 && !isTermFilterTrusted(stored))
      ) {
        // The transcript advanced and its filter did not, so the filter could
        // rule the session out of a search for a term it now holds. An
        // untrusted filter goes too, because the write below stamps this
        // build's version and would make it read as trusted. Deleted rather
        // than kept: a missing filter sends a search to the transcript and a
        // building pass to a rebuild. Spans stay; they only describe the text
        // before the advance.
        driver.run('DELETE FROM session_term_filters WHERE session_id = ?', [
          file.sessionId,
        ]);
      }

      driver.run(INGEST_UPDATE_SQL, [
        file.sessionId,
        file.transcriptMtimeMs,
        transcript && !transcript.complete
          ? transcript.endOffset
          : file.transcriptSize,
        file.transcriptSummaryFingerprint,
        transcript
          ? transcript.endOffset
          : stored.transcriptOffset + (shift ?? 0),
        transcript ? transcript.skippedLines : stored.transcriptSkippedLines,
        transcript ? transcript.messagesCount : stored.transcriptMessagesCount,
        file.settingsMtimeMs,
        shift !== undefined && spanTail.spanTailOffset > 0
          ? spanTail.spanTailOffset + shift
          : spanTail.spanTailOffset,
        spanTail.spanTailLine,
        spanTail.spanTailIndex,
        SCHEMA_VERSION,
      ]);
    }, WRITE_AFTER_CHECK)
  );
  return {
    complete: transcript?.complete ?? true,
    skippedLines: transcript?.skippedLinesAdded ?? 0,
    skippedSettings,
    moved,
  };
}

/**
 * A session whose summary can no longer be used is left out of the JSON
 * listing, so a row an earlier summary produced must not keep it in the
 * indexed one. Skipped summaries throw before the write transaction, so the
 * row is dropped here and the skip is rethrown for the pass to count; a delete
 * that fails reaches the pass as that failure instead, and the row is retried.
 */
async function refreshFile(
  input: RefreshFileInput
): Promise<RefreshFileOutcome> {
  try {
    return await refreshFileRows(input);
  } catch (error) {
    const { driver, file, stored } = input;
    if (stored.exists && skippedSessionFileReason(error) !== undefined) {
      driver.withBusyTimeout(input.busyTimeoutMs, () =>
        driver.transaction(() => {
          if (
            input.skipIfMoved &&
            !isRowAsStored(driver, file.sessionId, stored)
          ) {
            return;
          }
          driver.run('DELETE FROM sessions WHERE session_id = ?', [
            file.sessionId,
          ]);
        }, WRITE_AFTER_CHECK)
      );
    }
    throw error;
  }
}

/**
 * Besides a path the caller names, the copies of one session a pass weighs:
 * the root layout's copy and the copy the row was read from.
 */
function sessionCopyPaths(
  sessionsDir: string,
  sessionId: string,
  stored: StoredState
): string[] {
  return ['', stored.projectKey].flatMap((projectKey) => {
    if (projectKey === undefined) return [];
    const paths = sessionFilePathsForProjectKey({
      sessionsDir,
      projectKey,
      sessionId,
    });
    return paths ? [paths.transcriptPath] : [];
  });
}

/**
 * {@link refreshSessionFile}, which resumes at the row's stored offset when
 * the transcript grew. `fromStart` reads it from its first line instead, for
 * a transcript its writer replaced whole: resuming is right only for an
 * append, and a replaced file read that way keeps the old recency.
 */
async function readSessionFileIntoRow(
  driver: SqliteDriver,
  sessionsDir: string,
  transcriptPath: string,
  mode: { options: RefreshOptions; skipIfMoved: boolean; fromStart: boolean }
): Promise<boolean> {
  const { options, skipIfMoved } = mode;
  if (path.extname(transcriptPath) !== '.jsonl') return true;
  const sessionId = path.basename(transcriptPath, '.jsonl');
  const stored =
    readStoredStates(driver, sessionId).get(sessionId) ?? EMPTY_STATE;
  const file = await discoverSessionFile(
    sessionsDir,
    [transcriptPath, ...sessionCopyPaths(sessionsDir, sessionId, stored)],
    new Map([[sessionId, stored]])
  );
  if (file === undefined) return true;
  const buildsProjection = buildsSearchProjection(driver, options);
  const next = mode.fromStart
    ? { ...RESTART_PLAN }
    : plan(file, stored, buildsProjection);
  if (!planReadsAnything(next)) return true;
  try {
    const outcome = await refreshFile({
      driver,
      file,
      stored,
      plan: next,
      busyTimeoutMs: MUTATION_BUSY_TIMEOUT_MS,
      buildsProjection,
      skipIfMoved,
    });
    return outcome.moved !== true;
  } catch (error) {
    const skippedReason = skippedSessionFileReason(error);
    if (skippedReason === undefined) throw error;
    logWarnOnce(...skippedFileWarning(file, skippedReason));
    return true;
  }
}
/**
 * Bring one session's row up to date with its files: the per-file half of a
 * refresh, for a writer that changed a transcript or settings file without the
 * facts a mutation write carries (the daemon's rename, archive and settings
 * edits).
 *
 * Outside the refresh lease, as a mutation write is. A pass that read this
 * file before the change leaves the row to this write; see `skipIfMoved`.
 *
 * The copy read is the one a pass would read among the named path, the root
 * layout's copy and the copy the row was read from. A session resumed by a
 * newer build keeps its old transcript in the root layout, and a daemon write
 * names whichever copy its own lookup found, so reading only the named copy
 * could replace the row with the copy the next pass does not index.
 *
 * Nothing is removed for a file that is not there: the caller may hold the
 * path a move has just left, and absence is the full pass's to verify.
 *
 * `skipIfMoved` is for a re-read nobody asked for after a change: false
 * when it left the row to a write that landed while it read, to retry.
 */
export async function refreshSessionFile(
  driver: SqliteDriver,
  sessionsDir: string,
  transcriptPath: string,
  options: RefreshOptions = BUILDS_SEARCH_PROJECTION,
  skipIfMoved = false
): Promise<boolean> {
  return readSessionFileIntoRow(driver, sessionsDir, transcriptPath, {
    options,
    skipIfMoved,
    fromStart: false,
  });
}

/**
 * Forget what one session's row was read from after the writer that owns its
 * files deleted them or replaced them whole, such as the external importer
 * removing a session it wrote, which would otherwise stay listed until the
 * next full pass, or writing a newer copy of one. The row goes only when no
 * copy a pass weighs is left and the row is still as read; with a copy left,
 * that copy is read from its first line, since the row's stored offsets
 * belong to the files that went. False when a write landed on the row
 * meanwhile, for the caller to try again.
 */
export async function forgetSessionFile(
  driver: SqliteDriver,
  sessionsDir: string,
  transcriptPath: string,
  options: RefreshOptions = BUILDS_SEARCH_PROJECTION
): Promise<boolean> {
  if (path.extname(transcriptPath) !== '.jsonl') return true;
  const sessionId = path.basename(transcriptPath, '.jsonl');
  const stored = readStoredStates(driver, sessionId).get(sessionId);
  const file = await discoverSessionFile(
    sessionsDir,
    [
      transcriptPath,
      ...sessionCopyPaths(sessionsDir, sessionId, stored ?? EMPTY_STATE),
    ],
    new Map([[sessionId, stored ?? EMPTY_STATE]])
  );
  if (file !== undefined) {
    return readSessionFileIntoRow(driver, sessionsDir, transcriptPath, {
      options,
      skipIfMoved: true,
      fromStart: true,
    });
  }
  if (stored === undefined) return true;
  let moved = false;
  driver.withBusyTimeout(MUTATION_BUSY_TIMEOUT_MS, () =>
    driver.transaction(() => {
      if (!isRowAsStored(driver, sessionId, stored)) {
        moved = true;
        return;
      }
      driver.run('DELETE FROM sessions WHERE session_id = ?', [sessionId]);
    }, WRITE_AFTER_CHECK)
  );
  return !moved;
}

const NO_REFRESH_READS: SessionIndexRefreshReads = {
  firstLines: 0,
  firstLinesReused: 0,
  wholeTranscripts: 0,
  wholeTranscriptBytes: 0,
  transcriptTails: 0,
  transcriptTailBytes: 0,
  settingsFiles: 0,
};

/** The result of a pass that read nothing: refused the lease, or failed outright. */
export function emptyRefreshResult(
  startedAt: number,
  errorCount = 0
): SessionIndexRefreshResult {
  return {
    filesSeen: 0,
    filesRead: 0,
    rowsRemoved: 0,
    errorCount,
    skippedCount: 0,
    complete: false,
    covered: false,
    durationMs: Date.now() - startedAt,
    reads: NO_REFRESH_READS,
  };
}

/**
 * One line per kind of read the pass made, so a fleet can tell a pass that
 * read whole transcripts from one that only checked their sizes.
 */
function reportRefreshReads(reads: SessionIndexRefreshReads): void {
  const kinds = [
    ['summary-guard', 0, reads.summaryGuardBytes],
    ['first-line', reads.firstLines, undefined],
    ['first-line-reused', reads.firstLinesReused, undefined],
    ['whole-transcript', reads.wholeTranscripts, reads.wholeTranscriptBytes],
    ['transcript-tail', reads.transcriptTails, reads.transcriptTailBytes],
    ['settings', reads.settingsFiles, undefined],
  ] as const;
  for (const [state, count, bytes] of kinds) {
    if (count === 0 && (bytes ?? 0) === 0) continue;
    logInfo('[SessionIndex] read during a session refresh', {
      source: 'session-index',
      state,
      ...(count === 0 ? {} : { count }),
      ...(bytes === undefined ? {} : { size: bytes }),
    });
  }
}

/**
 * What a pass awaits before each file it inspects or reads. A fast pass never
 * waits. A slow pass works for `SLOW_REFRESH_SLICE_MS`, then rests
 * `SLOW_REFRESH_REST_RATIO` times as long as that slice took, up to
 * `SLOW_REFRESH_MAX_REST_MS`: the files in flight finish, and no file starts
 * until the rest ends. `holdsLease` renews the lease before the rest, which
 * is skipped when the lease is gone; the caller renews again after it.
 */
function restsBetweenFiles(
  pace: RefreshPace,
  holdsLease: () => boolean
): () => Promise<void> {
  switch (pace) {
    case RefreshPace.Fast:
      return () => Promise.resolve();
    case RefreshPace.Slow:
      break;
    default:
      assertNever(pace);
  }
  let sliceStartedAt = performance.now();
  let resting: Promise<void> | undefined;
  return () => {
    if (resting !== undefined) return resting;
    const worked = performance.now() - sliceStartedAt;
    if (worked < SLOW_REFRESH_SLICE_MS) return Promise.resolve();
    resting = (async () => {
      if (holdsLease()) {
        await sleep(
          Math.min(worked * SLOW_REFRESH_REST_RATIO, SLOW_REFRESH_MAX_REST_MS)
        );
      }
      resting = undefined;
      sliceStartedAt = performance.now();
    })();
    return resting;
  };
}

async function refreshSessionsHoldingLease(
  driver: SqliteDriver,
  sessionsDir: string,
  lease: RefreshLease,
  startedAt: number,
  options: RefreshOptions,
  pace: RefreshPace
): Promise<SessionIndexRefreshResult> {
  // Before discovery, which skips reading a transcript the row still
  // describes. A row a writer moves on meanwhile fails the fence below, and
  // its file is the next pass's to read.
  const storedBySessionId = readStoredStates(driver);
  // Set when a renewal finds a peer holding the lease; the files not yet
  // started are left to that peer, and this pass reports itself incomplete.
  let leaseLost = false;
  const holdsLease = (): boolean => {
    if (!leaseLost && !renewRefreshLease(driver, lease, Date.now())) {
      leaseLost = true;
    }
    return !leaseLost;
  };
  const rest = restsBetweenFiles(pace, holdsLease);
  const discovery = await discoverSessionFiles(
    sessionsDir,
    storedBySessionId,
    async () => {
      await rest();
      // Discovery renews too: a large corpus's can outlast the lease, and a
      // slow pass's runs longer still.
      return holdsLease();
    },
    pace === RefreshPace.Slow
      ? SLOW_DISCOVERY_CONCURRENCY
      : DISCOVERY_CONCURRENCY
  );
  const buildsProjection = buildsSearchProjection(driver, options);
  let complete = discovery.complete;
  let errorCount = discovery.errorCount;
  let filesRead = 0;
  let skippedCount = 0;
  let skippedFileCount = 0;
  // Newest first: a listing serves an uncovered file as it fills, so the
  // sessions a user is most likely to look for arrive first. Projections a
  // building pass finds missing are built in the same order.
  const files = [...discovery.files].sort(
    (a, b) => b.transcriptMtimeMs - a.transcriptMtimeMs
  );
  let writesSinceCheckpoint = 0;

  const refreshed = await promisePool(
    files.map((file) => async () => {
      await rest();
      let readCount = 0;
      let fileErrorCount = 0;
      let fileSkippedLines = 0;
      let skippedFile = false;
      let covered = true;
      const fileReads: RefreshFileReads = {
        transcript: TranscriptRefreshMode.Skip,
        transcriptBytes: 0,
        firstLines: 0,
        settings: false,
      };
      // After the rest, which a peer may have outlasted on a suspended host,
      // and before any read, so a file the peer now owns is not started.
      if (!holdsLease()) {
        return {
          filesRead: 0,
          errorCount: 0,
          skippedLines: 0,
          skippedFile,
          covered: false,
          reads: fileReads,
        };
      }
      try {
        const stored = storedBySessionId.get(file.sessionId) ?? EMPTY_STATE;
        let target: DiscoveredSessionFile | undefined = file;
        let outcome: RefreshFileOutcome | undefined;
        while (target !== undefined) {
          const next = plan(target, stored, buildsProjection);
          if (!planReadsAnything(next)) break;
          try {
            outcome = await refreshFile({
              driver,
              file: target,
              stored,
              plan: next,
              busyTimeoutMs: DELIBERATE_BUSY_TIMEOUT_MS,
              buildsProjection,
              skipIfMoved: true,
              reads: fileReads,
            });
            break;
          } catch (error) {
            // A live session rewrote its summary line since discovery (a
            // title, a rename). Read it again once, so the race costs neither
            // the row nor the pass's coverage; a second change is an error.
            if (target === file && isSummaryChangedError(error)) {
              target = await discoverSessionFile(sessionsDir, [
                file.transcriptPath,
              ]);
              continue;
            }
            throw error;
          }
        }
        if (outcome !== undefined) {
          readCount = 1;
          fileErrorCount = outcome.complete ? 0 : 1;
          fileSkippedLines = outcome.skippedLines;
          skippedFile = outcome.skippedSettings;
          holdsLease();
          // Drained as the pass goes; see `REFRESH_CHECKPOINT_INTERVAL`.
          writesSinceCheckpoint += 1;
          if (writesSinceCheckpoint >= REFRESH_CHECKPOINT_INTERVAL) {
            writesSinceCheckpoint = 0;
            bestEffort(
              'session-index-refresh-interim-checkpoint-failed',
              'Could not checkpoint the session index during a refresh',
              () => {
                driver.checkpoint(WalCheckpointMode.Passive);
              }
            );
          }
        }
      } catch (error) {
        // Damage to the file is not one file's failure: every later row would
        // meet the same page, and the pass would report a partial refresh over
        // a database that has to be replaced. Rethrown so the pool below stops
        // at once and the owner can answer it; see `createSessionIndexStore`.
        if (isCorruptDatabaseError(error)) throw error;
        const skippedReason = skippedSessionFileReason(error);
        if (skippedReason !== undefined) {
          logWarnOnce(...skippedFileWarning(file, skippedReason));
          skippedFile = true;
        } else if (getErrorCode(error) === 'ENOENT') {
          // The transcript is the only file whose absence reaches here (a
          // settings file removed since discovery reads as none), and one
          // deleted since discovery (the daemon deletes an empty draft
          // session's files) is a session that is gone: no failure, and the
          // next pass's cleanup removes any row it had.
        } else {
          logWarnOnce(
            'session-index-refresh-file-failed',
            'Could not refresh a session index row',
            {
              ...databaseFailureMetadata(error),
              sessionId: loggableSessionId(file.sessionId),
            }
          );
          fileErrorCount = 1;
          covered = false;
        }
      }
      return {
        filesRead: readCount,
        errorCount: fileErrorCount,
        skippedLines: fileSkippedLines,
        skippedFile,
        covered,
        reads: fileReads,
      };
    }),
    REFRESH_CONCURRENCY,
    // The only rejection a task lets out is corruption, and the pool must not
    // start the remaining transcripts against a damaged file: with the default
    // it would run every one and throw an aggregate whose message is all that
    // survives of the original error's result code.
    { stopOnError: true }
  );
  const reads = {
    firstLines: discovery.firstLinesRead,
    firstLinesReused: discovery.firstLinesReused,
    wholeTranscripts: 0,
    wholeTranscriptBytes: 0,
    transcriptTails: 0,
    transcriptTailBytes: 0,
    settingsFiles: 0,
  };
  let summaryGuardBytes = 0;
  for (const result of refreshed.results) {
    filesRead += result?.filesRead ?? 0;
    errorCount += result?.errorCount ?? 0;
    skippedCount += result?.skippedLines ?? 0;
    if (result?.skippedFile) skippedFileCount += 1;
    const fileReads = result?.reads;
    if (fileReads === undefined) continue;
    summaryGuardBytes += fileReads.summaryGuardBytes ?? 0;
    reads.firstLines += fileReads.firstLines;
    if (fileReads.settings) reads.settingsFiles += 1;
    switch (fileReads.transcript) {
      case TranscriptRefreshMode.Restart:
        reads.wholeTranscripts += 1;
        reads.wholeTranscriptBytes += fileReads.transcriptBytes;
        break;
      case TranscriptRefreshMode.Resume:
        reads.transcriptTails += 1;
        reads.transcriptTailBytes += fileReads.transcriptBytes;
        break;
      case TranscriptRefreshMode.Skip:
        break;
      default:
        assertNever(fileReads.transcript);
    }
  }
  const reportedReads =
    summaryGuardBytes > 0 ? { ...reads, summaryGuardBytes } : reads;
  errorCount += refreshed.errors.length;
  if (errorCount > discovery.errorCount || leaseLost) complete = false;
  let covered =
    discovery.complete &&
    !leaseLost &&
    refreshed.errors.length === 0 &&
    refreshed.results.every((result) => result?.covered === true);

  let rowsRemoved = 0;
  if (discovery.complete && !leaseLost) {
    try {
      const known = new Set(discovery.files.map((file) => file.sessionId));
      const candidates = [...storedBySessionId.entries()].filter(
        ([sessionId]) => !known.has(sessionId)
      );
      const { results, errors } = await promisePool(
        candidates.map(([sessionId, stored]) => async () => {
          const paths = sessionFilePathsForProjectKey({
            sessionsDir,
            projectKey: stored.projectKey ?? '',
            sessionId,
          });
          if (!paths) {
            throw new MetaError('Indexed session has an invalid project key', {
              source: 'session-index',
              sessionId,
            });
          }
          const stat = await fs.promises
            .stat(paths.transcriptPath)
            .catch((error: unknown) => {
              if (getErrorCode(error) === 'ENOENT') return undefined;
              throw error;
            });
          return stat ? undefined : { sessionId, stored };
        }),
        50,
        { throwErrors: false }
      );
      if (errors.length > 0) {
        complete = false;
        covered = false;
        errorCount += errors.length;
        logWarnOnce(
          'session-index-cleanup-verification-failed',
          'Could not verify stale session index rows',
          {
            source: 'session-index',
            state: 'cleanup-verification-failed',
            errorCount: errors.length,
          }
        );
      } else {
        const stale = results.flatMap((result) => (result ? [result] : []));
        driver.withBusyTimeout(DELIBERATE_BUSY_TIMEOUT_MS, () => {
          driver.transaction(() => {
            for (const { sessionId, stored } of stale) {
              // A row another writer moved on since the pass read it is newer
              // than that read: a transcript moved during discovery (a /btw
              // session promoted into its project) leaves its old path behind,
              // and the move's own write may have committed since.
              if (!isRowAsStored(driver, sessionId, stored)) continue;
              driver.run('DELETE FROM sessions WHERE session_id = ?', [
                sessionId,
              ]);
              rowsRemoved += 1;
            }
          }, WRITE_AFTER_CHECK);
        });
      }
    } catch (error) {
      // The delete traverses the primary-key index, which a pass whose
      // transcripts are all unchanged has not touched yet; damage there is
      // met here first, and is the owner's to answer, not one pass's to
      // report as incomplete.
      if (isCorruptDatabaseError(error)) throw error;
      complete = false;
      covered = false;
      errorCount += 1;
      rowsRemoved = 0;
      logWarnOnce(
        'session-index-cleanup-failed',
        'Could not remove stale session index rows',
        databaseFailureMetadata(error)
      );
    }
  }

  const result = {
    filesSeen: discovery.files.length,
    filesRead,
    rowsRemoved,
    errorCount,
    skippedCount,
    complete,
    covered,
    durationMs: Date.now() - startedAt,
    reads: reportedReads,
  };
  logInfo('[SessionIndex] finished a session refresh', {
    source: 'session-index',
    state: complete ? 'complete' : 'incomplete',
    // A slow pass's duration includes its rests.
    subtype: pace,
    processedCount: filesRead,
    totalCount: discovery.files.length,
    deletedCount: rowsRemoved,
    errorCount,
    // Reported here as well as per session, because the per-line warnings fire
    // once per process and so cannot distinguish one bad line from thousands.
    skippedCount: result.skippedCount,
    durationMs: result.durationMs,
  });
  reportRefreshReads(reportedReads);
  if (skippedFileCount > 0) {
    // Counted here because the warning fires once per reason per process, so
    // it neither counts the files nor shows a long-lived daemon still skipping
    // them.
    logInfo('[SessionIndex] skipped session files the index cannot use', {
      source: 'session-index',
      state: 'skipped-file',
      count: skippedFileCount,
    });
  }
  return result;
}

/**
 * One refresh at a time per file. A pass that cannot claim the lease returns
 * before it walks anything, with a result that says so (`complete: false`,
 * nothing seen), so the caller's covering-refresh marker is not written for
 * work another process is doing. `pace` is how hard the pass works.
 */
export async function refreshSessions(
  driver: SqliteDriver,
  sessionsDir: string,
  options: RefreshOptions = BUILDS_SEARCH_PROJECTION,
  pace: RefreshPace = RefreshPace.Fast
): Promise<SessionIndexRefreshResult> {
  const startedAt = Date.now();
  const lease = claimRefreshLease(driver, startedAt);
  if (lease === undefined) {
    logInfo('[SessionIndex] refresh already running elsewhere', {
      source: 'session-index',
      state: 'lease-held',
    });
    return emptyRefreshResult(startedAt);
  }
  try {
    return await refreshSessionsHoldingLease(
      driver,
      sessionsDir,
      lease,
      startedAt,
      options,
      pace
    );
  } finally {
    releaseRefreshLease(driver, lease);
  }
}
