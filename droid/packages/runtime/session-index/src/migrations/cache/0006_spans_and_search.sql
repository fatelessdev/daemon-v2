-- Everything retrieval stores, in one migration after dev's schema version.
--
-- One migration rather than one per slice because each migration after the gate
-- opens is paid by everyone holding a file, and the lexical and semantic readers
-- both follow this writer closely. Every table and column here that lands before
-- its reader says so and names it, as SI-001 requires.
--
-- Every table hangs off `sessions` through `ON DELETE CASCADE`, so the one
-- `DELETE FROM sessions` a restart or a prune already issues removes a session's
-- spans, filter and embeddings with it.
--
-- Applied by everyone and cheap: it only adds tables and columns, declares no
-- backfill, and rewrites no row or coverage marker. Building the projection is
-- gated by `session_index_search`, and only a binary that knows every applied
-- cache migration builds. "Not built" is a missing term filter: a refresh that
-- builds reads such a session from its start, newest sessions first, and one
-- that does not build leaves it alone.
--
-- A writer that advances a transcript without extending its filter deletes the
-- filter, and its spans stay. A reader trusts a filter only on a row stamped
-- with this version or later: a binary from before this migration stamps its
-- own lower version on every row it advances and never touches the filter.
-- A row stamped 5 is never trusted, and a write by this build that does not
-- rebuild such a filter deletes it before stamping its own version. Accepted
-- gap: a binary older than dev's 005 does not write `schema_version` at all,
-- so a row it advances keeps the version a newer build stamped and its stale
-- filter still reads as trusted until a current binary rereads the transcript;
-- see the package README.

-- Where a resumed pass picks span building back up. Spans are grouped greedily,
-- so the last group of a transcript is the only one more lines can still extend:
-- these three columns point at that group, and a resumed pass re-reads from
-- `span_tail_offset` (which may lie before `transcript_offset`), rewrites spans
-- from `span_tail_index` on, and numbers lines from `span_tail_line`.
--
-- `span_tail_line` is the count of transcript lines before `span_tail_offset`,
-- so the line that starts there is `span_tail_line + 1`. Zero defaults describe
-- a transcript nothing has been read from.
ALTER TABLE session_ingest ADD COLUMN span_tail_offset INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_ingest ADD COLUMN span_tail_line   INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_ingest ADD COLUMN span_tail_index  INTEGER NOT NULL DEFAULT 0;

-- The prose of a transcript in stretches a reader can rank and return: user and
-- assistant text only, harness reminders stripped, at most a rule-controlled
-- number of characters and messages each.
--
-- SI-001 exception, stated as the rule requires: the readers are the lexical
-- snippet path and the semantic search that embeds these rows (FAC-21542,
-- FAC-21543), which land in the next change. The table lands with its writer
-- because adding it afterwards costs a migration and a re-ingest for everyone
-- holding a file.
--
-- One row per span. Ingest writes the text columns; the embed pass fills the
-- embedding columns once it has embedded that text, so "not embedded" is
-- `vector IS NULL`. Ingest upserts a span by its index: a span whose text
-- changed has its embedding columns cleared, and one whose text did not keeps
-- them. The embed pass writes a vector only while the row still holds the text
-- it embedded, so a vector never describes text that is no longer stored. A
-- change to how vectors are made is a migration that clears the embedding
-- columns; see "How the database changes" in the package README.
--
-- `line_start`/`line_end` are 1-based transcript lines, stored because they are
-- the difference between pointing a reader at lines 1092-1143 and pointing them
-- at a 6,330-line file, and recovering them later means re-reading the file.
--
-- The character cap is deliberately not a `CHECK`. It is a derivation rule, so
-- changing it is a migration that clears only derived rows, as the README
-- describes; a literal in DDL also changes the schema.
--
-- `first_event_id`/`last_event_id` key a span for the cloud index, which names
-- a span by its first and last messages rather than by its index: an index
-- shifts when an earlier message arrives late, an event id does not. SI-001
-- exception: ingest writes them here, and their reader is the vector upload to
-- the cloud index, which lands later.
--
-- SI-001 exception for the embedding columns: their writer (the embed pass) and
-- reader (semantic search) land in FAC-21543, the next change, and
-- `synced_at` is written and read by the vector upload to the cloud index,
-- which lands later. All land now because adding a column afterwards
-- costs every device a migration.
CREATE TABLE session_spans (
  session_id       TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  span_index       INTEGER NOT NULL,
  line_start       INTEGER NOT NULL,
  line_end         INTEGER NOT NULL,
  text             TEXT NOT NULL,
  first_event_id   TEXT,
  last_event_id    TEXT,
  -- The embedding, int8 with a per-row scale.
  scale            REAL,
  vector           BLOB,
  -- Hex SHA-256 of the text the vector embeds. Forks and child sessions copy
  -- their parent's history, so the embed pass reuses a vector already stored
  -- for the same text instead of sending it again.
  text_sha256      TEXT,
  -- Which embedding made the vector: the first 8 bytes of the SHA-256 of the
  -- embedding model id, the dimensions and the vector codec. Two vectors are
  -- comparable only when this is equal. Readers warn on a value that is not
  -- the current one; nothing filters on it.
  embedding_space  BLOB,
  -- When the device finished syncing this span's vector to the cloud: the
  -- cloud stored it, or rejected it for good. NULL means it has not synced yet
  -- and is offered again. 0 means the cloud had no copy of the session; a later
  -- successful message sync clears only those. Epoch milliseconds, as every
  -- `_at` column is (SI-004).
  synced_at        INTEGER,
  PRIMARY KEY (session_id, span_index),
  CHECK ((vector IS NULL) = (scale IS NULL)
    AND (vector IS NULL) = (text_sha256 IS NULL)),
  CHECK (vector IS NOT NULL OR synced_at IS NULL),
  CHECK (vector IS NOT NULL OR embedding_space IS NULL)
);
-- The embed pass's reuse lookup, over embedded rows only.
CREATE INDEX session_spans_embedded_text_idx ON session_spans (text_sha256)
  WHERE vector IS NOT NULL;

-- A bloom filter over one session's terms, so a lexical query opens only the
-- transcripts that could contain every term it proves. Written by ingest in this
-- change; a filter is a union of bits, so a resumed pass extends it without
-- re-reading the transcript, and one outgrown by its transcript is rebuilt from
-- the whole file.
--
-- SI-001 exception: the reader is the lexical prefilter in FAC-21542, which lands
-- in the next change. Written now rather than with that reader so filters are
-- already built, behind the gate, the day the reader arrives.
--
-- A table of its own rather than a column on `session_ingest` (SI-003): a query
-- reads every filter and nothing else, and a refresh reads every ingest row and
-- no filter, so keeping the blobs apart keeps each scan off the other's pages.
CREATE TABLE session_term_filters (
  session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
  filter     BLOB NOT NULL
);
