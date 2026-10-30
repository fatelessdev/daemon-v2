import fs from 'fs';

import { SESSION_INDEX_EMBEDDING_MODEL_ID } from '@factory/common/api/embedding-models';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getEmbeddingModel } from '@factory/utils/embedding-models';
import {
  quantizeEmbedding,
  semanticSpanSnippet,
} from '@factory/utils/session-search';

import {
  FOREIGN_SPACE_SQL,
  SCORABLE_VECTOR_SQL,
  VECTOR_EPOCH_KEY,
} from './constants';
import { readSessionScope, sessionSummaryFingerprint } from './discovery';
import { LATEST_BACKFILL_VERSION } from './ingest';
import { allocateInt8Rows } from './int8-dot';
import {
  readBlobView,
  readBool,
  readInt,
  readOptionalInt,
  readOptionalText,
  readText,
} from './row';
import {
  embeddingPermitted,
  embeddingSpaceOf,
  warnForeignEmbeddingSpace,
} from './vectors';
import { getFlag } from '../../feature-flags/src';
import { sessionFilePathsForProjectKey } from '../../session-paths/src';

import type {
  Int8Rows,
  SessionIndexUploadScope,
  SessionSemanticSearchHit,
  SessionSemanticSearchOptions,
  SessionSemanticSearchResult,
  SqlParam,
  SqliteDriver,
} from './types';
import type { Int8Embedding } from '@factory/utils/session-search';

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
/**
 * Rows per read while loading the matrix: a bound on what one read holds,
 * about 4 MiB of vectors at 1024 dimensions. Each page continues from the
 * last rowid, so the page count costs little. Fewer vectors than this are
 * read through the partial index over embedded rows instead of a table scan.
 */
const MATRIX_PAGE_SIZE = 4096;
/** Ranked sessions whose scope one metadata read checks. */
const SCOPE_CHUNK = 64;
/** A fork or caller chain is followed this far and no further. */
const LINEAGE_MAX_DEPTH = 32;
const embeddingModel = getEmbeddingModel(SESSION_INDEX_EMBEDDING_MODEL_ID);

function permitted(options: SessionSemanticSearchOptions): boolean {
  return embeddingPermitted(
    options,
    () => getFlag(FactoryFeatureFlags.SessionIndexSearch) === true
  );
}

/**
 * Every scorable stored vector in the file, int8 as stored with its scale,
 * in rowid order: the table's own order, so the load reads its pages in
 * sequence rather than one random page per vector. Kept as stored rather than
 * as floats: a span costs its `dimensions` bytes plus 24 (scale, span index,
 * first line, session ordinal, dot product), 1,048 bytes at 1024 dimensions.
 * Tenancy is not here; it is applied to the ranked sessions, from the rows as
 * they are when ranked.
 */
interface VectorMatrix {
  readonly count: number;
  readonly dimensions: number;
  readonly rows: Int8Rows;
  readonly scales: Float64Array;
  readonly spanIndexes: Int32Array;
  readonly lineStarts: Int32Array;
  /** Each row's index into `sessionIds`. */
  readonly sessionOf: Int32Array;
  /** Every session with a span, in SQLite's `session_id` order. */
  readonly sessionIds: readonly string[];
  /** Stored vectors left out for a wrong length or a scale that is not finite and positive. */
  readonly invalid: number;
}

interface LoadedMatrix {
  /** `meta.vector_epoch` in the snapshot the matrix was read from. */
  readonly epoch: string;
  readonly matrix: VectorMatrix;
}

/**
 * The matrix one store keeps between searches. Triggers move
 * `meta.vector_epoch` in the transaction of every write that changes a stored
 * vector or what the matrix keeps beside it (`0009_vector_bookkeeping.sql`),
 * so the matrix is read again only when the epoch moved, and a write that
 * touches no vector (an append, a listing, a span not yet embedded) keeps it.
 */
interface SemanticVectorCache {
  loaded?: LoadedMatrix;
}

export function createSemanticVectorCache(): SemanticVectorCache {
  return {};
}

/** Every migrated file has the row, so a missing one is a broken file. */
function vectorEpoch(driver: SqliteDriver): string {
  return readText(
    driver.get('SELECT value FROM meta WHERE key = ?', [VECTOR_EPOCH_KEY]) ??
      {},
    'value'
  );
}

/** One read transaction, so the epoch and every page share one snapshot. */
function loadMatrix(driver: SqliteDriver, dimensions: number): LoadedMatrix {
  return driver.transaction(() => {
    const epoch = vectorEpoch(driver);
    const capacity = readInt(
      driver.get(
        'SELECT count(*) AS vectors FROM session_spans WHERE vector IS NOT NULL'
      ) ?? {},
      'vectors'
    );
    // Read from the primary key's index in SQLite's own order, so ordinals
    // sort as the ids do and equal scores keep session-id order.
    const sessionIds = driver
      .all('SELECT DISTINCT session_id FROM session_spans ORDER BY session_id')
      .map((row) => readText(row, 'session_id'));
    const ordinals = new Map(sessionIds.map((id, ordinal) => [id, ordinal]));
    const rows = allocateInt8Rows(capacity, dimensions);
    // A byte view of the rows: copying a blob into a view of its own element
    // type is a memcpy, into an Int8Array a per-element conversion.
    const bytes = new Uint8Array(
      rows.values.buffer,
      rows.values.byteOffset,
      rows.values.byteLength
    );
    const scales = new Float64Array(capacity);
    const spanIndexes = new Int32Array(capacity);
    const lineStarts = new Int32Array(capacity);
    const sessionOf = new Int32Array(capacity);
    const space = embeddingSpaceOf(dimensions);
    let count = 0;
    let foreignSpace = false;
    // The partial index over embedded rows visits one random table page per
    // vector; a scan in rowid order reads the pages in sequence, which wins
    // once there are many vectors. The index holds rowids in order within
    // each hash, not across them, so its rows are sorted after the read.
    const source =
      capacity < MATRIX_PAGE_SIZE
        ? 'session_spans INDEXED BY session_spans_embedded_text_idx'
        : 'session_spans NOT INDEXED';
    let cursor = 0;
    for (;;) {
      const page = driver.all(
        `SELECT rowid, session_id, span_index, line_start, scale, vector,
                ${SCORABLE_VECTOR_SQL} AS scorable,
                ${FOREIGN_SPACE_SQL} AS foreign_space
           FROM ${source}
          WHERE vector IS NOT NULL AND rowid > ?
          ORDER BY rowid
          LIMIT ?`,
        [dimensions, space, cursor, MATRIX_PAGE_SIZE]
      );
      for (const row of page) {
        cursor = readInt(row, 'rowid');
        if (readBool(row, 'foreign_space')) foreignSpace = true;
        if (!readBool(row, 'scorable')) continue;
        const session = ordinals.get(readText(row, 'session_id'));
        if (session === undefined) {
          throw new MetaError('Semantic vector row names an unlisted session');
        }
        bytes.set(readBlobView(row, 'vector'), count * dimensions);
        scales[count] = readInt(row, 'scale');
        spanIndexes[count] = readInt(row, 'span_index');
        lineStarts[count] = readInt(row, 'line_start');
        sessionOf[count] = session;
        count += 1;
      }
      if (page.length < MATRIX_PAGE_SIZE) break;
    }
    if (foreignSpace) warnForeignEmbeddingSpace();
    return {
      epoch,
      matrix: {
        count,
        dimensions,
        rows,
        scales,
        spanIndexes,
        lineStarts,
        sessionOf,
        sessionIds,
        invalid: capacity - count,
      },
    };
  });
}

function currentMatrix(
  driver: SqliteDriver,
  cache: SemanticVectorCache
): VectorMatrix {
  const { dimensions } = embeddingModel;
  const cached = cache.loaded;
  if (
    cached?.matrix.dimensions === dimensions &&
    cached.epoch === vectorEpoch(driver)
  ) {
    return cached.matrix;
  }
  cache.loaded = loadMatrix(driver, dimensions);
  return cache.loaded.matrix;
}

interface RankedSessions {
  /** Session ordinals with a vector, best first. */
  readonly order: readonly number[];
  readonly best: Float64Array;
  readonly bestRow: Int32Array;
}

/**
 * Each session's best span, scored as stored: the int8 dot product with the
 * int8-quantized query, times both scales. Max rather than mean, because a
 * session is relevant when one moment in it is. Of equal scores in a session
 * the lowest span index wins, the earliest moment, whatever order its rows
 * were stored in.
 */
function rankSessions(
  matrix: VectorMatrix,
  query: Int8Embedding
): RankedSessions {
  const { count, rows, scales, sessionOf, spanIndexes } = matrix;
  const best = new Float64Array(matrix.sessionIds.length);
  const bestRow = new Int32Array(matrix.sessionIds.length).fill(-1);
  const dots = rows.dot(query.values, count);
  for (let row = 0; row < count; row += 1) {
    const dot = dots[row] ?? Number.NaN;
    const scale = scales[row] ?? Number.NaN;
    const score = Math.max(-1, Math.min(1, dot * query.scale * scale));
    const session = sessionOf[row];
    if (session === undefined) {
      throw new MetaError('Semantic vector row has no session ordinal');
    }
    const previousRow = bestRow[session];
    const previousBest = best[session];
    if (previousRow === undefined || previousBest === undefined) {
      throw new MetaError('Semantic vector session ordinal is out of range');
    }
    if (
      previousRow < 0 ||
      score > previousBest ||
      (score === previousBest &&
        (spanIndexes[row] ?? Number.NaN) <
          (spanIndexes[previousRow] ?? Number.NaN))
    ) {
      best[session] = score;
      bestRow[session] = row;
    }
  }
  const order: number[] = [];
  for (let session = 0; session < bestRow.length; session += 1) {
    const row = bestRow[session];
    if (row !== undefined && row >= 0) order.push(session);
  }
  // Ordinals follow session ids, so equal scores keep session-id order.
  order.sort(
    (a, b) => (best[b] ?? Number.NaN) - (best[a] ?? Number.NaN) || a - b
  );
  return { order, best, bestRow };
}

interface SessionScope {
  readonly predicate: string;
  readonly params: readonly SqlParam[];
}

/** `includeChildren` and `includeArchived` default as lexical search's do. */
function sessionScopeOf(
  scope: SessionIndexUploadScope,
  options: SessionSemanticSearchOptions,
  excluded: string
): SessionScope {
  const where = ['ss.org_id = ?', 'ss.owner = ?'];
  const params: SqlParam[] = [scope.orgId, scope.owner];
  if (options.projectKey !== undefined) {
    where.push('ss.project_key = ?');
    params.push(options.projectKey);
  }
  if (!options.includeHidden)
    where.push('ss.has_user_visible_messages IS NOT 0');
  if (options.includeChildren === false) {
    where.push("(ss.calling_session_id IS NULL OR ss.calling_session_id = '')");
  }
  if (!options.includeArchived) where.push('ss.archived_at IS NULL');
  if (options.since !== undefined) {
    where.push('ss.last_event_at >= ?');
    params.push(options.since);
  }
  if (options.until !== undefined) {
    where.push('ss.last_event_at <= ?');
    params.push(options.until);
  }
  where.push('ss.session_id NOT IN (SELECT value FROM json_each(?))');
  params.push(excluded);
  return { predicate: where.join(' AND '), params };
}

/**
 * What is not searchable by meaning yet: a session with no projection (the
 * listing path records a new session before refresh projects it, and a
 * migration can withdraw one; missing-vector checks alone cannot see that),
 * or a span with no vector yet. What is embedded is still ranked, and the
 * result says it is incomplete rather than hiding it. A row is projected once
 * it is stamped at the newest migration that backfills; one that backfills
 * nothing never re-stamps it. Spans arrived before it
 * (`0006_spans_and_search.sql`), so a row stamped there has its spans.
 */
export function coverageIncomplete(
  driver: SqliteDriver,
  { predicate, params }: SessionScope
): boolean {
  return (
    driver.get(
      `SELECT 1 AS missing FROM sessions ss
       LEFT JOIN session_ingest i ON i.session_id = ss.session_id
       LEFT JOIN session_term_filters f ON f.session_id = ss.session_id
       WHERE ${predicate}
         AND (i.session_id IS NULL OR f.session_id IS NULL
           OR length(f.filter) = 0
           OR COALESCE(i.schema_version, 0) < ?)
       LIMIT 1`,
      [...params, LATEST_BACKFILL_VERSION]
    ) !== undefined ||
    driver.get(
      `SELECT 1 AS missing FROM session_spans s
       JOIN session_ingest i ON i.session_id = s.session_id
       JOIN sessions ss ON ss.session_id = s.session_id
       WHERE ${predicate} AND s.vector IS NULL LIMIT 1`,
      params
    ) !== undefined
  );
}

interface ScopedSpan {
  readonly sessionId: string;
  readonly projectKey: string;
  readonly title?: string;
  readonly lastEventAtMs?: number;
  readonly lineage?: string;
  readonly spanIndex: number;
  readonly lineStart: number;
  readonly similarity: number;
  readonly transcriptSize: number;
  readonly transcriptMtimeMs: number;
  readonly transcriptOffset: number;
  readonly summaryFingerprint?: string;
}

/** The fork parent, or else the calling session; see {@link lineageRoot}. */
function lineageOf(row: Record<string, unknown>): string | undefined {
  for (const column of ['parent', 'calling_session_id']) {
    const value = row[column];
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

/** The ranked sessions in scope as their rows are now, best first. */
function* scopedSpans(
  driver: SqliteDriver,
  matrix: VectorMatrix,
  ranked: RankedSessions,
  scope: SessionScope
): Generator<ScopedSpan> {
  for (let start = 0; start < ranked.order.length; start += SCOPE_CHUNK) {
    const chunk = ranked.order.slice(start, start + SCOPE_CHUNK);
    const rows = new Map(
      driver
        .all(
          `SELECT ss.session_id, ss.project_key, ss.title, ss.last_event_at,
                  ss.parent, ss.calling_session_id,
                  i.transcript_size, i.transcript_mtime_ms,
                  i.transcript_offset, i.transcript_summary_fingerprint
             FROM sessions ss
             JOIN session_ingest i ON i.session_id = ss.session_id
            WHERE ss.session_id IN (SELECT value FROM json_each(?))
              AND ${scope.predicate}`,
          [
            JSON.stringify(chunk.map((session) => matrix.sessionIds[session])),
            ...scope.params,
          ]
        )
        .map((row) => [readText(row, 'session_id'), row] as const)
    );
    for (const session of chunk) {
      const sessionId = matrix.sessionIds[session];
      const row = sessionId === undefined ? undefined : rows.get(sessionId);
      if (sessionId === undefined || row === undefined) continue;
      const matrixRow = ranked.bestRow[session];
      if (matrixRow === undefined) {
        throw new MetaError('Ranked semantic session has no selected row');
      }
      const spanIndex = matrix.spanIndexes[matrixRow];
      const lineStart = matrix.lineStarts[matrixRow];
      const similarity = ranked.best[session];
      if (
        spanIndex === undefined ||
        lineStart === undefined ||
        similarity === undefined
      ) {
        throw new MetaError('Selected semantic row has no span metadata');
      }
      yield {
        sessionId,
        projectKey: readText(row, 'project_key'),
        title: readOptionalText(row, 'title'),
        lastEventAtMs: readOptionalInt(row, 'last_event_at'),
        lineage: lineageOf(row),
        spanIndex,
        lineStart,
        similarity,
        transcriptSize: readInt(row, 'transcript_size'),
        transcriptMtimeMs: readInt(row, 'transcript_mtime_ms'),
        transcriptOffset: readInt(row, 'transcript_offset'),
        summaryFingerprint: readOptionalText(
          row,
          'transcript_summary_fingerprint'
        ),
      };
    }
  }
}

/**
 * The session a fork or child descends from: the fork parent is followed, or
 * else the calling session, until a session names neither. Forks and
 * children carry much of their origin's text, so without this one family
 * fills the result with a single conversation. The links are what each
 * session recorded about itself rather than a guess from how alike two
 * transcripts look.
 */
function lineageRoot(
  driver: SqliteDriver,
  span: ScopedSpan,
  roots: Map<string, string>
): string {
  const known = roots.get(span.sessionId);
  if (known !== undefined) return known;
  const chain = [span.sessionId];
  let root = span.sessionId;
  let next = span.lineage;
  while (
    next !== undefined &&
    !chain.includes(next) &&
    chain.length < LINEAGE_MAX_DEPTH
  ) {
    const resolved = roots.get(next);
    if (resolved !== undefined) {
      root = resolved;
      break;
    }
    chain.push(next);
    root = next;
    const row = driver.get(
      'SELECT parent, calling_session_id FROM sessions WHERE session_id = ?',
      [next]
    );
    next = row === undefined ? undefined : lineageOf(row);
  }
  for (const member of chain) roots.set(member, root);
  return root;
}

type Admission = 'shown' | 'out-of-scope' | 'rewritten';

/**
 * Whether a ranked span may be shown, judged from the files as they are now.
 * Messages are only ever appended and the summary line is the one line
 * rewritten in place, so a transcript that grew, or whose summary changed,
 * still holds the indexed span, and is shown when its current summary and
 * settings keep it in scope. It was rewritten, and is not shown, only when
 * its summary is unchanged and the file is now shorter than what was read,
 * or the same size with another mtime.
 */
async function admission(
  sessionsDir: string,
  scope: SessionIndexUploadScope,
  span: ScopedSpan,
  options: SessionSemanticSearchOptions
): Promise<Admission> {
  const paths = sessionFilePathsForProjectKey({
    sessionsDir,
    projectKey: span.projectKey,
    sessionId: span.sessionId,
  });
  if (!paths) return 'out-of-scope';
  try {
    const stat = await fs.promises.stat(paths.transcriptPath);
    const { line, summary, archived } = await readSessionScope(
      paths,
      !options.includeArchived
    );
    if (line === undefined) return 'rewritten';
    if (
      sessionSummaryFingerprint(line) === span.summaryFingerprint &&
      (stat.size < span.transcriptOffset ||
        (stat.size === span.transcriptSize &&
          stat.mtimeMs !== span.transcriptMtimeMs))
    ) {
      return 'rewritten';
    }
    if (
      !summary ||
      summary.owner !== scope.owner ||
      summary.organizationId !== scope.orgId ||
      (options.includeChildren === false && !!summary.callingSessionId) ||
      archived
    ) {
      return 'out-of-scope';
    }
    return 'shown';
  } catch (error) {
    // No transcript or an unreadable summary: never trust the cached tenant.
    logWarnOnce(
      'session-index-semantic-summary-unreadable',
      'Could not verify semantic search transcript summary',
      {
        source: 'session-index',
        errorName: error instanceof Error ? 'Error' : 'NonError',
      }
    );
    return 'rewritten';
  }
}

/** The query as a unit int8 vector, or undefined when it is not one. */
function quantizedQuery(
  vectors: readonly Float32Array[]
): Int8Embedding | undefined {
  const [vector] = vectors;
  if (
    vectors.length !== 1 ||
    !(vector instanceof Float32Array) ||
    vector.length !== embeddingModel.dimensions
  )
    return undefined;
  try {
    return quantizeEmbedding(vector, embeddingModel.dimensions);
  } catch (error) {
    if (error instanceof MetaError) return undefined;
    throw error;
  }
}

/** A semantic search's result, timed from `started`; `denied` names none. */
export function semanticSearchResult(
  started: number,
  status: SessionSemanticSearchResult['stats']['status'] = 'denied',
  hits: readonly SessionSemanticSearchHit[] = [],
  scannedVectors = 0
): SessionSemanticSearchResult {
  return {
    hits,
    stats: { status, scannedVectors, totalMs: Date.now() - started },
  };
}

/**
 * A separate semantic arm, not a blended lexical score: the two fail on
 * different queries, and fusing their rankings lets one arm's noise push out
 * the other's answers. Every stored vector is scored, from the matrix the
 * store keeps (see {@link SemanticVectorCache}); scope, always org+owner, is
 * applied to the ranked sessions, and the files are read again before any
 * span text is returned.
 */
export async function searchSessionsSemantic(
  driver: SqliteDriver,
  sessionsDir: string,
  scope: SessionIndexUploadScope,
  options: SessionSemanticSearchOptions,
  cache: SemanticVectorCache = createSemanticVectorCache()
): Promise<SessionSemanticSearchResult> {
  const started = Date.now();
  let scannedVectors = 0;
  const result = (
    status: SessionSemanticSearchResult['stats']['status'],
    hits: readonly SessionSemanticSearchHit[] = []
  ) => semanticSearchResult(started, status, hits, scannedVectors);
  if (!scope.orgId || !scope.owner || !permitted(options))
    return result('denied');
  const { query, embedder } = options;
  const requestedLimit = options.limit ?? DEFAULT_LIMIT;
  const limit = Math.max(0, Math.min(MAX_LIMIT, Math.floor(requestedLimit)));
  const excluded = JSON.stringify(options.excludeSessionIds ?? []);
  if (
    !Number.isFinite(requestedLimit) ||
    (options.since !== undefined && !Number.isFinite(options.since)) ||
    (options.until !== undefined && !Number.isFinite(options.until)) ||
    (options.excludeSessionIds?.length ?? 0) > 1000 ||
    excluded.length > 128_000 ||
    limit === 0 ||
    !query.trim() ||
    query.length > embeddingModel.maxInputCharacters ||
    embedder.dimensions !== embeddingModel.dimensions
  )
    return result('denied');
  const sessionScope = sessionScopeOf(scope, options, excluded);
  const anyEmbedded = driver.get(
    `SELECT 1 AS present FROM session_spans s
       JOIN session_ingest i ON i.session_id = s.session_id
       JOIN sessions ss ON ss.session_id = s.session_id
      WHERE s.vector IS NOT NULL AND ${sessionScope.predicate}
      LIMIT 1`,
    sessionScope.params
  );
  if (!anyEmbedded) {
    return result(
      coverageIncomplete(driver, sessionScope) ? 'incomplete' : 'empty'
    );
  }
  if (!permitted(options)) return result('denied');
  const answer = embedder.embedPassages([query], options.signal).then(
    (vectors) => ({ vectors }),
    (error: unknown) => ({ error })
  );
  // Let the request leave before the matrix load holds the thread, so a
  // process with no matrix yet reads it while the provider answers.
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  currentMatrix(driver, cache);
  const answered = await answer;
  if ('error' in answered) {
    // Provider errors can echo transcript content, bodies or credentials.
    logWarnOnce(
      'session-index-semantic-query-failed',
      'Could not embed session search query',
      {
        source: 'session-index',
        errorName: answered.error instanceof Error ? 'Error' : 'NonError',
      }
    );
    return result('denied');
  }
  if (!permitted(options)) return result('denied');
  const queryVector = quantizedQuery(answered.vectors);
  if (!queryVector) return result('denied');
  // Read again after the wait, which picks up vectors written during it.
  const matrix = currentMatrix(driver, cache);
  scannedVectors = matrix.count;
  let incomplete =
    matrix.invalid > 0 || coverageIncomplete(driver, sessionScope);
  const ranked = rankSessions(matrix, queryVector);
  const candidates = scopedSpans(driver, matrix, ranked, sessionScope);
  const roots = new Map<string, string>();
  const shownRoots = new Set<string>();
  const hits: SessionSemanticSearchHit[] = [];
  // Ranked past the limit, so spans dropped below still leave a full page.
  const batchSize = limit + Math.max(8, limit);
  let rewritten = 0;
  while (hits.length < limit) {
    if (!permitted(options)) return result('denied');
    const batch: ScopedSpan[] = [];
    // `next()` rather than `for...of`, whose `break` would close the stream
    // before the next batch.
    for (
      let next = candidates.next();
      !next.done;
      next =
        batch.length < batchSize
          ? candidates.next()
          : { done: true, value: undefined }
    ) {
      if (!shownRoots.has(lineageRoot(driver, next.value, roots))) {
        batch.push(next.value);
      }
    }
    if (batch.length === 0) break;
    const admissions = await Promise.all(
      batch.map((span) => admission(sessionsDir, scope, span, options))
    );
    if (!permitted(options)) return result('denied');
    for (const [index, span] of batch.entries()) {
      if (hits.length === limit) break;
      const root = lineageRoot(driver, span, roots);
      if (shownRoots.has(root) || admissions[index] === 'out-of-scope') {
        continue;
      }
      // The span as it is stored now, found by its place in the transcript
      // rather than its text: a refresh may have recomposed the tail span
      // since the matrix was read, and that span is still this one.
      const live =
        admissions[index] === 'shown'
          ? driver.get(
              `SELECT s.line_start, s.line_end, s.text FROM session_spans s
                 JOIN sessions ss ON ss.session_id = s.session_id
                WHERE ss.org_id = ? AND ss.owner = ? AND s.session_id = ?
                  AND s.span_index = ? AND s.line_start = ?`,
              [
                scope.orgId,
                scope.owner,
                span.sessionId,
                span.spanIndex,
                span.lineStart,
              ]
            )
          : undefined;
      if (live === undefined) {
        rewritten += 1;
        continue;
      }
      shownRoots.add(root);
      hits.push({
        sessionId: span.sessionId,
        projectKey: span.projectKey,
        title: span.title,
        lastEventAtMs: span.lastEventAtMs,
        similarity: span.similarity,
        spanIndex: span.spanIndex,
        snippet: {
          line: readInt(live, 'line_start'),
          lineEnd: readInt(live, 'line_end'),
          text: semanticSpanSnippet(readText(live, 'text')),
        },
      });
    }
  }
  if (!permitted(options)) return result('denied');
  if (rewritten > 0 && hits.length < limit) incomplete = true;
  return result(incomplete ? 'incomplete' : 'ready', hits);
}
