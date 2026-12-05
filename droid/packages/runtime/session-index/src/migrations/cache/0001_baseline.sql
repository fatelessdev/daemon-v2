-- The whole cache schema, as one baseline. Everything after this is an appended
-- migration.
--
-- **This file is frozen.** Databases at this version exist in the field, so a
-- change here is an appended migration: in place for a new column or index, and
-- for anything that alters what a row *means*, one that invalidates the
-- bookkeeping so the refresh rewrites the rows (see `0003_tags_role_key.sql`).
-- That asymmetry is why `org_id` and `owner` are here ahead of the reader that
-- will enforce them.
--
-- A column belongs here when a slice populates it *and* a named consumer needs
-- it. "Cheap to compute while we are here" is an argument for a counter, not for
-- a column that has to be carried, refreshed and reconciled forever, and being
-- named in a `SELECT` is not a consumer — the test is read-and-*used*. Retrieval
-- machinery (bloom filters, embedding sizes, span vectors) belongs with the slice
-- that reads it. See this package's README for the rules and the exception each
-- unwritten column below has to state.
--
-- No `IF NOT EXISTS`: a migration runs against a file the ledger says has not
-- had it, so an object that already exists means the ledger and the file
-- disagree, and that has to fail loudly rather than be papered over.

CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE sessions (
  session_id           TEXT PRIMARY KEY,
  -- The transcript's directory, relative to the sessions directory: the whole of
  -- what has to be stored to find a session's two files again.
  --
  -- One string covers all three layouts `findSessionFilePath` knows about:
  -- `''` is the global root (`sessions/<id>.jsonl`), `'btw'` is a btw fork
  -- (`sessions/btw/<id>.jsonl`), and anything else is a project directory
  -- (`sessions/-Users-me-repo/<id>.jsonl`). They cannot collide, because a project
  -- directory is always the output of `sanitizePathToDirectoryName` and therefore
  -- always begins with `-`. `sessionFilePathsForProjectKey` in
  -- `@factory/runtime/session-paths` is the inverse.
  --
  -- Stored rather than recomputed from `cwd`, even though the project directory is
  -- derived from a working directory, because `sanitizePathToDirectoryName` calls
  -- `realpathSync` and is therefore not a pure function of its argument: a
  -- symlinked or since-moved working directory sanitizes differently later than it
  -- did when the session was written. This column records where the file actually
  -- is.
  --
  -- NOT NULL because every producer knows it — each one is looking at a file on
  -- disk when it writes the row — and because a reader with no key cannot find the
  -- transcript at all. The empty string is a real value here, not a missing one.
  project_key          TEXT NOT NULL,
  cwd                  TEXT,
  title                TEXT,
  -- Tenancy. Nullable here where the Postgres session store
  -- (`apps/prem/src/db/tables/sessions.ts`) has both NOT NULL, because that store
  -- is written by a server that always knows them and this one is written by a
  -- local hook that sometimes does not: a session file predating the field, or a
  -- settings file that never carried it, has no honest value to supply and NULL
  -- says so rather than inventing an empty tenant. A reader must therefore treat
  -- NULL as "not permitted to assume", not as "matches everything".
  --
  -- Postgres's `owner_principal_kind`, `privacy_level` and `host_id` are
  -- deliberately not mirrored: nothing local reads them. The consequence, stated
  -- rather than buried: this index cannot filter restricted sessions itself, so a
  -- reader that needs that has to consult the session document.
  org_id               TEXT,
  owner                TEXT,
  -- Four names taken verbatim from the session document: `FactorySessionData`'s
  -- `parent`, `callingSessionId`, `callingToolUseId` and `mission`.
  --
  -- SI-001 exception, stated as the rule requires: only `mission` has a writer in
  -- this slice. The three lineage columns are populated by the ingest pass, which
  -- is the first thing that reads a transcript's parentage, and they are here
  -- ahead of it because adding a column after the gate opens costs a migration and
  -- a full re-ingest for everyone holding a file — while adding it now costs
  -- nothing. They are NULL until then, which a reader must not confuse with "no
  -- parent".
  parent               TEXT,
  calling_session_id   TEXT,
  calling_tool_use_id  TEXT,
  mission              TEXT,
  -- Every kind this session is, as a JSON object keyed by tag name:
  -- `{"subagent":1,"exec":1}`. JSONB rather than text so SQLite stores its binary
  -- form and does not re-parse on every read. `jsonb()` needs SQLite 3.45; on
  -- macOS `bun:sqlite` would otherwise dlopen Apple's older build, so the CLI
  -- pins its own (`MIN_SQLITE_VERSION`). See `tags.ts` for why this is an
  -- object rather than the document's array of `{name, metadata}`, and for which
  -- of the document's two tag locations wins.
  --
  -- JSON because the key set is open: a new session kind is a new key rather than
  -- a column and a migration. Contrast `session_ingest`, whose key set is closed
  -- and hot and is therefore columns.
  tags                 BLOB NOT NULL DEFAULT (jsonb('{}')),
  -- Tri-state on purpose. NULL means undetermined and renders as visible; only
  -- an explicit 0 hides a session from a picker.
  has_user_visible_messages INTEGER,
  archived_at          TEXT,
  -- Transcript-derived, and deliberately *not* the session document's
  -- `createdAt`/`updatedAt`. `first_event_at` is the first event in the JSONL,
  -- falling back to the file's birth time; `last_event_at` is the last event.
  -- A session copied, restored or rewritten has document timestamps that no
  -- longer match these, so the two pairs answer different questions and a join
  -- on either would be quietly wrong.
  --
  -- So `created_at` and `updated_at` are reserved for the document's own
  -- timestamps, and neither may be added as an alias for these.
  --
  -- Every `_at` column in this table is epoch milliseconds. No suffix, because
  -- nothing in POSIX or Node defines a `first_event_at` in seconds, so there is no
  -- wrong assumption available to make; contrast `session_ingest`'s `_ms` columns.
  first_event_at       INTEGER,
  last_event_at        INTEGER,
  -- Every message in the transcript, and a direct counterpart of
  -- `FactorySessionData.messagesCount`.
  --
  -- That field's doc comment claims "Number of user messages in the session, NOT
  -- the total number of messages" and is not to be believed: both writers increment
  -- once per message with no role check (`createMessageDoc` in
  -- `apps/backend/src/data/models/session/messages/access.ts`, and
  -- `apps/prem/src/db/tables/session-events.access.ts`), and the protocol schema
  -- calls it "Number of messages in session".
  messages_count       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX sessions_parent   ON sessions (parent);
CREATE INDEX sessions_caller   ON sessions (calling_session_id);
CREATE INDEX sessions_mission  ON sessions (mission);
-- One expression index, for the one tag anything filters on: `semantic.ts`
-- excludes subagents. A positive lookup through this exact expression plans as
-- `SEARCH sessions USING INDEX sessions_subagent (<expr>=?)`.
--
-- Deliberately not one index per known tag. Each costs writes and space, and the
-- dominant query — *excluding* subagents — selects most rows and scans whatever the
-- shape; an index arrives with a positive lookup that needs it.
--
-- The path is a literal rather than an interpolation because a migration's SQL is
-- hashed into the ledger. It must equal `SESSION_TAG_SUBAGENT` in
-- `packages/common/src/session/tags/constants.ts`; `tags.test.ts` fails if it
-- drifts.
CREATE INDEX sessions_subagent ON sessions (json_extract(tags, '$.subagent'));
-- Tenancy leads, mirroring the Postgres store's
-- `(org_id, owner, owner_principal_kind, updated_at desc)`, because the one thing
-- every listing must do before it does anything else is exclude what this
-- principal may not see. Ordering the key this way means the leftmost prefixes are
-- the queries we expect: `(org_id, owner)` serves a global "my recent sessions"
-- listing, `(org_id, owner, project_key)` serves the project-scoped picker, and
-- both get `last_event_at` ordering out of the index instead of a sort. The only
-- query this shape does *not* serve is project-without-tenancy — which is exactly
-- the query that must never be issued, so making it slow is the right outcome.
--
-- `owner_principal_kind` is not a level here because the column is not in this
-- table; adding a level later is a plain appended migration.
CREATE INDEX sessions_recency  ON sessions (org_id, owner, project_key, last_event_at);

-- Where the ingest pass keeps its place, held apart from the product row because
-- the write classes differ: a `sessions` row changes when a session does, this
-- changes on every pass over every file. Separating them keeps a pass over a corpus
-- from rewriting every row a picker reads, and keeps a long pass from competing
-- with a foreground reader for that row.
--
-- Columns rather than a JSON blob, and one row per session rather than
-- `(session_id, source)` rows, for the opposite reason `sessions.tags` is JSON: the
-- key set here is closed and hot. Ingest needs the transcript's and the settings
-- file's freshness in the *same* decision, so one row is one read, and settings has
-- no offset or skipped-line count to carry.
--
-- The table name carries the `ingest` part, so each column says which *file* it
-- describes. Both `_ms` suffixes are load-bearing: POSIX `st_mtime` is seconds and
-- Node's `fs.Stats` exposes both `mtime` and `mtimeMs`, so a bare
-- `transcript_mtime` holding milliseconds invites a reader to divide by 1000.
-- `transcript_size` and `transcript_offset` are bytes, with no competing unit.
--
-- `settings_mtime_ms` answers "has the settings file changed since we read it",
-- which a read timestamp cannot, and which is also what distinguishes "this session
-- has no mission role" from "we have not read its settings yet".
--
-- `ON DELETE CASCADE` so deleting a session takes its bookkeeping with it and a
-- re-ingest of that id starts from byte zero.
CREATE TABLE session_ingest (
  session_id               TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
  transcript_mtime_ms      INTEGER NOT NULL DEFAULT 0,
  transcript_size          INTEGER NOT NULL DEFAULT 0,
  transcript_offset        INTEGER NOT NULL DEFAULT 0,
  transcript_skipped_lines INTEGER NOT NULL DEFAULT 0,
  -- Messages in the bytes before `transcript_offset`, so a resumed pass can turn
  -- "messages I just counted" into a total without reading the file again.
  --
  -- It exists so that `sessions.messages_count` can be *assigned* rather than
  -- incremented. Two producers write that column — the interactive hook, with a
  -- total, and this pass, with what it saw — and an increment silently doubles the
  -- count whenever the hook got there first. Both now write an absolute value, so
  -- the column converges whatever order they run in.
  transcript_messages_count INTEGER NOT NULL DEFAULT 0,
  settings_mtime_ms        INTEGER NOT NULL DEFAULT 0
);
