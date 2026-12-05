import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';

import { CloudSessionSearchCoverageReason } from '@factory/common/api/prem';
import { SessionTypeFilter } from '@factory/common/api/sessions';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  MAX_SESSION_SEARCH_QUERY_LENGTH,
  SessionListingMessageEventSchema,
} from '@factory/common/session';
import { SessionSummaryEventSchema } from '@factory/common/session/summary';
import { SessionSearchDocKind } from '@factory/droid-sdk-core/protocol/daemon';
import {
  isSystemNotice,
  systemNoticeMarker,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { escapeJsonLineSeparators } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn, logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';
import { promisePool } from '@factory/utils/promise';
import {
  isSessionVisibleForActiveOrg,
  matchesSessionManagementTypeFilter,
  getSessionsTableSessionTypes,
} from '@factory/utils/session';
import {
  boundSessionSearchRequest,
  splitSessionSearchTerms,
  sessionSearchTermRelevance,
  highlightSessionSearchTerms,
  planSessionSearchRegex,
  buildSessionSearchHit,
  buildSnippet,
  compareSessionSearchRank,
  foldSessionSearchText,
  injectedTextRanges,
  isSessionSearchUserMatch,
  lineDocId,
  searchableStringAt,
  searchableMessageOfEvent,
  sessionSearchTitleTier,
  wholeWordAt,
} from '@factory/utils/session-search';

import { getFlag } from '../../feature-flags/src';
import {
  sessionFilePathsForProjectKey,
  sessionProjectKey,
  visitTranscriptRecordBuffers,
} from '../../session-paths/src';
import { SESSION_TRANSCRIPT_MAX_LINE_BYTES } from './constants';
import {
  listTranscriptPaths,
  readSessionScope,
  sessionSearchTree,
} from './discovery';
import { databaseFailureMetadata, databaseVersion } from './driver';
import { readBlob, readOptionalInt, readOptionalText, readText } from './row';
import { DecodedRegexMatchSchema } from './schema';
import { decodeSessionTags } from './tags';
import {
  bloomCouldContainAll,
  isTermFilterTrusted,
  queryPrefixHash,
  queryTermHashes,
} from './term';

import type {
  SessionSearchHit,
  SessionSearchMessageHit,
  SessionSearchOptions,
  SessionSearchResult,
  SessionSearchScope,
  SessionSearchTreeNode,
  SqlRow,
  SqliteDriver,
} from './types';
import type {
  PersistedObjectFields,
  PersistedStringLocation,
  SearchableString,
  SessionSearchTitleTier,
} from '@factory/utils/session-search';

/*
 * One lexical search, in stages: plan the query (what the term filter can
 * prove), choose candidates in SQL (ranking columns only), apply the term
 * filter (loaded only when the plan can use it, in step with the scan), one
 * ripgrep pass per batch that reports each file's matching lines and match
 * offsets, then accept sessions in the shared order (title tier, a match a
 * user wrote, then newest) once a positioned read of a matching line shows
 * searchable content, until the page is full.
 */

const SNIPPET_RADIUS = 140;
/**
 * Matching lines ripgrep reports per transcript in the scan. A transcript that
 * reaches it is scanned again alone for its newest matches.
 */
const MAX_MATCH_LINES = 64;
/**
 * Output kept from that second scan: its matches come in file order, so past
 * this the newest hits are the newest of the lines that fit.
 */
const RESCAN_OUTPUT_LIMIT_BYTES = 8 * 1024 * 1024;
/**
 * Matching lines read per session, newest first, looking for searchable
 * content; a session whose newest lines all match JSON structure is skipped.
 */
const MAX_INSPECTED_LINES = 128;
/**
 * Older matching lines read when none of the newest {@link MAX_INSPECTED_LINES}
 * held a match a user wrote: one may still be further back, and it decides the
 * session's rank, as a searchable match does for a session whose newest lines
 * all match JSON structure or, in whole-word mode, only inside longer words.
 */
const MAX_EXTRA_INSPECTED_LINES = 1024;
// Allow a cold/contended packaged rg to start; the scan still has its
// independent overall deadline and each child retains a hard timeout.
const REGEX_PROCESS_TIMEOUT_MS = 3_000;
/**
 * The whole scan's deadline, literal or regex, unless the caller turns it off
 * (`deadline: false`, as `droid search` does). Past it the ripgrep children
 * still running are killed and the sessions accepted so far are returned,
 * then the held ones, as a partial result that is not a strict prefix of the
 * order.
 */
const SEARCH_BUDGET_MS = 10_000;
const SCAN_BATCH_FILES = 384;
/**
 * The first batch's files; each later batch doubles up to
 * {@link SCAN_BATCH_FILES}, so a common term's page does not wait on a full
 * batch.
 */
const SCAN_FIRST_BATCH_FILES = 48;
const SCAN_CONCURRENT_BATCHES = 8;
const CANDIDATE_PAGE_ROWS = SCAN_BATCH_FILES * SCAN_CONCURRENT_BATCHES;
// Windows caps a whole command line at 32,767 UTF-16 units.
const SCAN_BATCH_MAX_PATH_CHARS =
  process.platform === 'win32' ? 24_000 : 256 * 1024;
const SCAN_OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024;
const FILTER_QUERY_IDS = 500;
const PAGE_CONCURRENCY = 8;
const UNINDEXED_CONCURRENCY = 50;
const LINE_READ_FIRST_CHUNK_BYTES = 4 * 1024;
const LINE_READ_CHUNK_BYTES = 64 * 1024;
/** Raw bytes read past a match for the snippet's trailing context, at least. */
const SNIPPET_TAIL_BYTES = 2048;
const MAX_CACHED_SCANS = 32;
const SCAN_CACHE_MAX_AGE_MS = 60_000;
/** A scan reporting more match ranges than this is not kept for refinement. */
const MAX_CACHED_SCAN_RANGES = 200_000;

/**
 * Raw bytes that hold `radius` decoded characters past a match, each at
 * most a six-byte JSON escape.
 */
function snippetTailBytes(radius: number): number {
  return Math.max(SNIPPET_TAIL_BYTES, radius * 6);
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const LOWER_U = 0x75;
const NEWLINE = 0x0a;

interface Pattern {
  readonly mode: 'literal' | 'regex';
  /** What ripgrep gets: a literal term JSON-escaped, a regex rewritten for JSON. */
  readonly source: string;
  /**
   * A literal query as it is matched in decoded text, folded by the shared
   * case rule unless the search is case-sensitive; titles are matched with
   * it, and ripgrep's case-insensitive matches are checked against it.
   */
  readonly needle?: string;
  readonly terms?: readonly string[];
  readonly query?: string;
  readonly decodedRegex?: string;
  readonly wholeWord: boolean;
  readonly caseSensitive: boolean;
  /** Decoded characters a snippet keeps on each side of its match. */
  readonly snippetRadius: number;
  /** Set when only blocks of these kinds count as matches. */
  readonly kinds?: ReadonlySet<SessionSearchDocKind>;
}

interface QueryPlan {
  readonly pattern: Pattern;
  /** Filter entries (whole terms, word prefixes) every match's session holds. */
  readonly required: readonly number[];
}

type RgOutcome = 'match' | 'no-match' | 'error' | 'capped' | 'unavailable';

interface Candidate extends SessionSearchTreeNode {
  readonly archived?: boolean;
  readonly tags?: readonly { readonly name: string }[];
  readonly projectKey: string;
  readonly transcriptPath: string;
  readonly title?: string;
  /**
   * Set only when the stored filter may rule the session out: what identifies
   * that filter, so a cached copy is reused until a refresh rewrites it.
   */
  readonly filterIdentity?: string;
  /** Live file identity for unindexed scans; indexed scans use the DB generation. */
  readonly scanIdentity?: string;
}

interface ByteRange {
  readonly start: number;
  readonly end: number;
}

/** One transcript's reported matches: line number to the ranges on it. */
type FileMatches = Map<number, ByteRange[]>;

interface BatchScan {
  readonly matches: Map<string, FileMatches>;
  readonly complete: boolean;
  readonly invalid?: boolean;
}

/** Candidates in scan order, and the ripgrep batches started for some. */
interface ScanUnit {
  /** Every candidate that may be accepted from this unit, in order. */
  readonly order: readonly Candidate[];
  readonly batches: readonly (readonly Candidate[])[];
  readonly scanning: Promise<PromiseSettledResult<BatchScan>[]>;
}

interface ScanRecord {
  readonly createdAt: number;
  readonly query: string;
  readonly source: string;
  /** Known matches by session and observed file identity (undefined if indexed). */
  readonly scanned: ReadonlyMap<string, string | undefined>;
  readonly matches: ReadonlyMap<string, FileMatches>;
}

/** Indexed candidate rows read so far for one scope, newest first. */
interface CachedRows {
  readonly key: string;
  readonly rows: Candidate[];
  done: boolean;
  /** Where the next page starts: the last row read. */
  cursor?: { readonly at: number; readonly sessionId: string };
}

/**
 * What a long-lived store keeps between searches. Rows and scans hold while
 * the database is unchanged (`PRAGMA data_version` and `total_changes()`);
 * a filter holds while its session's ingest identity does.
 */
interface SessionSearchCache {
  generation: number;
  version?: string;
  rows?: CachedRows;
  known?: ReadonlySet<string>;
  readonly filters: Map<
    string,
    { readonly identity: string; readonly filter: Uint8Array }
  >;
  /** By scope, flags and query, oldest first. */
  readonly scans: Map<string, ScanRecord>;
}

export function createSessionSearchCache(): SessionSearchCache {
  return {
    generation: 0,
    filters: new Map(),
    scans: new Map(),
  };
}

function visibleOrganizationIds(scope: SessionSearchScope): string[] {
  return [
    ...(scope.activeOrganizationId === undefined
      ? []
      : [scope.activeOrganizationId]),
    ...(scope.additionalOrganizationIds ?? []),
  ];
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => '?').join(', ');
}

/** The scope and filter clauses every candidate query shares. */
function candidateClauses(
  scope: SessionSearchScope,
  options: SessionSearchOptions
): { where: string[]; params: (string | number | null)[] } {
  const organizations = visibleOrganizationIds(scope);
  const where = scope.airgapEnabled
    ? []
    : [
        organizations.length === 0
          ? 's.org_id IS NULL'
          : `(s.org_id IS NULL OR s.org_id IN (${placeholders(organizations)}))`,
      ];
  const params: (string | number | null)[] = scope.airgapEnabled
    ? []
    : [...organizations];
  if (options.projectKey !== undefined) {
    where.push('s.project_key = ?');
    params.push(options.projectKey);
  }
  if (!options.includeHidden)
    where.push('s.has_user_visible_messages IS NOT 0');
  if (options.includeChildren === false) {
    where.push("(s.calling_session_id IS NULL OR s.calling_session_id = '')");
  }
  if (!options.includeArchived) where.push('s.archived_at IS NULL');
  if (options.since !== undefined) {
    where.push('s.last_event_at >= ?');
    params.push(options.since);
  }
  if (options.until !== undefined) {
    where.push('s.last_event_at <= ?');
    params.push(options.until);
  }
  return { where, params };
}

/**
 * Ranking columns only: no file is touched and no filter read, and whether a
 * filter exists is answered by its table's primary-key index. A row's filter
 * may rule it out only when the mutation path recorded no lines the last
 * refresh did not read (`recordAppends` adds them to `messages_count`, which
 * a refresh sets equal to `transcript_messages_count`) and its schema version
 * vouches for it. `last_event_at` cannot say this: a refresh sets it from the
 * last event's own timestamp, which can be later than the file's mtime.
 */
const CANDIDATE_SELECT = `
SELECT s.session_id, s.project_key, s.title, s.last_event_at, s.messages_count,
       s.calling_session_id, s.archived_at, json(s.tags) AS tags,
       i.session_id AS ingested, i.transcript_messages_count, i.transcript_size,
       i.transcript_mtime_ms, i.transcript_summary_fingerprint, i.schema_version,
       EXISTS (SELECT 1 FROM session_term_filters f
                WHERE f.session_id = s.session_id) AS has_filter
  FROM sessions s
  LEFT JOIN session_ingest i ON i.session_id = s.session_id`;

const RECENCY = 'COALESCE(s.last_event_at, -1)';

function toCandidate(row: SqlRow, sessionsDir: string): Candidate | undefined {
  const sessionId = readText(row, 'session_id');
  const projectKey = readText(row, 'project_key');
  const paths = sessionFilePathsForProjectKey({
    sessionsDir,
    projectKey,
    sessionId,
  });
  if (!paths) return undefined;
  const counted = readOptionalInt(row, 'transcript_messages_count');
  const size = readOptionalInt(row, 'transcript_size') ?? 0;
  const schemaVersion = readOptionalInt(row, 'schema_version');
  const trusted =
    readOptionalText(row, 'ingested') !== undefined &&
    (readOptionalInt(row, 'messages_count') ?? 0) <= (counted ?? 0) &&
    isTermFilterTrusted({
      schemaVersion,
      termFilterBytes: readOptionalInt(row, 'has_filter') ?? 0,
    });
  return {
    sessionId,
    projectKey,
    transcriptPath: paths.transcriptPath,
    title: readOptionalText(row, 'title'),
    callingSessionId: readOptionalText(row, 'calling_session_id'),
    archived: row.archived_at !== null && row.archived_at !== undefined,
    tags: decodeSessionTags(row, 'tags').entries,
    lastEventAtMs: readOptionalInt(row, 'last_event_at'),
    ...(trusted
      ? {
          filterIdentity: `${counted}:${size}:${readOptionalInt(row, 'transcript_mtime_ms')}:${readOptionalText(row, 'transcript_summary_fingerprint')}:${schemaVersion}`,
        }
      : {}),
  };
}

/** The key of the scope and filters a candidate row set depends on. */
function candidateKey(
  scope: SessionSearchScope,
  options: SessionSearchOptions
): string {
  return JSON.stringify(candidateClauses(scope, options));
}

function titleMatches(pattern: Pattern, title: string | undefined): boolean {
  const needle = pattern.needle;
  if (needle === undefined || title === undefined || pattern.kinds)
    return false;
  // The shared fold keeps every index, so a match in the folded title is one
  // at the same place in the title.
  const text = pattern.caseSensitive ? title : foldSessionSearchText(title);
  for (
    let at = text.indexOf(needle);
    at >= 0;
    at = text.indexOf(needle, at + 1)
  ) {
    if (!pattern.wholeWord || wholeWordAt(title, at, needle.length))
      return true;
  }
  return false;
}

/**
 * Indexed candidates whose title holds the literal, for the scan to put
 * first. `lower()` folds ASCII only, so the two characters the shared fold
 * takes to ASCII letters (`İ`, the Kelvin sign) are replaced first, and a
 * query it cannot fold reads every titled row; `titleMatches` then applies
 * the real rule.
 */
function titledCandidates(
  driver: SqliteDriver,
  sessionsDir: string,
  scope: SessionSearchScope,
  options: SessionSearchOptions,
  pattern: Pattern
): Candidate[] {
  if (pattern.mode !== 'literal' || pattern.kinds) return [];
  const { where, params } = candidateClauses(scope, options);
  const folds =
    pattern.caseSensitive ||
    [...options.query].every((char) => char.charCodeAt(0) <= 127);
  if (folds) {
    where.push(
      pattern.caseSensitive
        ? 'instr(s.title, ?) > 0'
        : "instr(lower(replace(replace(s.title, '\u0130', 'i'), '\u212a', 'k')), lower(?)) > 0"
    );
    params.push(options.query);
  } else {
    where.push('s.title IS NOT NULL');
  }
  const rows = driver.all(
    `${CANDIDATE_SELECT} WHERE ${where.join(' AND ')}`,
    params
  );
  return rows.flatMap((row) => {
    const candidate = toCandidate(row, sessionsDir);
    return candidate && titleMatches(pattern, candidate.title)
      ? [candidate]
      : [];
  });
}

/**
 * Indexed candidates newest first, read a page at a time with a keyset so a
 * search that stops early never reads the rest. A long-lived store keeps the
 * pages read so far and continues from where the last search stopped.
 */
class IndexedPages {
  private readonly entry: CachedRows;

  private offset = 0;

  constructor(
    private readonly driver: SqliteDriver,
    private readonly sessionsDir: string,
    private readonly scope: SessionSearchScope,
    private readonly options: SessionSearchOptions,
    cache: SessionSearchCache | undefined
  ) {
    const key = candidateKey(scope, options);
    const cached = cache?.rows?.key === key ? cache.rows : undefined;
    this.entry = cached ?? { key, rows: [], done: false };
    if (cache) cache.rows = this.entry;
  }

  /** Whether every indexed candidate has been handed out. */
  drained(): boolean {
    return this.entry.done && this.offset >= this.entry.rows.length;
  }

  /** The next indexed candidate, or undefined when none is left. */
  next(): Candidate | undefined {
    while (this.offset >= this.entry.rows.length && !this.entry.done) {
      this.readPage();
    }
    const candidate = this.entry.rows[this.offset];
    if (candidate) this.offset += 1;
    return candidate;
  }

  private readPage(): void {
    const { where, params } = candidateClauses(this.scope, this.options);
    const cursor = this.entry.cursor;
    if (cursor) {
      where.push(`(${RECENCY} < ? OR (${RECENCY} = ? AND s.session_id < ?))`);
      params.push(cursor.at, cursor.at, cursor.sessionId);
    }
    const rows = this.driver.all(
      `${CANDIDATE_SELECT}
        ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY ${RECENCY} DESC, s.session_id DESC
        LIMIT ?`,
      [...params, CANDIDATE_PAGE_ROWS]
    );
    const last = rows.at(-1);
    if (last) {
      this.entry.cursor = {
        at: readOptionalInt(last, 'last_event_at') ?? -1,
        sessionId: readText(last, 'session_id'),
      };
    }
    if (rows.length < CANDIDATE_PAGE_ROWS) this.entry.done = true;
    for (const row of rows) {
      const candidate = toCandidate(row, this.sessionsDir);
      if (candidate) this.entry.rows.push(candidate);
    }
  }
}

/**
 * The trusted filters of `candidates`, from the store's cache while a
 * session's ingest identity holds and otherwise from SQLite.
 */
function loadFilters(
  driver: SqliteDriver | undefined,
  candidates: readonly Candidate[],
  cache: SessionSearchCache | undefined,
  into: Map<string, Uint8Array>
): void {
  const missing: Candidate[] = [];
  for (const candidate of candidates) {
    if (!candidate.filterIdentity || into.has(candidate.sessionId)) continue;
    const cached = cache?.filters.get(candidate.sessionId);
    if (cached?.identity === candidate.filterIdentity) {
      into.set(candidate.sessionId, cached.filter);
    } else {
      missing.push(candidate);
    }
  }
  if (!driver) return;
  for (let start = 0; start < missing.length; start += FILTER_QUERY_IDS) {
    const group = missing.slice(start, start + FILTER_QUERY_IDS);
    const byId = new Map(
      group.map((candidate) => [candidate.sessionId, candidate])
    );
    const rows = driver.all(
      `SELECT session_id, filter FROM session_term_filters
        WHERE session_id IN (${placeholders(group)})`,
      group.map((candidate) => candidate.sessionId)
    );
    for (const row of rows) {
      const sessionId = readText(row, 'session_id');
      const filter = readBlob(row, 'filter');
      if (filter.byteLength === 0) continue;
      into.set(sessionId, filter);
      const identity = byId.get(sessionId)?.filterIdentity;
      if (cache && identity) cache.filters.set(sessionId, { identity, filter });
    }
  }
}

/**
 * A transcript the index does not hold: its summary and settings decide.
 * `failed` when the files could not be read, so the search is not exhaustive.
 */
async function unindexedCandidate(
  sessionsDir: string,
  transcriptPath: string,
  scope: SessionSearchScope,
  options: SessionSearchOptions
): Promise<(Candidate & { readonly size: number }) | 'failed' | undefined> {
  const sessionId = path.basename(transcriptPath, '.jsonl');
  const projectKey = sessionProjectKey(sessionsDir, transcriptPath);
  const tree = options.rootSessionId !== undefined;
  options.signal?.throwIfAborted();
  if (
    !tree &&
    options.projectKey !== undefined &&
    options.projectKey !== projectKey
  )
    return undefined;
  if (options.excludeSessionIds?.includes(sessionId)) return undefined;
  const paths = sessionFilePathsForProjectKey({
    sessionsDir,
    projectKey,
    sessionId,
  });
  if (!paths) return undefined;
  try {
    const stat = await fs.promises.stat(transcriptPath);
    options.signal?.throwIfAborted();
    if (!tree && options.since !== undefined && stat.mtimeMs < options.since)
      return undefined;
    if (!tree && options.until !== undefined && stat.mtimeMs > options.until)
      return undefined;
    const { summary, archived, tags } = await readSessionScope(
      paths,
      !options.includeArchived ||
        (options.sessionType !== undefined &&
          options.sessionType !== SessionTypeFilter.All) ||
        (options.sessionTypes?.length ?? 0) > 0
    );
    if (
      !summary ||
      !isSessionVisibleForActiveOrg({
        sessionOrganizationId: summary.organizationId,
        activeOrganizationId: scope.activeOrganizationId,
        additionalOrganizationIds: scope.additionalOrganizationIds,
        airgapEnabled: scope.airgapEnabled,
      }) ||
      (!tree &&
        options.includeChildren === false &&
        !!summary.callingSessionId) ||
      (!tree && !options.includeArchived && archived)
    )
      return undefined;
    return {
      sessionId,
      projectKey,
      transcriptPath,
      title: summary.title,
      callingSessionId: summary.callingSessionId,
      tags,
      archived,
      lastEventAtMs: stat.mtimeMs,
      size: stat.size,
      scanIdentity: JSON.stringify([
        transcriptPath,
        stat.size,
        stat.mtimeMs,
        stat.ctimeMs,
      ]),
    };
  } catch (error) {
    logWarnOnce(
      'session-index-search-candidate-failed',
      'Could not inspect session search candidate',
      databaseFailureMetadata(error)
    );
    // A file gone since the listing, or a summary that does not parse, is no
    // candidate; a read the filesystem refused leaves the answer unknown.
    const code = getErrorCode(error);
    return code === undefined || code === 'ENOENT' ? undefined : 'failed';
  }
}

/**
 * The only characters outside ASCII that Unicode simple case folding, and so
 * ripgrep's --ignore-case, equates with an ASCII letter: the Kelvin sign and
 * the long s.
 */
const SIMPLE_FOLDS_TO_ASCII = ['\u212a', '\u017f'];
/**
 * The ASCII letters a case-insensitive literal match may spell with one of
 * those characters: the ones the shared fold also maps them to, since a
 * match counts only where it agrees. The tokenizer stores only ASCII word
 * characters, so a session can match a term the filter does not hold for it:
 * `Kelvin` spelled with the Kelvin sign is stored as `elvin`.
 */
const NON_ASCII_SPELLED_LETTERS = new Set(
  SIMPLE_FOLDS_TO_ASCII.map(foldSessionSearchText).filter((char) =>
    /^[a-z]$/.test(char)
  )
);

/**
 * What the term filter can prove about a literal query's matches. A word run
 * with a non-word character on both sides is a whole term of the text; one
 * with a non-word character only before it begins a word, so its word prefix
 * is in the filter; one with a non-word character only after it ends a word,
 * which the filter cannot check, nor can a lone run, which may sit inside a
 * word. In whole-word mode every run is a whole term. A case-insensitive run
 * holding a letter a non-ASCII character can stand for proves nothing.
 */
function literalPlan(
  query: string,
  wholeWord: boolean,
  caseSensitive: boolean
): { required: number[] } {
  if ([...query].some((char) => char.charCodeAt(0) > 127)) {
    return { required: [] };
  }
  const runs = /[A-Za-z0-9]+/g;
  const whole: string[] = [];
  const prefixes: number[] = [];
  for (let match = runs.exec(query); match; match = runs.exec(query)) {
    if (
      !caseSensitive &&
      [...match[0].toLowerCase()].some((char) =>
        NON_ASCII_SPELLED_LETTERS.has(char)
      )
    )
      continue;
    const before = match.index > 0;
    const after = match.index + match[0].length < query.length;
    if (wholeWord || (before && after)) {
      whole.push(match[0]);
    } else if (before) {
      const prefix = queryPrefixHash(match[0]);
      if (prefix !== undefined) prefixes.push(prefix);
    }
  }
  return {
    required: [...new Set([...queryTermHashes(whole.join(' ')), ...prefixes])],
  };
}

const CONTROL_ESCAPES: Readonly<Record<string, string>> = {
  n: '\n',
  r: '\r',
  t: '\t',
};

/** The index just past a character class opening at `start`, or -1. */
function classEnd(source: string, start: number): number {
  let end = start + 1;
  // A leading `]` or `^]` is a literal member, not the close.
  if (source[end] === '^') end += 1;
  if (source[end] === ']') end += 1;
  for (; end < source.length && source[end] !== ']'; end += 1) {
    if (source[end] === '\\') {
      end += 1;
    } else if (source[end] === '[') {
      // A nested class or `[:name:]`.
      const nested = classEnd(source, end);
      if (nested < 0) return -1;
      end = nested - 1;
    }
  }
  return end < source.length ? end + 1 : -1;
}

/** The short escapes `JSON.stringify` writes for control characters; the rest become `\u00XX`. */
const JSON_CONTROL_ESCAPES: Readonly<Record<string, string>> = {
  '\b': 'b',
  '\t': 't',
  '\n': 'n',
  '\f': 'f',
  '\r': 'r',
};

/**
 * A regex over decoded text, rewritten to match that text as a transcript
 * line JSON-encodes it: `\n`, `\r`, `\t`, a quote and a backslash become
 * their two-character escapes, other control characters their `JSON.stringify`
 * escapes, and U+2028/U+2029 the `\u` escapes `escapeJsonLineSeparators`
 * writes. Character classes are copied unchanged; see
 * the README for what that cannot translate.
 */
function jsonEncodedRegex(source: string): string {
  let out = '';
  for (let i = 0; i < source.length;) {
    const char = source[i];
    if (char === '[') {
      const end = classEnd(source, i);
      // Unbalanced: left for ripgrep's validation to reject.
      if (end < 0) return source;
      out += source.slice(i, end);
      i = end;
    } else if (char === '\\') {
      const next = source[i + 1] ?? '';
      out +=
        next in CONTROL_ESCAPES
          ? `(?:\\\\${next})`
          : next === '\\'
            ? '(?:\\\\\\\\)'
            : next === '"'
              ? '(?:\\\\")'
              : `\\${next}`;
      i += 2;
    } else {
      out +=
        char === '"'
          ? '(?:\\\\")'
          : char === '\u2028' || char === '\u2029'
            ? `(?:\\\\u${char.charCodeAt(0).toString(16)})`
            : char !== undefined && char < ' '
              ? `(?:\\\\${JSON_CONTROL_ESCAPES[char] ?? `u${char.charCodeAt(0).toString(16).padStart(4, '0')}`})`
              : char;
      i += 1;
    }
  }
  return out;
}

function patternFor(options: SessionSearchOptions): Pattern | undefined {
  if (!options.query || options.query.length > MAX_SESSION_SEARCH_QUERY_LENGTH)
    return undefined;
  const wholeWord = options.wholeWord === true;
  const caseSensitive = options.caseSensitive === true;
  const snippetRadius = options.contextChars ?? SNIPPET_RADIUS;
  const kinds =
    options.kinds === undefined ? {} : { kinds: new Set(options.kinds) };
  if (options.match === 'terms_any') {
    const terms = splitSessionSearchTerms(options.query);
    if (terms.length === 0) return undefined;
    const escaped = terms.map((term) => {
      const literal = (
        caseSensitive ? term : foldSessionSearchText(term)
      ).replace(/[\\.+*?()|[\]{}^$]/g, '\\$&');
      return jsonEncodedRegex(
        caseSensitive ? literal : literal.replaceAll('i', '[iİ]')
      );
    });
    return {
      mode: 'regex',
      source: `(?:${escaped.join('|')})`,
      terms,
      query: options.query,
      wholeWord: false,
      caseSensitive,
      snippetRadius,
      ...kinds,
    };
  }
  if (options.match === 'regex') {
    const planned = planSessionSearchRegex(options.query, { caseSensitive });
    if (!planned.ok)
      throw new MetaError('Search query rejected', {
        source: 'session-search-query',
      });
    const literals = [...new Set(planned.requiredLiterals.flat())];
    const escaped = literals.map((literal) =>
      jsonEncodedRegex(literal.replace(/[\\.+*?()|[\]{}^$]/g, '\\$&'))
    );
    return {
      mode: 'regex',
      source: `(?:${escaped.join('|')})`,
      decodedRegex: options.query,
      wholeWord: false,
      caseSensitive,
      snippetRadius,
      ...kinds,
    };
  }
  if (options.mode === 'regex') {
    // Never compile a user regex with the JS engine, even for validation.
    // A short pattern can backtrack indefinitely on a long transcript line.
    return {
      mode: 'regex',
      source: jsonEncodedRegex(options.query),
      wholeWord,
      caseSensitive,
      snippetRadius,
      ...kinds,
    };
  }
  return {
    mode: 'literal',
    // Transcripts are JSONL, so the term is matched as the writer serializes it.
    source: escapeJsonLineSeparators(JSON.stringify(options.query)).slice(
      1,
      -1
    ),
    needle: caseSensitive
      ? options.query
      : foldSessionSearchText(options.query),
    wholeWord,
    caseSensitive,
    snippetRadius,
    ...kinds,
  };
}

/**
 * A pattern for the lines that may hold a whole-word match, in raw JSON: the
 * term with no word character on either side, where a character before it
 * may also be a JSON escape that ends in a letter or digit (`\n`, `\u00e9`).
 * It finds a superset of the lines; only their substring matches are checked.
 */
function wordBoundedPattern(pattern: Pattern): Pattern {
  const term =
    pattern.mode === 'literal'
      ? pattern.source.replace(/[\\.+*?()|[\]{}^$]/g, '\\$&')
      : `(?:${pattern.source})`;
  return {
    ...pattern,
    mode: 'regex',
    source:
      String.raw`(?:^|[^\p{L}\p{N}_]|\\[nrtbf]|\\u[0-9A-Fa-f]{4})` +
      term +
      String.raw`(?:$|[^\p{L}\p{N}_])`,
  };
}

function matcherArgs(pattern: Pattern): string[] {
  return [
    '--no-config',
    '--no-messages',
    // Transcripts can contain NUL; without --text rg treats such a file as
    // binary and can silently skip a match after the NUL.
    '--text',
    ...(pattern.mode === 'literal'
      ? ['--fixed-strings']
      : ['--engine', 'default']),
    ...(pattern.caseSensitive ? [] : ['--ignore-case']),
  ];
}

/**
 * Ripgrep's default engine is linear-time. A process timeout and output cap
 * also bound an unavailable or hung binary and a pattern with huge output,
 * and an aborted signal kills the child.
 * No shell, stderr, argv, stdin, or child error is included in telemetry.
 */
function runRipgrep(
  rgPath: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly input?: string;
    readonly maxBuffer: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }
): Promise<{ outcome: RgOutcome; stdout: Buffer; stderr: boolean }> {
  return new Promise((resolve) => {
    const child = execFile(
      rgPath,
      args,
      {
        cwd: options.cwd,
        encoding: 'buffer',
        maxBuffer: options.maxBuffer,
        windowsHide: true,
        ...(options.timeoutMs === undefined
          ? {}
          : { timeout: Math.max(1, options.timeoutMs) }),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout, stderr) => {
        const outcome: RgOutcome = !error
          ? 'match'
          : error.code === 1
            ? 'no-match'
            : error.code === 2
              ? 'error'
              : error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
                ? 'capped'
                : 'unavailable';
        resolve({ outcome, stdout, stderr: stderr.length > 0 });
      }
    );
    // A pattern ripgrep rejects may exit before stdin drains. Ignore that
    // pipe's EPIPE; the callback above reports the sanitized exit status.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(options.input);
  });
}

/**
 * The ripgrep the host ships, which it may extract only on first use, so it
 * is asked at each search rather than at registration. Rejects when the host
 * cannot provide one.
 */
let resolveRipgrepPath: (() => Promise<string>) | undefined;

export function configureRipgrep(
  resolve: (() => Promise<string>) | undefined
): void {
  resolveRipgrepPath = resolve;
}

/** Undefined when no host ripgrep is configured or it cannot be resolved. */
async function hostRipgrepPath(): Promise<string | undefined> {
  if (!resolveRipgrepPath) return undefined;
  try {
    return await resolveRipgrepPath();
  } catch (error) {
    logWarnOnce(
      'session-index-search-ripgrep-unresolved',
      'Could not resolve the host ripgrep for session search',
      { source: 'session-index', cause: error }
    );
    return undefined;
  }
}

function logMatcherFailure(): void {
  logWarnOnce(
    'session-index-search-file-failed',
    'Could not scan session transcript',
    databaseFailureMetadata(
      new MetaError('Session search matcher unavailable', {
        source: 'session-index',
        state: 'matcher-unavailable',
      })
    )
  );
}

/**
 * Candidates in order, split so that each ripgrep call stays within
 * {@link SCAN_BATCH_FILES} and the platform's command-line length.
 */
function scanBatches(
  order: readonly Candidate[],
  sessionsDir: string
): Candidate[][] {
  const batches: Candidate[][] = [];
  let batch: Candidate[] = [];
  let chars = 0;
  for (const candidate of order) {
    const length =
      path.relative(sessionsDir, candidate.transcriptPath).length + 3;
    if (
      batch.length > 0 &&
      (batch.length >= SCAN_BATCH_FILES ||
        chars + length > SCAN_BATCH_MAX_PATH_CHARS)
    ) {
      batches.push(batch);
      batch = [];
      chars = 0;
    }
    batch.push(candidate);
    chars += length;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

function timeoutFor(pattern: Pattern, deadline: number): number | undefined {
  return pattern.mode === 'regex' && Number.isFinite(deadline)
    ? Math.min(REGEX_PROCESS_TIMEOUT_MS, deadline - Date.now())
    : undefined;
}

const availability = new Map<string, Promise<RgOutcome>>();

/**
 * Whether ripgrep runs, once per process and binary. An unavailable binary
 * is asked again next time.
 */
function ripgrepAvailability(rgPath: string): Promise<RgOutcome> {
  const known = availability.get(rgPath);
  if (known) return known;
  const run = runRipgrep(
    rgPath,
    ['--no-config', '--fixed-strings', '-e', '', '--', '-'],
    { maxBuffer: 1024 }
  ).then(({ outcome }) => {
    if (outcome === 'unavailable') availability.delete(rgPath);
    return outcome;
  });
  availability.set(rgPath, run);
  return run;
}

/**
 * Whether ripgrep accepts a regex, for a search with no transcript to scan;
 * every other search learns it from its first batch.
 */
async function validateRegex(
  rgPath: string,
  source: string
): Promise<boolean | undefined> {
  const { outcome } = await runRipgrep(
    rgPath,
    ['--no-config', '--engine', 'default', '-e', source, '--', '-'],
    { maxBuffer: 1024, timeoutMs: REGEX_PROCESS_TIMEOUT_MS }
  );
  return outcome === 'error'
    ? false
    : outcome === 'match' || outcome === 'no-match'
      ? true
      : undefined;
}

/**
 * Parse `--only-matching --byte-offset --line-number --heading --null`
 * output: a path and NUL, then `line:offset:match` rows, a blank line between
 * files. The path is read up to its NUL first, since a project directory's
 * name may hold a newline. A row cut off by the output cap has no newline and
 * is not read.
 */
function parseScan(
  stdout: Buffer,
  byFile: ReadonlyMap<string, Candidate>,
  into: Map<string, FileMatches>
): void {
  let current: FileMatches | undefined;
  for (let rowStart = 0; rowStart < stdout.length;) {
    let start = rowStart;
    if (current === undefined) {
      const nul = stdout.indexOf(0, rowStart);
      if (nul < 0) return;
      const file = stdout.toString('utf8', rowStart, nul);
      const candidate = byFile.get(file) ?? byFile.get(path.normalize(file));
      // An unknown file's rows are read and dropped.
      current = new Map();
      if (candidate) into.set(candidate.sessionId, current);
      start = nul + 1;
    }
    const rowEnd = stdout.indexOf(NEWLINE, start);
    if (rowEnd < 0) return;
    rowStart = rowEnd + 1;
    if (rowEnd === start) {
      current = undefined;
      continue;
    }
    const lineColon = stdout.indexOf(0x3a, start);
    const offsetColon =
      lineColon < 0 ? -1 : stdout.indexOf(0x3a, lineColon + 1);
    if (offsetColon < 0 || offsetColon >= rowEnd) continue;
    const line = Number(stdout.toString('latin1', start, lineColon));
    const at = Number(stdout.toString('latin1', lineColon + 1, offsetColon));
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(at)) continue;
    const ranges = current.get(line) ?? [];
    ranges.push({ start: at, end: at + (rowEnd - offsetColon - 1) });
    current.set(line, ranges);
  }
}

/**
 * One ripgrep pass over a batch: each transcript's first
 * {@link MAX_MATCH_LINES} matching lines (every one, within
 * {@link RESCAN_OUTPUT_LIMIT_BYTES}, for `allLines`) and the byte range of
 * every match on them.
 * A line is one persisted event, and the ranges are all the page reads;
 * nothing is parsed. `complete` is false when ripgrep failed or its output
 * was capped, and `matches` then holds what it reported.
 */
async function scanBatch(
  rgPath: string,
  sessionsDir: string,
  pattern: Pattern,
  batch: readonly Candidate[],
  deadline: number,
  signal: AbortSignal | undefined,
  allLines = false
): Promise<BatchScan> {
  const matches = new Map<string, FileMatches>();
  if (batch.length === 0) return { matches, complete: true };
  if (Date.now() >= deadline) return { matches, complete: false };
  // Relative to the sessions directory to keep the command line short.
  const byFile = new Map(
    batch.map((candidate) => [
      path.relative(sessionsDir, candidate.transcriptPath),
      candidate,
    ])
  );
  const { outcome, stdout, stderr } = await runRipgrep(
    rgPath,
    [
      ...matcherArgs(pattern),
      '--only-matching',
      '--byte-offset',
      '--line-number',
      ...(allLines ? [] : ['--max-count', String(MAX_MATCH_LINES)]),
      // Without it a batch of one prints no path.
      '--with-filename',
      '--heading',
      '--null',
      '-e',
      pattern.source,
      // A project key may start with `-`.
      '--',
      ...byFile.keys(),
    ],
    {
      cwd: sessionsDir,
      maxBuffer: allLines ? RESCAN_OUTPUT_LIMIT_BYTES : SCAN_OUTPUT_LIMIT_BYTES,
      timeoutMs: timeoutFor(pattern, deadline),
      signal,
    }
  );
  signal?.throwIfAborted();
  // With --no-messages a file error prints nothing, so anything on stderr
  // with exit code 2 is ripgrep rejecting the pattern.
  if (pattern.mode === 'regex' && outcome === 'error' && stderr) {
    return { matches, complete: false, invalid: true };
  }
  const complete = outcome === 'match' || outcome === 'no-match';
  if (outcome === 'error' || outcome === 'unavailable') logMatcherFailure();
  // Exit code 2 still reports every file it read; only the files it could
  // not read are lost.
  if (outcome !== 'no-match' && outcome !== 'unavailable') {
    parseScan(stdout, byFile, matches);
  }
  return { matches, complete };
}

/**
 * The bytes from the start of a match line to just past its last match: read
 * forward from the first match, then backwards in bounded chunks to the
 * line's start, so no byte is read twice. Undefined past the line cap.
 */
async function readLineWindow(
  handle: fs.promises.FileHandle,
  matches: readonly ByteRange[],
  tailBytes: number
): Promise<{ bytes: Buffer; start: number } | undefined> {
  const [firstMatch] = matches;
  if (firstMatch === undefined) return undefined;
  const first = firstMatch.start;
  const end = (matches.at(-1)?.end ?? first) + tailBytes;
  const forward = Buffer.alloc(end - first);
  const read = await handle.read(forward, 0, forward.length, first);
  const parts = [forward.subarray(0, read.bytesRead)];
  let start = first;
  // Doubling from a small chunk: a match near its line's start reads little.
  for (let chunkBytes = LINE_READ_FIRST_CHUNK_BYTES; start > 0;) {
    if (first - start > SESSION_TRANSCRIPT_MAX_LINE_BYTES) return undefined;
    const from = Math.max(0, start - chunkBytes);
    chunkBytes = Math.min(chunkBytes * 2, LINE_READ_CHUNK_BYTES);
    const chunk = Buffer.alloc(start - from);
    const back = await handle.read(chunk, 0, chunk.length, from);
    const piece = chunk.subarray(0, back.bytesRead);
    const newline = piece.lastIndexOf(NEWLINE);
    if (newline >= 0) {
      parts.unshift(piece.subarray(newline + 1));
      start = from + newline + 1;
      break;
    }
    parts.unshift(piece);
    start = from;
  }
  return { bytes: Buffer.concat(parts), start };
}

interface Frame {
  readonly array: boolean;
  key: string | number | undefined;
  expectKey: boolean;
  readonly fields: {
    type?: string;
    role?: string;
    systemNotice?: true;
    name?: string;
    tool_use_id?: string;
  };
}

function escapeLength(line: Buffer, at: number): number {
  if (line[at] !== BACKSLASH) return 1;
  return line[at + 1] === LOWER_U ? 6 : 2;
}

/** The JSON string body `bytes` decoded, or undefined if it is not one. */
function decodeStringBody(bytes: Buffer): string | undefined {
  try {
    const value: unknown = JSON.parse(`"${bytes.toString('utf8')}"`);
    return typeof value === 'string' ? value : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

interface LocatedMatch {
  readonly location: PersistedStringLocation;
  /** Where the value's text starts: past a string's opening quote. */
  readonly valueStart: number;
  /** Set for a number or boolean: just past its last byte. */
  readonly valueEnd?: number;
}

function locationOf(
  frames: readonly Frame[],
  scalar: boolean
): PersistedStringLocation {
  return {
    path: frames.map((frame) => frame.key ?? ''),
    objects: frames.map((frame): PersistedObjectFields => ({
      ...frame.fields,
    })),
    ...(scalar ? { scalar } : {}),
  };
}

/** The first byte of a number, `true` or `false`; never of `null`. */
function isScalarStart(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) ||
    byte === 0x2d ||
    byte === 0x74 ||
    byte === 0x66
  );
}

function isScalarByte(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    (byte >= 0x41 && byte <= 0x5a) ||
    byte === 0x2e ||
    byte === 0x2b ||
    byte === 0x2d
  );
}

/**
 * Where each match sits in one raw JSON line, by a walk over its bytes that
 * tracks only containers, keys, the short `type`/`role`/`name` fields and a
 * message's `systemNotice` marker, and stops after the last match. A match
 * that does not start on a character boundary inside a string value (a key,
 * structure, or the middle of an escape) or lie wholly within a number or
 * boolean has no location. Fields written after a match are not seen;
 * Factory writes `type`, `role`, `systemNotice` and `name` before the
 * content they describe.
 */
function locateMatches(
  line: Buffer,
  matches: readonly ByteRange[]
): (LocatedMatch | undefined)[] {
  const located: (LocatedMatch | undefined)[] = matches.map(() => undefined);
  const frames: Frame[] = [];
  let next = 0;
  for (let i = 0; i < line.length && next < matches.length;) {
    while (next < matches.length) {
      const match = matches[next];
      if (match === undefined || match.start >= i) break;
      next += 1;
    }
    const byte = line[i];
    if (byte === undefined) break;
    const container = frames.at(-1);
    if (
      container &&
      (container.array || !container.expectKey) &&
      isScalarStart(byte)
    ) {
      let end = i + 1;
      while (end < line.length) {
        const scalarByte = line[end];
        if (scalarByte === undefined || !isScalarByte(scalarByte)) break;
        end += 1;
      }
      // Mirrors isSystemNotice on the raw token, which is not yet a value.
      if (
        !container.array &&
        container.key === 'systemNotice' &&
        line.toString('latin1', i, end) === 'true'
      )
        container.fields.systemNotice = true;
      while (next < matches.length) {
        const match = matches[next];
        if (match === undefined || match.start >= end) break;
        if (match.end <= end) {
          located[next] = {
            location: locationOf(frames, true),
            valueStart: i,
            valueEnd: end,
          };
        }
        next += 1;
      }
      i = end;
      continue;
    }
    if (byte === QUOTE) {
      const valueStart = i + 1;
      const top = frames.at(-1);
      const isKey = top !== undefined && !top.array && top.expectKey;
      const firstHere = next;
      let j = valueStart;
      while (j < line.length && line[j] !== QUOTE && line[j] !== NEWLINE) {
        while (next < matches.length) {
          const match = matches[next];
          if (match === undefined || match.start > j) break;
          if (match.start === j && !isKey) {
            located[next] = { location: locationOf(frames, false), valueStart };
          }
          next += 1;
        }
        j += escapeLength(line, j);
      }
      if (top && isKey) {
        top.key = decodeStringBody(line.subarray(valueStart, j));
        top.expectKey = false;
      } else if (
        top &&
        !top.array &&
        (top.key === 'type' ||
          top.key === 'role' ||
          top.key === 'name' ||
          top.key === 'tool_use_id') &&
        j - valueStart <= 256
      ) {
        top.fields[top.key] = decodeStringBody(line.subarray(valueStart, j));
        // A match in this very value (a tool's name) describes it too.
        for (let k = firstHere; k < next; k += 1) {
          if (located[k])
            located[k] = { location: locationOf(frames, false), valueStart };
        }
      }
      i = j + 1;
      continue;
    }
    if (byte === 0x7b) {
      frames.push({
        array: false,
        key: undefined,
        expectKey: true,
        fields: {},
      });
    } else if (byte === 0x5b) {
      frames.push({ array: true, key: 0, expectKey: false, fields: {} });
    } else if (byte === 0x7d || byte === 0x5d) {
      frames.pop();
    } else if (byte === 0x2c) {
      const top = frames.at(-1);
      if (top?.array) top.key = Number(top.key) + 1;
      else if (top) top.expectKey = true;
    }
    i += 1;
  }
  return located;
}

/** Whether a match ends on a character boundary within its string value. */
function endsWithinValue(line: Buffer, match: ByteRange): boolean {
  let j = match.start;
  while (j < match.end) {
    if (j >= line.length || line[j] === QUOTE || line[j] === NEWLINE)
      return false;
    j += escapeLength(line, j);
  }
  return j === match.end && j <= line.length;
}

/** The decoded rest of the string value after `from`, within the read bytes. */
function valueAfter(
  line: Buffer,
  from: number,
  tailBytes: number
): { text: string; closed: boolean } {
  const limit = Math.min(line.length, from + tailBytes);
  let j = from;
  while (j < limit && line[j] !== QUOTE && line[j] !== NEWLINE) {
    const length = escapeLength(line, j);
    if (j + length > limit) break;
    j += length;
  }
  const closed = line[j] === QUOTE;
  // A read that stopped inside a UTF-8 character leaves a replacement mark.
  const text = (decodeStringBody(line.subarray(from, j)) ?? '').replace(
    /\uFFFD+$/,
    ''
  );
  return { text, closed };
}

/** `text` without `ranges`, and where `at`, outside them, lands in the rest. */
function withoutRanges(
  text: string,
  ranges: readonly (readonly [number, number])[],
  at: number
): { text: string; at: number } {
  let kept = '';
  let cursor = 0;
  let shifted = at;
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (end <= cursor) continue;
    const from = Math.max(start, cursor);
    kept += text.slice(cursor, from);
    if (end <= at) shifted -= end - from;
    cursor = end;
  }
  return { text: kept + text.slice(cursor), at: shifted };
}

/**
 * The first match on a line that lies in searchable content, as a hit, and
 * whether any such match on the line is text a user wrote. Only the matched
 * string values are decoded, never the line or its event.
 */
function hitOnLine(
  bytes: Buffer,
  matches: readonly ByteRange[],
  lineNumber: number,
  pattern: Pattern
):
  | {
      hit: SessionSearchMessageHit;
      userMatched: boolean;
      toolUseId?: string;
      summary?: boolean;
      relevance?: ReturnType<typeof sessionSearchTermRelevance>;
    }
  | undefined {
  const located = locateMatches(bytes, matches);
  const classified = new Map<number, SearchableString | null>();
  const fieldAt = (at: LocatedMatch): SearchableString | null => {
    const known = classified.get(at.valueStart);
    if (known !== undefined) return known;
    const source = searchableStringAt(at.location);
    const field =
      source && (!pattern.kinds || pattern.kinds.has(source.kind))
        ? source
        : null;
    classified.set(at.valueStart, field);
    return field;
  };
  let relevance: ReturnType<typeof sessionSearchTermRelevance> | undefined;
  if (pattern.terms !== undefined && pattern.query !== undefined) {
    const fields = new Map<number, { end: number; scalar: boolean }>();
    for (const [index, match] of matches.entries()) {
      const at = located[index];
      if (!at || !endsWithinValue(bytes, match)) continue;
      const field = fieldAt(at);
      if (!field) continue;
      const old = fields.get(at.valueStart);
      if (!old || match.end > old.end)
        fields.set(at.valueStart, {
          end: match.end,
          scalar: at.valueEnd !== undefined,
        });
    }
    const texts: string[] = [];
    for (const [start, field] of fields) {
      const source = classified.get(start);
      const head = decodeStringBody(bytes.subarray(start, field.end));
      if (!source || head === undefined) continue;
      const text =
        head +
        (field.scalar
          ? ''
          : valueAfter(
              bytes,
              field.end,
              snippetTailBytes(pattern.snippetRadius)
            ).text);
      texts.push(
        withoutRanges(
          text,
          injectedTextRanges(text, source.kind, source.role),
          0
        ).text
      );
    }
    relevance = sessionSearchTermRelevance(
      texts,
      pattern.query,
      pattern.caseSensitive
    );
  }
  let first: SessionSearchMessageHit | undefined;
  let toolUseId: string | undefined;
  let summary = false;
  for (const [index, match] of matches.entries()) {
    const at = located[index];
    if (!at || !endsWithinValue(bytes, match)) continue;
    const field = fieldAt(at);
    if (!field) continue;
    // Relevance already covers every field; only user text can improve this hit.
    if (first && !isSessionSearchUserMatch(field)) continue;
    const before = decodeStringBody(bytes.subarray(at.valueStart, match.start));
    const text = decodeStringBody(bytes.subarray(match.start, match.end));
    if (before === undefined || text === undefined || text.length === 0)
      continue;
    const matchStart = before.length;
    const matchEnd = matchStart + text.length;
    if (
      pattern.terms !== undefined &&
      !pattern.terms.some(
        (term) =>
          (pattern.caseSensitive ? term : foldSessionSearchText(term)) ===
          (pattern.caseSensitive ? text : foldSessionSearchText(text))
      )
    )
      continue;
    const after =
      at.valueEnd === undefined
        ? valueAfter(bytes, match.end, snippetTailBytes(pattern.snippetRadius))
        : {
            text: bytes.toString('latin1', match.end, at.valueEnd),
            closed: true,
          };
    // The text after the match too, so a frame that closes or opens past it
    // is recognized.
    const context = `${before}${text}${after.text}`;
    const injected = injectedTextRanges(context, field.kind, field.role);
    if (injected.some(([start, end]) => start < matchEnd && end > matchStart))
      continue;
    // Ripgrep folds case by Unicode simple folding, which also equates `σ`
    // and `ς`; a match counts only where the shared case rule agrees. A
    // summary rewritten since the scan also moves every offset after it.
    if (
      pattern.needle !== undefined &&
      (pattern.caseSensitive ? text : foldSessionSearchText(text)) !==
        pattern.needle
    )
      continue;
    // Two units on each side hold a whole code point.
    const edge = before.slice(-2);
    if (
      pattern.wholeWord &&
      !wholeWordAt(
        `${edge}${text}${after.text.slice(0, 2)}`,
        edge.length,
        text.length
      )
    )
      continue;
    const userMatched = isSessionSearchUserMatch(field);
    if (first) {
      if (userMatched)
        return { hit: first, userMatched, toolUseId, summary, relevance };
      continue;
    }
    // Only the radius around this match goes in, so the snippet is cut
    // around it rather than around an earlier copy that was rejected, and
    // none of the injected text around it.
    const shown = withoutRanges(context, injected, matchStart);
    const shownBefore = shown.text.slice(0, shown.at);
    const shownAfter = shown.text.slice(shown.at + text.length);
    const lead = shownBefore.slice(-pattern.snippetRadius);
    const tail = shownAfter.slice(0, pattern.snippetRadius);
    let snippet = buildSnippet(
      `${lead}${text}${tail}`,
      text,
      pattern.snippetRadius,
      {
        match: { index: lead.length, length: text.length },
        escapeSourceMarks: true,
      }
    );
    if (lead.length < shownBefore.length && !snippet.startsWith('\u2026'))
      snippet = `\u2026${snippet}`;
    if (
      (tail.length < shownAfter.length || !after.closed) &&
      !snippet.endsWith('\u2026')
    )
      snippet = `${snippet}\u2026`;
    if (pattern.terms !== undefined && pattern.query !== undefined)
      snippet = highlightSessionSearchTerms(
        snippet,
        pattern.query,
        pattern.caseSensitive
      );
    first = {
      ...(relevance === undefined ? {} : { score: relevance.score }),
      ...buildSessionSearchHit(lineDocId(lineNumber), field, [snippet]),
      line: lineNumber,
    };
    toolUseId = field.toolUseId;
    summary = field.summaryField !== undefined;
    if (userMatched)
      return { hit: first, userMatched, toolUseId, summary, relevance };
  }
  return first
    ? { hit: first, userMatched: false, toolUseId, summary, relevance }
    : undefined;
}

/** Tool-result blocks store only tool_use_id, not the tool name. Resolve it from this session, including calls that do not match the query. */
async function toolNamesInTranscript(
  file: string,
  { signal, endsAt }: { signal?: AbortSignal; endsAt: number }
): Promise<ReadonlyMap<string, string>> {
  signal?.throwIfAborted();
  const names = new Map<string, string>();
  await visitTranscriptRecordBuffers(
    file,
    (record) => {
      let event: unknown;
      try {
        event = JSON.parse(record.toString('utf8'));
      } catch (error) {
        if (error instanceof SyntaxError) return;
        throw error;
      }
      const parsed = SessionListingMessageEventSchema.safeParse(event);
      if (!parsed.success || typeof parsed.data.message.content === 'string')
        return;
      for (const block of parsed.data.message.content) {
        if (
          typeof block === 'object' &&
          block !== null &&
          'type' in block &&
          block.type === 'tool_use' &&
          'id' in block &&
          typeof block.id === 'string' &&
          'name' in block &&
          typeof block.name === 'string'
        )
          names.set(block.id, block.name);
      }
    },
    {
      signal,
      deadlineAtMs: endsAt,
      maxRecordBytes: SESSION_TRANSCRIPT_MAX_LINE_BYTES,
    }
  );
  return names;
}

/** Finish a matched JSONL record without admitting an unbounded line into memory. */
async function completeMatchLine(
  handle: fs.promises.FileHandle,
  window: { bytes: Buffer; start: number }
): Promise<Buffer | undefined> {
  const parts = [window.bytes];
  let size = window.bytes.length;
  let newline = window.bytes.indexOf(NEWLINE);
  if (newline >= 0) return window.bytes.subarray(0, newline);
  while (size <= SESSION_TRANSCRIPT_MAX_LINE_BYTES) {
    const chunk = Buffer.alloc(LINE_READ_CHUNK_BYTES);
    const read = await handle.read(chunk, 0, chunk.length, window.start + size);
    if (read.bytesRead === 0) return Buffer.concat(parts, size);
    const bytes = chunk.subarray(0, read.bytesRead);
    newline = bytes.indexOf(NEWLINE);
    const tail = newline < 0 ? bytes : bytes.subarray(0, newline);
    size += tail.length;
    if (size > SESSION_TRANSCRIPT_MAX_LINE_BYTES) return undefined;
    parts.push(tail);
    if (newline >= 0) return Buffer.concat(parts, size);
  }
  return undefined;
}

/** ECMAScript character classes adapted to Rust, with whole-record anchors and no dot-all. */
function decodedRegexSource(pattern: string): string {
  const classes: Record<string, string> = {
    d: '[0-9]',
    D: '[^0-9]',
    w: '[A-Za-z0-9_]',
    W: '[^A-Za-z0-9_]',
    s: '[\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]',
    S: '[^\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]',
  };
  let source = '';
  let inClass = false;
  // Inside a class, a `-` right after an atom is a range operator and every
  // other `-` an atom; Rust reads `--` as class subtraction, so atoms are escaped.
  let classState: 'start' | 'atom' | 'dash' = 'start';
  const afterAtom = (state: typeof classState) =>
    state === 'dash' ? 'start' : 'atom';
  for (let at = 0; at < pattern.length; at += 1) {
    const char = pattern[at];
    if (char === '[') {
      // ECMAScript's `[^]` matches any character; Rust rejects an empty class.
      if (!inClass && pattern.startsWith('[^]', at)) {
        source += '(?s:.)';
        at += 2;
        continue;
      }
      // `[]` matches nothing; Rust rejects an empty class.
      if (!inClass && pattern.startsWith('[]', at)) {
        source += '(?-u:\\b\\B)';
        at += 1;
        continue;
      }
      if (inClass) classState = afterAtom(classState);
      else classState = 'start';
      source += inClass ? '\\[' : '[';
      inClass = true;
      continue;
    }
    if (char === ']') inClass = false;
    if (char === '\\') {
      const next = pattern[++at] ?? '';
      const high = next === 'u' ? pattern.slice(at + 1, at + 5) : '';
      const low = pattern.slice(at + 7, at + 11);
      if (
        /^[dD][89aAbB][0-9a-fA-F]{2}$/.test(high) &&
        pattern.slice(at + 5, at + 7) === '\\u' &&
        /^[dD][c-fC-F][0-9a-fA-F]{2}$/.test(low)
      ) {
        source += String.fromCharCode(parseInt(high, 16), parseInt(low, 16));
        at += 10;
        if (inClass) classState = afterAtom(classState);
        continue;
      }
      if (inClass) classState = afterAtom(classState);
      // A hex or Unicode escape's digits belong to its one atom.
      const digits =
        (next === 'x'
          ? /^[0-9a-fA-F]{2}/
          : next === 'u'
            ? /^(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4})/
            : undefined
        )?.exec(pattern.slice(at + 1))?.[0] ?? '';
      at += digits.length;
      source +=
        classes[next] ??
        // `/u` admits `\/`, an escape Rust's syntax rejects.
        (next === '/'
          ? '/'
          : next === 'b' || next === 'B'
            ? inClass
              ? '\\x08'
              : `(?-u:\\${next})`
            : `\\${next}${digits}`);
    } else if (inClass && char === '-') {
      if (classState === 'atom' && pattern[at + 1] !== ']') {
        source += '-';
        classState = 'dash';
      } else {
        source += '\\-';
        classState = afterAtom(classState);
      }
    } else {
      if (inClass && !(char === '^' && pattern[at - 1] === '['))
        classState = afterAtom(classState);
      source +=
        !inClass && char === '.'
          ? '[^\\n\\r\\u2028\\u2029]'
          : inClass && (char === '&' || char === '~')
            ? `\\${char}`
            : char === '\n'
              ? '\\n'
              : char === '\r'
                ? '\\r'
                : char === '\u0000'
                  ? '\\x00'
                  : char;
    }
  }
  return `(?-m:${source})`;
}

interface DecodedSearchField {
  text: string;
  line: number;
  source: SearchableString;
  summary: boolean;
}

interface MessageHits {
  hits: SessionSearchMessageHit[];
  valid: boolean;
  userMatched: boolean;
  complete: boolean;
  matchCount?: number;
  totals?: SessionSearchHit['totals'];
  matchScore?: number;
}

interface SearchTotals {
  readonly byKind: Record<string, number>;
  readonly toolUse: Record<string, number>;
  readonly toolResult: Record<string, number>;
}

function countSearchTotal(
  totals: SearchTotals,
  kind: SessionSearchDocKind,
  toolName: string | undefined
): void {
  totals.byKind[kind] = (totals.byKind[kind] ?? 0) + 1;
  const tools =
    kind === SessionSearchDocKind.ToolUse
      ? totals.toolUse
      : kind === SessionSearchDocKind.ToolResult
        ? totals.toolResult
        : undefined;
  if (tools === undefined || toolName === undefined) return;
  // Tool names are unrestricted: defining rather than assigning keeps one
  // named `__proto__` or `constructor` an own count.
  Object.defineProperty(tools, toolName, {
    value: (Object.hasOwn(tools, toolName) ? (tools[toolName] ?? 0) : 0) + 1,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Verify only candidate records with the same bounded, linear-time Rust engine on decoded text. */
async function decodedMessageHits(
  pattern: Pattern,
  candidate: Candidate,
  found: FileMatches,
  wanted: number,
  rescan: (
    using: Pattern
  ) => Promise<{ found?: FileMatches; complete: boolean }>,
  options: Pick<SessionSearchOptions, 'includeTotals' | 'signal'> & {
    rgPath: string;
    endsAt: number;
  }
): Promise<MessageHits> {
  let complete = true;
  let lines = found;
  if (found.size >= MAX_MATCH_LINES) {
    const all = await rescan(pattern);
    complete = all.complete;
    lines = all.found ?? found;
  }
  const hits: SessionSearchMessageHit[] = [];
  const counted = new Set<number>();
  const totals: SearchTotals = { byKind: {}, toolUse: {}, toolResult: {} };
  let valid = false;
  let userMatched = false;
  let toolNames: ReadonlyMap<string, string> | undefined;
  const nativeSource = decodedRegexSource(pattern.decodedRegex ?? '');
  let pending: DecodedSearchField[] = [];
  let pendingBytes = 0;
  const inspect = async (
    fields: readonly DecodedSearchField[],
    single = false
  ) => {
    if (fields.length === 0) return;
    options.signal?.throwIfAborted();
    // JS /ui treats these two non-ASCII characters as ASCII word characters.
    // Normalizing them keeps UTF-16 positions, while Rust's ASCII boundary matches JS.
    const texts = fields.map((field) =>
      pattern.caseSensitive
        ? field.text
        : field.text.replace(/[\u212a\u017f]/g, (char) =>
            char === '\u212a' ? 'K' : 's'
          )
    );
    const input = single ? (texts[0] ?? '') : `${texts.join('\u0000')}\u0000`;
    const scanned = await runRipgrep(
      options.rgPath,
      [
        '--no-config',
        '--no-messages',
        '--text',
        '--engine',
        'default',
        '--json',
        '--line-number',
        ...(single ? ['--multiline'] : ['--null-data']),
        ...(pattern.caseSensitive ? [] : ['--ignore-case']),
        '-e',
        nativeSource,
      ],
      {
        input,
        maxBuffer: SCAN_OUTPUT_LIMIT_BYTES,
        signal: options.signal,
        timeoutMs: timeoutFor(pattern, options.endsAt),
      }
    );
    options.signal?.throwIfAborted();
    if (scanned.outcome !== 'match' && scanned.outcome !== 'no-match')
      complete = false;
    for (const line of scanned.stdout.toString('utf8').split('\n')) {
      if (!line) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch (error) {
        if (error instanceof SyntaxError) {
          complete = false;
          continue;
        }
        throw error;
      }
      const parsed = DecodedRegexMatchSchema.safeParse(raw);
      if (!parsed.success) continue;
      const index = single ? 0 : parsed.data.data.line_number - 1;
      const field = fields[index];
      const text = texts[index];
      if (!field || text === undefined) {
        complete = false;
        continue;
      }
      valid = true;
      userMatched ||= isSessionSearchUserMatch(field.source);
      if (field.summary || counted.has(field.line)) continue;
      const match = parsed.data.data.submatches[0];
      if (!match) continue;
      const base = single ? parsed.data.data.absolute_offset : 0;
      const bytes = Buffer.from(text);
      const start = bytes.toString('utf8', 0, base + match.start).length;
      const length = bytes.toString(
        'utf8',
        base + match.start,
        base + match.end
      ).length;
      let source = field.source;
      if (
        source.kind === SessionSearchDocKind.ToolResult &&
        source.toolUseId !== undefined
      ) {
        toolNames ??= await toolNamesInTranscript(
          candidate.transcriptPath,
          options
        );
        const name = toolNames.get(source.toolUseId);
        if (name !== undefined) source = { ...source, toolName: name };
      }
      counted.add(field.line);
      countSearchTotal(totals, source.kind, source.toolName);
      if (hits.length < wanted)
        hits.push({
          ...buildSessionSearchHit(lineDocId(field.line), source, [
            buildSnippet(field.text, '', pattern.snippetRadius, {
              match: { index: start, length },
              escapeSourceMarks: true,
            }),
          ]),
          line: field.line,
        });
    }
  };
  const flush = async () => {
    await inspect(pending);
    pending = [];
    pendingBytes = 0;
  };
  const handle = await fs.promises.open(candidate.transcriptPath, 'r');
  try {
    for (const [lineNumber, ranges] of [...lines].reverse()) {
      options.signal?.throwIfAborted();
      const window = await readLineWindow(
        handle,
        ranges,
        snippetTailBytes(pattern.snippetRadius)
      );
      const bytes =
        window === undefined
          ? undefined
          : await completeMatchLine(handle, window);
      if (bytes === undefined) {
        complete = false;
        continue;
      }
      let event: unknown;
      try {
        event = JSON.parse(bytes.toString('utf8'));
      } catch (error) {
        if (error instanceof SyntaxError) {
          complete = false;
          continue;
        }
        throw error;
      }
      const message = searchableMessageOfEvent(event);
      const summary = SessionSummaryEventSchema.safeParse(event);
      const fields: DecodedSearchField[] = message
        ? message.blocks
            .filter((block) => !pattern.kinds || pattern.kinds.has(block.kind))
            .map((block) => ({
              text: block.text,
              line: lineNumber,
              source: {
                ...block,
                role: message.role,
                ...(isSystemNotice(message) && systemNoticeMarker()),
              },
              summary: false,
            }))
        : summary.success && !pattern.kinds
          ? [summary.data.title, summary.data.cwd].flatMap((text) =>
              text === undefined
                ? []
                : [
                    {
                      text,
                      line: lineNumber,
                      source: { kind: SessionSearchDocKind.MessageText },
                      summary: true,
                    },
                  ]
            )
          : [];
      for (const field of fields) {
        if (
          field.text.includes('\u0000') ||
          /\\(?:x00|u0000|u\{0+\})/.test(nativeSource)
        ) {
          await flush();
          await inspect([field], true);
          continue;
        }
        const size = Buffer.byteLength(field.text) + 1;
        if (pendingBytes + size > 1024 * 1024) await flush();
        pending.push(field);
        pendingBytes += size;
      }
    }
    await flush();
  } finally {
    await handle.close();
  }
  return {
    hits,
    valid,
    userMatched,
    complete,
    ...(options.includeTotals && complete
      ? { matchCount: counted.size, totals }
      : {}),
  };
}

/**
 * Up to `wanted` searchable hits of one session, newest first, from the match
 * ranges its scan reported, whether it has any, and whether one is text a
 * user wrote: only the lines holding them are read, each up to just past its
 * matches. A transcript the scan capped is first scanned again alone, by
 * `rescan`, for its later lines. When the newest lines hold no match a user
 * wrote, up to {@link MAX_EXTRA_INSPECTED_LINES} older ones are read, in
 * whole-word mode only those a word-bounded rescan matches. `complete` is
 * false when a rescan failed or the bound left the user-match key undecided.
 */
async function messageHits(
  pattern: Pattern,
  candidate: Candidate,
  found: FileMatches,
  wanted: number,
  rescan: (
    using: Pattern
  ) => Promise<{ found?: FileMatches; complete: boolean }>,
  options: Pick<SessionSearchOptions, 'includeTotals' | 'signal'> & {
    rgPath: string;
    endsAt: number;
  }
): Promise<MessageHits> {
  if (pattern.decodedRegex !== undefined)
    return await decodedMessageHits(
      pattern,
      candidate,
      found,
      wanted,
      rescan,
      options
    );
  let complete = true;
  let lines = found;
  if (found.size >= MAX_MATCH_LINES) {
    const all = await rescan(pattern);
    complete = all.complete;
    lines = all.found ?? found;
  }
  const hits: SessionSearchMessageHit[] = [];
  const matchedTerms = new Set<string>();
  let phraseMatched = false;
  const totals: SearchTotals = { byKind: {}, toolUse: {}, toolResult: {} };
  let matchCount = 0;
  let toolNames: ReadonlyMap<string, string> | undefined;
  let valid = false;
  let userMatched = false;
  const newestFirst = [...lines].reverse();
  const handle = await fs.promises.open(candidate.transcriptPath, 'r');
  const inspect = async (entries: readonly [number, ByteRange[]][]) => {
    for (const [lineNumber, matches] of entries) {
      options.signal?.throwIfAborted();
      if (
        !options.includeTotals &&
        pattern.terms === undefined &&
        userMatched &&
        hits.length >= wanted
      )
        break;
      const window = await readLineWindow(
        handle,
        matches,
        snippetTailBytes(pattern.snippetRadius)
      );
      if (!window) {
        complete = false;
        continue;
      }
      const lineHit = hitOnLine(
        window.bytes,
        matches.map(({ start, end }) => ({
          start: start - window.start,
          end: end - window.start,
        })),
        lineNumber,
        pattern
      );
      if (!lineHit) continue;
      // A summary is neither a block of a filtered kind nor evidence for one.
      if (lineHit.summary && pattern.kinds) continue;
      for (const term of lineHit.relevance?.terms ?? []) matchedTerms.add(term);
      phraseMatched ||= lineHit.relevance?.phrase === true;
      if (lineHit.summary) {
        valid = true;
        continue;
      }
      let { hit } = lineHit;
      if (
        hit.kind === SessionSearchDocKind.ToolResult &&
        lineHit.toolUseId !== undefined
      ) {
        toolNames ??= await toolNamesInTranscript(
          candidate.transcriptPath,
          options
        );
        const name = toolNames.get(lineHit.toolUseId);
        if (name !== undefined) hit = { ...hit, toolName: name };
      }
      matchCount += 1;
      countSearchTotal(totals, hit.kind, hit.toolName);
      valid = true;
      if (lineHit.userMatched) userMatched = true;
      if (pattern.terms !== undefined) {
        hits.push(hit);
        hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.line - a.line);
        if (hits.length > wanted) hits.pop();
      } else if (hits.length < wanted) hits.push(hit);
    }
  };
  try {
    if (options.includeTotals || pattern.terms !== undefined) {
      await inspect(newestFirst);
    } else {
      await inspect(newestFirst.slice(0, MAX_INSPECTED_LINES));
      let older = newestFirst.slice(MAX_INSPECTED_LINES);
      if (!userMatched && older.length > 0) {
        if (pattern.wholeWord) {
          const words = await rescan(wordBoundedPattern(pattern));
          complete &&= words.complete;
          older = older.filter(
            ([lineNumber]) => words.found?.has(lineNumber) ?? false
          );
        }
        await inspect(older.slice(0, MAX_EXTRA_INSPECTED_LINES));
        if (!userMatched && older.length > MAX_EXTRA_INSPECTED_LINES)
          complete = false;
      }
    }
  } finally {
    await handle.close();
  }
  return {
    hits,
    valid,
    userMatched,
    complete,
    ...(pattern.terms === undefined
      ? {}
      : { matchScore: matchedTerms.size * 2 + Number(phraseMatched) }),
    ...(options.includeTotals && complete ? { matchCount, totals } : {}),
  };
}

/**
 * The shared result order for candidates of one title tier: newest first,
 * then by session id, as the candidate query orders rows.
 */
function newerFirst(a: Candidate, b: Candidate): number {
  return compareSessionSearchRank(
    {
      sessionId: a.sessionId,
      titleTier: 0,
      userMatched: false,
      lastEventAtMs: a.lastEventAtMs,
    },
    {
      sessionId: b.sessionId,
      titleTier: 0,
      userMatched: false,
      lastEventAtMs: b.lastEventAtMs,
    }
  );
}

function planQuery(options: SessionSearchOptions): QueryPlan | undefined {
  const pattern = patternFor(options);
  if (!pattern) return undefined;
  if (pattern.mode === 'regex') return { pattern, required: [] };
  return {
    pattern,
    ...literalPlan(options.query, pattern.wholeWord, pattern.caseSensitive),
  };
}

const INDEX_READ_FAILED = [
  'session-index-search-read-failed',
  'Could not read session index for search; scanning transcripts',
] as const;

/** A lexical search's result with no hits, timed from `started`. */
export function emptySearchResult(
  started: number,
  exhausted = true
): SessionSearchResult {
  return {
    hits: [],
    stats: {
      candidates: 0,
      prefiltered: false,
      scannedFiles: 0,
      matchesFound: 0,
      exhausted,
      ...(exhausted
        ? {}
        : {
            incompleteReason:
              CloudSessionSearchCoverageReason.SourceUnavailable,
          }),
      totalMs: Date.now() - started,
    },
  };
}

/**
 * The key of a substring scan the cache may refine: everything but the query
 * that decides which sessions are candidates and how they match. Whole-word
 * and regex scans are not refined: a longer query need not match only where
 * a shorter one did.
 */
function refinementKey(
  scope: SessionSearchScope,
  options: SessionSearchOptions,
  pattern: Pattern
): string | undefined {
  if (pattern.mode !== 'literal' || pattern.wholeWord) return undefined;
  return JSON.stringify([
    candidateKey(scope, options),
    options.excludeSessionIds ?? [],
    pattern.caseSensitive,
  ]);
}

/** The longest cached query whose raw and encoded forms are contained. */
function refinable(
  cache: SessionSearchCache,
  key: string,
  query: string,
  source: string
): ScanRecord | undefined {
  let best: ScanRecord | undefined;
  for (const [entryKey, record] of cache.scans) {
    if (
      entryKey.startsWith(`${key}\0`) &&
      query.includes(record.query) &&
      source.includes(record.source) &&
      (!best || record.query.length > best.query.length)
    )
      best = record;
  }
  return best;
}

function remember(
  cache: SessionSearchCache,
  key: string,
  record: ScanRecord
): void {
  let ranges = 0;
  for (const lines of record.matches.values()) {
    for (const found of lines.values()) ranges += found.length;
  }
  if (ranges > MAX_CACHED_SCAN_RANGES) return;
  const entryKey = `${key}\0${record.query}`;
  cache.scans.delete(entryKey);
  cache.scans.set(entryKey, record);
  while (cache.scans.size > MAX_CACHED_SCANS) {
    const oldest = cache.scans.keys().next().value;
    if (oldest === undefined) break;
    cache.scans.delete(oldest);
  }
}

/**
 * Search the existing cache, or scan disk when the cache cannot be read. A
 * long-lived store passes its `cache`, which keeps candidate rows, filters
 * and recent scans between keystrokes.
 */
export async function searchSessions(
  driver: SqliteDriver | undefined,
  sessionsDir: string,
  scope: SessionSearchScope,
  requested: SessionSearchOptions,
  cache?: SessionSearchCache
): Promise<SessionSearchResult> {
  const started = Date.now();
  const signal = requested.signal;
  // The shared bounds, without the cloud's minimum query length: this index
  // matches a query of any length. A regex is the caller's own syntax, so
  // only a literal query is trimmed.
  const bounds = boundSessionSearchRequest(requested);
  const bounded: SessionSearchOptions =
    requested.contextChars === undefined
      ? requested
      : { ...requested, contextChars: bounds.contextChars };
  const options: SessionSearchOptions =
    requested.mode === 'regex' || requested.match === 'regex'
      ? bounded
      : { ...bounded, query: bounds.query };
  const limit =
    options.includeTotals || options.match === 'terms_any'
      ? Number.POSITIVE_INFINITY
      : bounds.limit;
  const hitsPerSession = bounds.limitHitsPerSession;
  const plan = planQuery(options);
  const empty = (exhausted = true) => emptySearchResult(started, exhausted);
  // A syntax error must not leak its diagnostic (which contains the
  // user-supplied expression) into telemetry.
  const invalid = (): SessionSearchResult => {
    logWarnOnce(
      'session-index-search-pattern-invalid',
      'Session search pattern is invalid',
      { source: 'session-index', state: 'invalid-pattern' }
    );
    return empty();
  };
  if (!plan) return empty();
  const { pattern } = plan;
  signal?.throwIfAborted();
  const rgPath = await hostRipgrepPath();
  // A missing executable must not initiate a transcript scan.
  if (
    rgPath === undefined ||
    (await ripgrepAvailability(rgPath)) === 'unavailable'
  ) {
    logWarnOnce(
      `session-index-search-${pattern.mode}-unavailable`,
      'Session search matcher is unavailable',
      {
        source: 'session-index',
        state: 'matcher-unavailable',
        type: pattern.mode,
      }
    );
    return empty(false);
  }
  // A regex the shared planner accepted may still use syntax the Rust engine
  // lacks, such as some Unicode properties: that rejects the query rather
  // than leaving every verification incomplete.
  if (
    pattern.decodedRegex !== undefined &&
    (await validateRegex(rgPath, decodedRegexSource(pattern.decodedRegex))) ===
      false
  ) {
    logWarn('Session search pattern rejected by ripgrep');
    throw new MetaError('Search query rejected', {
      source: 'session-search-query',
    });
  }
  // A regex is validated by the exit status of its first real batch.
  let regexValid = pattern.mode === 'regex' ? undefined : true;

  // Candidates: title matches, then indexed rows newest first a page at a
  // time, merged with the transcripts the index has not seen.
  let readable = driver;
  let known: ReadonlySet<string> = new Set();
  let titledRows: Candidate[] = [];
  let pages: IndexedPages | undefined;
  let candidatesComplete = true;
  let cacheGeneration: number | undefined;
  let treeComplete = true;
  const ancestry = new Map<string, SessionSearchTreeNode>();
  const excluded = new Set(options.excludeSessionIds ?? []);
  let rootPath: string | undefined;
  const dropIndex = () => {
    readable = undefined;
    cacheGeneration = undefined;
    pages = undefined;
    candidatesComplete = false;
  };
  if (driver) {
    try {
      const version = databaseVersion(driver);
      if (cache && cache.version !== version) {
        cache.generation += 1;
        cache.version = version;
        cache.rows = undefined;
        cache.known = undefined;
        cache.scans.clear();
      }
      // An indexed row excluded by a filter must not re-enter as "unindexed".
      if (options.rootSessionId) {
        const rows = driver.all(
          'SELECT session_id, org_id, calling_session_id, last_event_at, project_key FROM sessions'
        );
        known = new Set(rows.map((row) => readText(row, 'session_id')));
        for (const row of rows) {
          if (
            !isSessionVisibleForActiveOrg({
              sessionOrganizationId: readOptionalText(row, 'org_id'),
              ...scope,
            })
          )
            continue;
          const sessionId = readText(row, 'session_id');
          ancestry.set(sessionId, {
            sessionId,
            callingSessionId: readOptionalText(row, 'calling_session_id'),
            lastEventAtMs: readOptionalInt(row, 'last_event_at'),
          });
          if (sessionId.toLowerCase() === options.rootSessionId.toLowerCase())
            rootPath = sessionFilePathsForProjectKey({
              sessionsDir,
              projectKey: readText(row, 'project_key'),
              sessionId,
            })?.transcriptPath;
        }
      } else
        known =
          cache?.known ??
          new Set(
            driver
              .all('SELECT session_id FROM sessions')
              .map((row) => readText(row, 'session_id'))
          );
      if (cache && cache.known === undefined) {
        for (const id of cache.filters.keys()) {
          if (!known.has(id)) cache.filters.delete(id);
        }
        cache.known = known;
      }
      titledRows = titledCandidates(
        driver,
        sessionsDir,
        scope,
        options,
        pattern
      );
      pages = new IndexedPages(driver, sessionsDir, scope, options, cache);
      cacheGeneration = cache?.generation;
    } catch (error) {
      known = new Set();
      ancestry.clear();
      rootPath = undefined;
      titledRows = [];
      logWarnOnce(...INDEX_READ_FAILED, databaseFailureMetadata(error));
      dropIndex();
      candidatesComplete = true;
    }
  }
  // Only files the index has never seen are opened before ripgrep runs.
  const listing = await listTranscriptPaths(sessionsDir);
  const unlisted = listing.paths.filter(
    (transcriptPath) => !known.has(path.basename(transcriptPath, '.jsonl'))
  );
  if (
    options.rootSessionId &&
    unlisted.some((file) => excluded.has(path.basename(file, '.jsonl')))
  )
    candidatesComplete = false;
  const inspected = await promisePool(
    unlisted.map(
      (transcriptPath) => () =>
        unindexedCandidate(sessionsDir, transcriptPath, scope, options)
    ),
    UNINDEXED_CONCURRENCY
  );
  const unindexedById = new Map<
    string,
    Candidate & { readonly size: number }
  >();
  for (const candidate of inspected.results) {
    if (candidate === 'failed') candidatesComplete = false;
    if (typeof candidate !== 'object') continue;
    if (
      ((options.sessionType && options.sessionType !== SessionTypeFilter.All) ||
        (options.sessionTypes?.length ?? 0) > 0) &&
      candidate.tags === undefined
    )
      candidatesComplete = false;
    // One session in two layouts is searched once, in its larger copy.
    const prior = unindexedById.get(candidate.sessionId);
    if (!prior || candidate.size > prior.size)
      unindexedById.set(candidate.sessionId, candidate);
  }
  // The tree follows the copy that is searched.
  if (options.rootSessionId)
    for (const candidate of unindexedById.values()) {
      ancestry.set(candidate.sessionId, candidate);
      if (
        candidate.sessionId.toLowerCase() ===
        options.rootSessionId.toLowerCase()
      )
        rootPath = candidate.transcriptPath;
    }
  let treeIds: ReadonlySet<string> | undefined;
  if (options.rootSessionId) {
    const root = [...ancestry.values()].find(
      (node) =>
        node.sessionId.toLowerCase() === options.rootSessionId?.toLowerCase()
    );
    let live = root !== undefined;
    // Excluded paths are never touched; their cached ancestry remains usable.
    if (
      live &&
      root &&
      !excluded.has(root.sessionId) &&
      !unindexedById.has(root.sessionId)
    ) {
      try {
        live =
          rootPath !== undefined && (await fs.promises.stat(rootPath)).size > 0;
      } catch (error) {
        live = false;
        if (getErrorCode(error) !== 'ENOENT') candidatesComplete = false;
        logWarnOnce(
          'session-index-search-root-unavailable',
          'Could not inspect session search root',
          databaseFailureMetadata(error)
        );
      }
    }
    const tree = sessionSearchTree(
      options.rootSessionId,
      live ? ancestry.values() : []
    );
    treeIds = tree.ids;
    treeComplete = tree.complete;
  }
  const evaluationSessionsEnabled =
    (options.sessionType !== undefined ||
      (options.sessionTypes?.length ?? 0) > 0) &&
    getFlag(FactoryFeatureFlags.AutoEvalPipeline) === true;
  const eligible = (candidate: Candidate) =>
    (treeIds === undefined || treeIds.has(candidate.sessionId)) &&
    (options.projectKey === undefined ||
      options.projectKey === candidate.projectKey) &&
    (options.since === undefined ||
      (candidate.lastEventAtMs ?? -1) >= options.since) &&
    (options.until === undefined ||
      (candidate.lastEventAtMs ?? Infinity) <= options.until) &&
    (options.includeChildren !== false || !candidate.callingSessionId) &&
    (options.includeArchived === true || !candidate.archived) &&
    (((options.sessionType === undefined ||
      options.sessionType === SessionTypeFilter.All) &&
      !options.sessionTypes?.length) ||
      candidate.tags !== undefined) &&
    (!options.sessionTypes?.length ||
      getSessionsTableSessionTypes({
        session: candidate,
        isEvaluationFilterEnabled: evaluationSessionsEnabled,
      }).some((type) => options.sessionTypes?.includes(type))) &&
    matchesSessionManagementTypeFilter({
      callingSessionId: candidate.callingSessionId,
      tags: candidate.tags,
      evaluationSessionsEnabled,
      sessionType: options.sessionType,
    });
  const unindexed = [...unindexedById.values()]
    .filter(eligible)
    .sort(newerFirst);
  signal?.throwIfAborted();
  // Title tier: an exact title, then one that holds the query, then the rest.
  // A title `titleMatches` accepts holds the query by this search's options
  // (whole word, case), so it is at least the containing tier.
  const tiers = new Map<string, SessionSearchTitleTier>();
  const front = [
    ...titledRows.filter(eligible),
    ...unindexed.filter((candidate) => titleMatches(pattern, candidate.title)),
  ];
  for (const candidate of front) {
    const tier = sessionSearchTitleTier(candidate.title, options.query);
    tiers.set(candidate.sessionId, tier === 0 ? 1 : tier);
  }
  const rankOf = (candidate: Candidate) => ({
    sessionId: candidate.sessionId,
    titleTier: tiers.get(candidate.sessionId) ?? 0,
    userMatched: false,
    lastEventAtMs: candidate.lastEventAtMs,
  });
  front.sort((a, b) => compareSessionSearchRank(rankOf(a), rankOf(b)));
  const rest = unindexed.filter((candidate) => !tiers.has(candidate.sessionId));
  const pool = new Map<string, Candidate>();
  let frontAt = 0;
  let restAt = 0;
  let pageHead: Candidate | undefined;
  const nextPage = (): Candidate | undefined => {
    try {
      return pages?.next();
    } catch (error) {
      logWarnOnce(...INDEX_READ_FAILED, databaseFailureMetadata(error));
      dropIndex();
      return undefined;
    }
  };
  // Title matches by tier, then indexed and unindexed candidates merged
  // newest first.
  const pull = (): Candidate | undefined => {
    for (;;) {
      let candidate: Candidate | undefined;
      if (frontAt < front.length) {
        candidate = front[frontAt];
        frontAt += 1;
      } else {
        pageHead ??= nextPage();
        const other = rest[restAt];
        if (pageHead && (!other || newerFirst(pageHead, other) <= 0)) {
          candidate = pageHead;
          pageHead = undefined;
        } else if (other) {
          candidate = other;
          restAt += 1;
        } else {
          return undefined;
        }
      }
      if (candidate === undefined) continue;
      if (
        !eligible(candidate) ||
        excluded.has(candidate.sessionId) ||
        pool.has(candidate.sessionId)
      )
        continue;
      pool.set(candidate.sessionId, candidate);
      return candidate;
    }
  };
  const take = (count: number): Candidate[] => {
    const taken: Candidate[] = [];
    while (taken.length < count) {
      const candidate = pull();
      if (!candidate) break;
      taken.push(candidate);
    }
    return taken;
  };
  const drained = () =>
    frontAt >= front.length &&
    restAt >= rest.length &&
    pageHead === undefined &&
    (pages === undefined || pages.drained());

  // Term filter: read only when the plan can use it.
  const filters = new Map<string, Uint8Array>();
  const load = (candidates: readonly Candidate[]) => {
    try {
      loadFilters(readable, candidates, readable ? cache : undefined, filters);
    } catch (error) {
      logWarnOnce(...INDEX_READ_FAILED, databaseFailureMetadata(error));
      dropIndex();
    }
  };

  const timed = options.deadline !== false;
  const deadline = timed
    ? Date.now() + SEARCH_BUDGET_MS
    : Number.POSITIVE_INFINITY;
  const listed = listing.complete && listing.errorCount === 0;
  // A cached scan of this query, or of a shorter one it refines: a session
  // that scan found no match in is skipped, and an exact repeat reuses its
  // matches.
  // Exact for this process; at most 60s stale for writes held by other
  // processes. The hard cap keeps long typing bursts but reuse cannot renew it.
  const scanStartedAt = performance.now();
  if (cache) {
    for (const [entryKey, record] of cache.scans) {
      if (scanStartedAt - record.createdAt >= SCAN_CACHE_MAX_AGE_MS)
        cache.scans.delete(entryKey);
    }
  }
  const key = cache ? refinementKey(scope, options, pattern) : undefined;
  const exact =
    cache && cache.generation === cacheGeneration && key
      ? cache.scans.get(`${key}\0${options.query}`)
      : undefined;
  const prior =
    exact ??
    (cache && cache.generation === cacheGeneration && key
      ? refinable(cache, key, options.query, pattern.source)
      : undefined);
  const matches = new Map<string, FileMatches>();
  const scanned = new Map<string, string | undefined>();
  let reusedPrior = false;
  let scannedFiles = 0;
  let matchedSessions = 0;
  /** Set when the deadline left candidates unscanned. */
  let cut = false;
  /** Set when a matcher or a read failed for a candidate the scan reached. */
  let failed = false;
  /** Set when the page filled before every handed-out candidate was counted. */
  let uncounted = false;
  const stop = new AbortController();
  const scanDeadline = { spent: false };
  const timer = timed
    ? setTimeout(() => {
        scanDeadline.spent = true;
        stop.abort();
      }, SEARCH_BUDGET_MS)
    : undefined;
  timer?.unref?.();
  const scanSignal = signal
    ? AbortSignal.any([signal, stop.signal])
    : stop.signal;

  let units = 0;
  const nextUnit = (): ScanUnit | undefined => {
    const order: Candidate[] = [];
    const toScan: Candidate[] = [];
    const room = Math.min(
      SCAN_BATCH_FILES,
      SCAN_FIRST_BATCH_FILES * 2 ** units
    );
    while (toScan.length < room) {
      if (Date.now() >= deadline) {
        if (!drained()) cut = true;
        break;
      }
      const chunk = take(room - toScan.length);
      if (chunk.length === 0) break;
      if (plan.required.length > 0) load(chunk);
      for (const candidate of chunk) {
        const id = candidate.sessionId;
        const titled = tiers.has(id);
        const reused =
          cache &&
          cache.generation === cacheGeneration &&
          prior?.scanned.has(id) &&
          prior.scanned.get(id) === candidate.scanIdentity
            ? (prior.matches.get(id) ?? null)
            : undefined;
        if (reused === null || (reused && prior === exact)) {
          reusedPrior = true;
          scanned.set(id, candidate.scanIdentity);
          if (reused) matches.set(id, reused);
          if (reused || titled) order.push(candidate);
          continue;
        }
        const filter = plan.required.length > 0 ? filters.get(id) : undefined;
        if (filter && !bloomCouldContainAll(filter, plan.required)) {
          scanned.set(id, candidate.scanIdentity);
          if (titled) order.push(candidate);
          continue;
        }
        order.push(candidate);
        toScan.push(candidate);
      }
    }
    if (order.length === 0) return undefined;
    units += 1;
    scannedFiles += toScan.length;
    const batches = scanBatches(toScan, sessionsDir);
    return {
      order,
      batches,
      scanning: Promise.allSettled(
        batches.map((batch) =>
          scanBatch(rgPath, sessionsDir, pattern, batch, deadline, scanSignal)
        )
      ),
    };
  };

  const rescan = async (candidate: Candidate, using: Pattern) => {
    const scan = await scanBatch(
      rgPath,
      sessionsDir,
      using,
      [candidate],
      deadline,
      scanSignal,
      true
    );
    return {
      found: scan.matches.get(candidate.sessionId),
      complete: scan.complete,
    };
  };

  // Acceptance in the shared order. Candidates arrive by title tier, newest
  // first within a tier; a tier's sessions with a match a user wrote rank
  // before its others, so those are accepted as they come and the others are
  // held until the tier ends. A session counts once one of its matching lines
  // shows searchable content, or its title matched.
  const page: SessionSearchHit[] = [];
  let held: SessionSearchHit[] = [];
  let heldTier: number | undefined;
  const releaseHeld = () => {
    for (const hit of held) {
      if (page.length >= limit) {
        uncounted = true;
        break;
      }
      page.push(hit);
    }
    held = [];
  };
  const accept = async (order: readonly Candidate[]) => {
    const contenders = order.filter(
      (candidate) =>
        matches.has(candidate.sessionId) || tiers.has(candidate.sessionId)
    );
    matchedSessions += contenders.length;
    for (let next = 0; next < contenders.length && page.length < limit;) {
      const group = contenders.slice(next, next + limit - page.length);
      next += group.length;
      const { results } = await promisePool(
        group.map((candidate) => async (): Promise<MessageHits> => {
          const found = matches.get(candidate.sessionId);
          if (!found)
            return {
              hits: [],
              valid: false,
              userMatched: false,
              complete: true,
              ...(options.includeTotals
                ? {
                    matchCount: 0,
                    totals: { byKind: {}, toolUse: {}, toolResult: {} },
                  }
                : {}),
            };
          try {
            return await messageHits(
              pattern,
              candidate,
              found,
              hitsPerSession,
              (using) => rescan(candidate, using),
              { ...options, signal: scanSignal, rgPath, endsAt: deadline }
            );
          } catch (error) {
            signal?.throwIfAborted();
            if (scanDeadline.spent || Date.now() >= deadline) {
              scanDeadline.spent = true;
              return {
                hits: [],
                valid: false,
                userMatched: false,
                complete: false,
              };
            }
            logWarnOnce(
              'session-index-search-snippet-failed',
              'Could not read session search matches',
              databaseFailureMetadata(error)
            );
            return {
              hits: [],
              valid: false,
              userMatched: false,
              complete: false,
            };
          }
        }),
        PAGE_CONCURRENCY
      );
      signal?.throwIfAborted();
      for (const [index, candidate] of group.entries()) {
        const found = results[index];
        // Past the deadline the page ends before the first session it could
        // not check, so what it accepted is a prefix of the order; held
        // sessions are appended after it.
        if (!found?.complete && scanDeadline.spent) {
          cut = true;
          next = contenders.length;
          break;
        }
        if (!found?.complete) failed = true;
        const tier = tiers.get(candidate.sessionId) ?? 0;
        if (heldTier !== undefined && tier < heldTier) releaseHeld();
        heldTier = tier;
        if (page.length >= limit) {
          uncounted = true;
          break;
        }
        if (!found?.valid && tier === 0) continue;
        const result: SessionSearchHit = {
          sessionId: candidate.sessionId,
          projectKey: candidate.projectKey,
          title: candidate.title,
          lastEventAtMs: candidate.lastEventAtMs,
          matchedIn: tier > 0 ? 'title' : 'transcript',
          titleTier: tier,
          userMatched: found?.userMatched === true,
          hits: found?.hits ?? [],
          ...(found?.matchScore === undefined
            ? {}
            : { matchScore: found.matchScore }),
          ...(found?.matchCount === undefined
            ? {}
            : { matchCount: found.matchCount }),
          ...(found?.totals === undefined ? {} : { totals: found.totals }),
        };
        if (found?.userMatched) page.push(result);
        // Only the first `limit` held sessions of a tier can reach the page.
        else if (held.length < limit) held.push(result);
        else uncounted = true;
        if (page.length >= limit) {
          if (index < group.length - 1 || next < contenders.length)
            uncounted = true;
          break;
        }
      }
    }
  };

  const inflight: ScanUnit[] = [];
  try {
    while (page.length < limit) {
      while (inflight.length < SCAN_CONCURRENT_BATCHES) {
        signal?.throwIfAborted();
        const unit = nextUnit();
        if (!unit) break;
        inflight.push(unit);
      }
      const unit = inflight.shift();
      if (!unit) break;
      const settled = await unit.scanning;
      signal?.throwIfAborted();
      const results: BatchScan[] = [];
      for (const outcome of settled) {
        if (outcome.status === 'rejected' && !scanDeadline.spent)
          throw outcome.reason;
        if (outcome.status === 'fulfilled') results.push(outcome.value);
      }
      // A unit the deadline cut short is not accepted from: a session it
      // missed may come before ones it found.
      if (
        scanDeadline.spent &&
        (results.length < settled.length ||
          results.some((result) => !result.complete))
      ) {
        cut = true;
        break;
      }
      if (regexValid === undefined && results.length > 0) {
        if (results.some((result) => result.invalid)) return invalid();
        if (results.some((result) => result.complete)) regexValid = true;
      }
      for (const [index, result] of results.entries()) {
        if (!result.complete) failed = true;
        for (const [sessionId, found] of result.matches)
          matches.set(sessionId, found);
        // A batch that failed proves nothing about the sessions it missed.
        if (result.complete) {
          for (const candidate of unit.batches[index] ?? [])
            scanned.set(candidate.sessionId, candidate.scanIdentity);
        }
      }
      await accept(unit.order);
    }
  } finally {
    clearTimeout(timer);
    // Batches started past the page's last session are not needed.
    stop.abort();
  }
  if (inflight.length > 0) uncounted = true;
  // A cut scan may not have reached a later session with a match a user
  // wrote, which would rank before every held one: held sessions still fill
  // a cut page, but never make it complete.
  if (!cut) releaseHeld();
  const full = page.length >= limit;
  if (cut) releaseHeld();
  // A regex no batch ran still answers whether it is valid.
  if (regexValid === undefined && scannedFiles === 0) {
    const valid = await validateRegex(rgPath, pattern.source);
    if (valid === false) return invalid();
  }
  if (cache && cache.generation === cacheGeneration && key) {
    remember(cache, key, {
      createdAt: reusedPrior && prior ? prior.createdAt : scanStartedAt,
      query: options.query,
      source: pattern.source,
      scanned,
      matches,
    });
  }
  const exhausted =
    listed && candidatesComplete && treeComplete && !failed && (full || !cut);
  return {
    hits: (options.match === 'terms_any'
      ? page.sort(compareSessionSearchRank)
      : page
    ).slice(0, bounds.limit),
    stats: {
      sessionCount: {
        count: page.length,
        exact:
          !cut &&
          !failed &&
          listed &&
          candidatesComplete &&
          treeComplete &&
          drained() &&
          !uncounted,
      },
      ...(options.includeTotals
        ? { matchingSessionIds: page.map((hit) => hit.sessionId) }
        : {}),
      candidates: pool.size,
      prefiltered:
        plan.required.length > 0 &&
        [...pool.values()].some(
          (candidate) => candidate.filterIdentity !== undefined
        ),
      scannedFiles,
      matchesFound: matchedSessions,
      exhausted,
      ...(exhausted
        ? {}
        : {
            incompleteReason:
              cut || !treeComplete
                ? CloudSessionSearchCoverageReason.ScanBudget
                : CloudSessionSearchCoverageReason.SourceUnavailable,
          }),
      totalMs: Date.now() - started,
    },
  };
}
