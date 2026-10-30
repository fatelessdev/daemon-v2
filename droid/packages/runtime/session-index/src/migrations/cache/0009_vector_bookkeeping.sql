-- Bookkeeping that lets semantic search keep its matrix between searches and
-- check its coverage without visiting every span.
--
-- `meta.vector_epoch` moves whenever a stored vector, or what the matrix keeps
-- beside it, may have changed: a span row with a vector inserted or deleted,
-- or its vector, scale, session, index or first line rewritten. The first line
-- counts because a hit is read back by it. A search reuses its matrix while
-- the epoch is the one it was loaded at, so a write that touches no vector (an
-- append, a listing, a span not yet embedded, the cloud sync mark) keeps the
-- matrix, and the check is one read of a `meta` row.
--
-- The triggers live in the file rather than in this build's writers so that
-- every writer moves the epoch in its own transaction: older builds that know
-- nothing of it, and the `ON DELETE CASCADE` a restart or prune of `sessions`
-- issues. `INSERT OR REPLACE` into `session_spans` would remove the old row
-- without firing the delete trigger (`recursive_triggers` is off); nothing
-- writes the table that way. A future migration that rebuilds `session_spans`
-- drops these triggers with it and must create them again.
--
-- Declares no backfill: no row is computed differently.

INSERT INTO meta (key, value) VALUES ('vector_epoch', '0');

CREATE TRIGGER session_spans_vector_inserted
AFTER INSERT ON session_spans
WHEN NEW.vector IS NOT NULL
BEGIN
  UPDATE meta SET value = value + 1 WHERE key = 'vector_epoch';
END;

CREATE TRIGGER session_spans_vector_deleted
AFTER DELETE ON session_spans
WHEN OLD.vector IS NOT NULL
BEGIN
  UPDATE meta SET value = value + 1 WHERE key = 'vector_epoch';
END;

CREATE TRIGGER session_spans_vector_updated
AFTER UPDATE OF session_id, span_index, line_start, scale, vector ON session_spans
WHEN (OLD.vector IS NOT NULL OR NEW.vector IS NOT NULL)
  AND (OLD.vector IS NOT NEW.vector
    OR OLD.scale IS NOT NEW.scale
    OR OLD.session_id IS NOT NEW.session_id
    OR OLD.span_index IS NOT NEW.span_index
    OR OLD.line_start IS NOT NEW.line_start)
BEGIN
  UPDATE meta SET value = value + 1 WHERE key = 'vector_epoch';
END;

-- Coverage asks whether any span in scope has no vector yet. When every span
-- is embedded, proving that absence visits every span; over this index it is
-- one probe per session in scope.
CREATE INDEX session_spans_unembedded_idx ON session_spans (session_id)
  WHERE vector IS NULL;
