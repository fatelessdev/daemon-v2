import { createHash } from 'node:crypto';

import { SESSION_INDEX_EMBEDDING_MODEL_ID } from '@factory/common/api/embedding-models';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { logWarnOnce } from '@factory/logging';

import { getFlag } from '../../feature-flags/src';

import type {
  SessionEmbedOptions,
  SessionIndexUploadScope,
  SqliteDriver,
} from './types';
import type { Int8Embedding } from '@factory/utils/session-search';

/** How `quantizeEmbedding` stores a vector; part of its embedding space. */
const VECTOR_CODEC = 'int8-absmax-unit-l2';
const EMBEDDING_SPACE_BYTES = 8;

/**
 * The `embedding_space` of a vector the session-index model makes at
 * `dimensions`: the first 8 bytes of the SHA-256 of model id, dimensions and
 * codec. Two vectors are comparable only when this is equal.
 */
export function embeddingSpaceOf(dimensions: number): Uint8Array {
  return new Uint8Array(
    createHash('sha256')
      .update(
        `${SESSION_INDEX_EMBEDDING_MODEL_ID}|${dimensions}|${VECTOR_CODEC}`
      )
      .digest()
      .subarray(0, EMBEDDING_SPACE_BYTES)
  );
}

/** Warns, once per process, that a stored vector is in another embedding space. */
export function warnForeignEmbeddingSpace(): void {
  logWarnOnce(
    'session-index-embedding-space-mismatch',
    'A stored session span vector was made in a different embedding space',
    { source: 'session-index' }
  );
}

/**
 * The caller owns the transaction, has checked consent, and has checked inside
 * that transaction that this process knows every applied cache migration: the
 * ledger, not the transport, fixes which model a stored vector came from.
 */
export function writeSpanEmbedding(
  driver: SqliteDriver,
  scope: SessionIndexUploadScope,
  span: {
    sessionId: string;
    spanIndex: number;
    title: string | undefined;
    text: string;
    textSha256: string;
  },
  encoded: Int8Embedding,
  embeddingSpace: Uint8Array
): void {
  // A refresh in another process may rewrite the span, or retitle its
  // session, during the network call. Comparing the text and the title, not
  // merely (session_id, span_index), keeps a late response from putting a
  // vector on an input it was not made from.
  driver.run(
    `UPDATE session_spans
        SET scale = ?, vector = ?, text_sha256 = ?, embedding_space = ?,
            synced_at = NULL
      WHERE session_id = ? AND span_index = ? AND text = ? AND vector IS NULL
        AND EXISTS (
          SELECT 1 FROM sessions ss
          WHERE ss.session_id = session_spans.session_id
            AND ss.org_id = ? AND ss.owner = ? AND ss.title IS ?
        )`,
    [
      encoded.scale,
      new Uint8Array(
        encoded.values.buffer,
        encoded.values.byteOffset,
        encoded.values.byteLength
      ),
      span.textSha256,
      embeddingSpace,
      span.sessionId,
      span.spanIndex,
      span.text,
      scope.orgId,
      scope.owner,
      span.title ?? null,
    ]
  );
}

/**
 * Whether span text or a query may go to an embedder now: the caller's
 * permissions, `searchGate` (the search gate as the caller reads it),
 * `session_index_vector`, and no abort. A gate that cannot be read denies.
 */
export function embeddingPermitted(
  options: Pick<SessionEmbedOptions, 'embeddingAllowed' | 'signal'>,
  searchGate: () => boolean
): boolean {
  try {
    return (
      options.embeddingAllowed() === true &&
      searchGate() === true &&
      getFlag(FactoryFeatureFlags.SessionIndexVector) === true &&
      options.signal?.aborted !== true
    );
  } catch (error) {
    logWarnOnce(
      'session-index-embedding-gate-unreadable',
      'Could not check session embedding gates',
      {
        source: 'session-index',
        errorName: error instanceof Error ? 'Error' : 'NonError',
      }
    );
    return false;
  }
}
