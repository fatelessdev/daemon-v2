import type { SqliteDriver } from './types';
import type { SessionSpanRow } from '@factory/utils/session-search';

/**
 * Upserted by `(session_id, span_index)`. In SQLite every column named on the
 * right of `SET` is the row's value before the update, so the `CASE`s compare
 * the stored text with the new one. A span whose text is unchanged keeps its
 * embedding, so a rebuild never embeds the same text again; one whose text
 * changed clears all the embedding columns together, as the table's `CHECK`s
 * require.
 */
const SPAN_UPSERT_SQL = `
INSERT INTO session_spans
  (session_id, span_index, line_start, line_end, text, first_event_id, last_event_id)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(session_id, span_index) DO UPDATE SET
  line_start = excluded.line_start,
  line_end = excluded.line_end,
  first_event_id = excluded.first_event_id,
  last_event_id = excluded.last_event_id,
  scale = CASE WHEN text = excluded.text THEN scale END,
  vector = CASE WHEN text = excluded.text THEN vector END,
  text_sha256 = CASE WHEN text = excluded.text THEN text_sha256 END,
  embedding_space = CASE WHEN text = excluded.text THEN embedding_space END,
  synced_at = CASE WHEN text = excluded.text THEN synced_at END,
  text = excluded.text
`;

/**
 * Write a session's spans from `fromIndex` on, and remove any stored past the
 * last one written. The caller owns the transaction. Spans are composed by the
 * shared builder in `@factory/utils/session-search`, which numbers them
 * consecutively from `fromIndex` and never exceeds the span cap.
 */
export function writeSessionSpans(
  driver: SqliteDriver,
  sessionId: string,
  composed: { fromIndex: number; spans: readonly SessionSpanRow[] }
): void {
  let next = composed.fromIndex;
  for (const span of composed.spans) {
    driver.run(SPAN_UPSERT_SQL, [
      sessionId,
      span.spanIndex,
      span.lineStart,
      span.lineEnd,
      span.text,
      span.firstEventId ?? null,
      span.lastEventId ?? null,
    ]);
    next = Math.max(next, span.spanIndex + 1);
  }
  driver.run(
    'DELETE FROM session_spans WHERE session_id = ? AND span_index >= ?',
    [sessionId, next]
  );
}

/**
 * A session's span vectors embed its title (`spanEmbeddingInput`), so a write
 * that changes the stored title clears them, in the writer's transaction and
 * before its write: the comparison is with the title still stored. Writing
 * the same title keeps them.
 */
export function clearSpanVectorsOnRetitle(
  driver: SqliteDriver,
  sessionId: string,
  title: string | null
): void {
  driver.run(
    `UPDATE session_spans
        SET scale = NULL, vector = NULL, text_sha256 = NULL,
            embedding_space = NULL, synced_at = NULL
      WHERE session_id = ? AND vector IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM sessions
           WHERE session_id = ? AND title IS NOT ?
        )`,
    [sessionId, sessionId, title]
  );
}
