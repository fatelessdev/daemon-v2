import { createHash } from 'node:crypto';

import { logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  quantizeEmbedding,
  spanEmbeddingInput,
} from '@factory/utils/session-search';

import {
  DELIBERATE_BUSY_TIMEOUT_MS,
  FOREIGN_SPACE_SQL,
  SCORABLE_VECTOR_SQL,
} from './constants';
import { knowsEveryAppliedMigration } from './migrate';
import { CACHE_MIGRATIONS } from './migrations';
import {
  readBlobView,
  readBool,
  readInt,
  readOptionalText,
  readText,
} from './row';
import { coverageIncomplete } from './semantic';
import {
  embeddingPermitted,
  embeddingSpaceOf,
  warnForeignEmbeddingSpace,
  writeSpanEmbedding,
} from './vectors';

import type {
  SessionEmbedOptions,
  SessionEmbedResult,
  SessionIndexUploadScope,
  SessionSpanEmbedder,
  SqliteDriver,
} from './types';
import type { Int8Embedding } from '@factory/utils/session-search';

/** Most spans one pass reads, however large its requests. */
const MAX_CANDIDATES_PER_PASS = 16_384;
/** Requests one pass sends per slot of concurrency, so gates come round often. */
const REQUESTS_PER_SLOT_PER_PASS = 4;
/** A pass starts no request after this long, whatever is left. */
const MAX_PASS_MS = 60_000;
/** Small requests one at a time, for an embedder that states no limits. */
const DEFAULT_LIMITS: NonNullable<SessionSpanEmbedder['limits']> = {
  maxInputs: 8,
  maxTokens: 4_000,
  concurrency: 1,
};
const HASH_LOOKUP_CHUNK = 500;

/**
 * A bound on the token count: every token is at least one UTF-8 byte, so a
 * request filled to it stays under the provider's real limit however dense
 * the text (single letters between spaces are a token each). Spans are capped
 * far below the provider's per-input limit.
 */
function estimatedTokens(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function textSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

type Candidate = {
  sessionId: string;
  spanIndex: number;
  title: string | undefined;
  text: string;
  /** What is embedded: the title and the text; see `spanEmbeddingInput`. */
  input: string;
  /** Of `input`, so a vector is reused only for the same title and text. */
  textSha256: string;
};

/**
 * Scorable stored vectors for the given embedding inputs, one per input, by
 * hash. `vector IS NOT NULL` is implied by the scorable predicate but stays
 * in the WHERE clause: it is what admits the partial index over embedded rows.
 */
function storedVectorsByHash(
  driver: SqliteDriver,
  hashes: readonly string[],
  dimensions: number,
  embeddingSpace: Uint8Array
): Map<string, Int8Embedding> {
  const found = new Map<string, Int8Embedding>();
  for (let start = 0; start < hashes.length; start += HASH_LOOKUP_CHUNK) {
    const chunk = hashes.slice(start, start + HASH_LOOKUP_CHUNK);
    for (const row of driver.all(
      `SELECT text_sha256, scale, vector, ${FOREIGN_SPACE_SQL} AS foreign_space
         FROM session_spans
        WHERE vector IS NOT NULL AND ${SCORABLE_VECTOR_SQL}
          AND text_sha256 IN (${chunk.map(() => '?').join(', ')})`,
      [embeddingSpace, dimensions, ...chunk]
    )) {
      const hash = readText(row, 'text_sha256');
      if (readBool(row, 'foreign_space')) warnForeignEmbeddingSpace();
      if (found.has(hash)) continue;
      const vector = readBlobView(row, 'vector');
      found.set(hash, {
        values: new Int8Array(
          vector.buffer.slice(
            vector.byteOffset,
            vector.byteOffset + vector.byteLength
          )
        ),
        scale: readInt(row, 'scale'),
      });
    }
  }
  return found;
}

/**
 * Spans without a vector: root sessions that are not archived first, as the
 * ones a search shows by default, then archived and child sessions; recently
 * active sessions first within each.
 */
function staleSpans(
  driver: SqliteDriver,
  scope: SessionIndexUploadScope,
  limit: number
): Candidate[] {
  return driver
    .all(
      `SELECT s.session_id, s.span_index, s.text, ss.title
       FROM session_spans s
       JOIN session_ingest i ON i.session_id = s.session_id
       JOIN sessions ss ON ss.session_id = s.session_id
       WHERE s.vector IS NULL AND ss.org_id = ? AND ss.owner = ?
       ORDER BY (ss.archived_at IS NOT NULL
                 OR COALESCE(ss.calling_session_id, '') <> ''),
                ss.last_event_at DESC, s.session_id, s.span_index
       LIMIT ?`,
      [scope.orgId, scope.owner, limit]
    )
    .map((row) => {
      const text = readText(row, 'text');
      const title = readOptionalText(row, 'title');
      const input = spanEmbeddingInput(title, text);
      return {
        sessionId: readText(row, 'session_id'),
        spanIndex: readInt(row, 'span_index'),
        title,
        text,
        input,
        textSha256: textSha256(input),
      };
    });
}

/**
 * Deliberate, bounded backfill over already-ingested spans. The caller supplies
 * the approved transport, persisted user opt-in and organization upload policy.
 * No automatic caller exists; every feature gate independently defaults off.
 *
 * It fills only spans with no vector. A model change is a cache migration that
 * clears the vectors, so a process that does not know every applied migration
 * writes none: its model may not be the one the file's vectors came from.
 */
export async function embedSessionSpans(
  driver: SqliteDriver,
  scope: SessionIndexUploadScope,
  options: SessionEmbedOptions,
  searchProjection: () => boolean
): Promise<SessionEmbedResult> {
  const denied: SessionEmbedResult = {
    attempted: 0,
    written: 0,
    complete: false,
    errorCount: 0,
  };
  // `searchProjection` is the host's `session_index_search` gate, which
  // builds the projection the pass reads.
  const allowed = (): boolean => embeddingPermitted(options, searchProjection);
  const knowsMigrations = (): boolean =>
    knowsEveryAppliedMigration(driver, CACHE_MIGRATIONS);
  if (!scope.orgId || !scope.owner || !allowed()) return denied;
  const { embedder } = options;
  const { dimensions } = embedder;
  if (
    !Number.isSafeInteger(dimensions) ||
    dimensions < 1 ||
    dimensions > 4096
  ) {
    return { ...denied, errorCount: 1 };
  }
  let attempted = 0;
  let written = 0;
  const incomplete = (errorCount = 0): SessionEmbedResult => ({
    attempted,
    written,
    complete: false,
    errorCount,
  });
  try {
    if (!knowsMigrations()) return incomplete();
    // A session whose projection a refresh has not built yet (one recorded
    // only through the mutation path, or withdrawn by a migration) has no spans
    // to embed here. The others are embedded now; the result stays incomplete
    // until every projection exists, so counting only missing vectors never
    // marks this tenant complete early.
    const embeddingSpace = embeddingSpaceOf(dimensions);
    const limits = embedder.limits ?? DEFAULT_LIMITS;
    const concurrency = Math.max(1, Math.floor(limits.concurrency));
    const passRequests = concurrency * REQUESTS_PER_SLOT_PER_PASS;
    // Twice what the pass can send, so reuse and dedupe still leave it full;
    // reading and hashing more each pass would only be read again next pass.
    const candidateLimit = Math.min(
      MAX_CANDIDATES_PER_PASS,
      passRequests * Math.max(1, Math.floor(limits.maxInputs)) * 2
    );
    const candidates = staleSpans(driver, scope, candidateLimit + 1);
    let exhausted = candidates.length > candidateLimit;
    const spansByHash = new Map<string, Candidate[]>();
    for (const span of candidates.slice(0, candidateLimit)) {
      const same = spansByHash.get(span.textSha256);
      if (same) same.push(span);
      else spansByHash.set(span.textSha256, [span]);
    }

    const write = (
      spans: readonly Candidate[],
      encoded: Int8Embedding
    ): void => {
      for (const span of spans) {
        writeSpanEmbedding(driver, scope, span, encoded, embeddingSpace);
        written += readInt(
          driver.get('SELECT changes() AS count') ?? {},
          'count'
        );
      }
    };

    // An input this file has embedded before, such as a fork's copy of its
    // parent's history under the same title, reuses the stored vector
    // without a provider call.
    const reusable = storedVectorsByHash(
      driver,
      [...spansByHash.keys()],
      dimensions,
      embeddingSpace
    );
    if (reusable.size > 0) {
      if (!allowed()) return incomplete();
      driver.withBusyTimeout(DELIBERATE_BUSY_TIMEOUT_MS, () =>
        driver.transaction(() => {
          if (!knowsMigrations()) return;
          for (const [hash, encoded] of reusable) {
            write(spansByHash.get(hash) ?? [], encoded);
            spansByHash.delete(hash);
          }
        })
      );
    }

    // Each request filled up to the embedder's limits, one input per hash.
    const requests: Candidate[][][] = [];
    let current: Candidate[][] = [];
    let currentTokens = 0;
    let currentBytes = 0;
    for (const spans of spansByHash.values()) {
      const { input } = spans[0]!;
      const tokens = estimatedTokens(input);
      const bytes = Buffer.byteLength(input, 'utf8');
      if (
        current.length > 0 &&
        (current.length >= limits.maxInputs ||
          currentTokens + tokens > limits.maxTokens ||
          (limits.maxTextBytes !== undefined &&
            currentBytes + bytes > limits.maxTextBytes))
      ) {
        requests.push(current);
        current = [];
        currentTokens = 0;
        currentBytes = 0;
      }
      current.push(spans);
      currentTokens += tokens;
      currentBytes += bytes;
    }
    if (current.length > 0) requests.push(current);
    if (requests.length > passRequests) exhausted = true;
    const queue = requests.slice(0, passRequests);

    const send = async (
      request: readonly Candidate[][]
    ): Promise<'ok' | 'denied' | 'error'> => {
      const inputs = request.map((spans) => spans[0]!.input);
      attempted += request.reduce((count, spans) => count + spans.length, 0);
      try {
        const vectors = await embedder.embedPassages(inputs, options.signal);
        if (vectors.length !== request.length) {
          throw new MetaError('Embedding response count mismatch', {
            source: 'session-index',
          });
        }
        // Validate the *whole* response before any write, so a malformed tail
        // cannot leave half a request accidentally marked as embedded.
        const encoded = vectors.map((v) => quantizeEmbedding(v, dimensions));
        if (!allowed()) return 'denied';
        driver.withBusyTimeout(DELIBERATE_BUSY_TIMEOUT_MS, () =>
          driver.transaction(() => {
            // A newer peer may migrate the file during the provider call.
            if (!knowsMigrations()) return;
            for (const [index, spans] of request.entries()) {
              write(spans, encoded[index]!);
            }
          })
        );
        return 'ok';
      } catch (error) {
        // Provider errors can echo transcript text, paths, bodies and auth.
        // Only log the built-in error *category*, never name or message.
        logWarnOnce(
          'session-index-embedding-batch-failed',
          'Could not embed a bounded batch of session spans',
          {
            source: 'session-index',
            count: request.length,
            errorName: error instanceof Error ? 'Error' : 'NonError',
          }
        );
        return 'error';
      }
    };

    // A few requests in flight at once; the first failure stops new ones.
    const startedAt = Date.now();
    let next = 0;
    let failure: 'denied' | 'error' | undefined;
    const slot = async (): Promise<void> => {
      while (failure === undefined && next < queue.length) {
        if (!allowed()) {
          failure = 'denied';
          return;
        }
        if (Date.now() - startedAt > MAX_PASS_MS) {
          exhausted = true;
          return;
        }
        const request = queue[next]!;
        next += 1;
        const outcome = await send(request);
        if (outcome !== 'ok') failure ??= outcome;
      }
    };
    await Promise.all(Array.from({ length: concurrency }, slot));
    if (failure !== undefined) {
      return incomplete(failure === 'error' ? 1 : 0);
    }
    if (next < queue.length) exhausted = true;
    if (!allowed()) return incomplete();
    // Re-query even on a capped pass: a concurrent rewrite, or a deleted span
    // during the network wait, can invalidate the initial candidate snapshot.
    if (exhausted) return incomplete();
    const complete = driver.withBusyTimeout(DELIBERATE_BUSY_TIMEOUT_MS, () =>
      driver.transaction(
        () =>
          // One snapshot for both checks, not either side of a peer's write.
          knowsMigrations() &&
          !coverageIncomplete(driver, {
            predicate: 'ss.org_id = ? AND ss.owner = ?',
            params: [scope.orgId, scope.owner],
          })
      )
    );
    return { attempted, written, complete, errorCount: 0 };
  } catch (error) {
    logWarnOnce(
      'session-index-embedding-store-failed',
      'Could not update session embedding cache',
      {
        source: 'session-index',
        errorName: error instanceof Error ? 'Error' : 'NonError',
      }
    );
    return incomplete(1);
  }
}
