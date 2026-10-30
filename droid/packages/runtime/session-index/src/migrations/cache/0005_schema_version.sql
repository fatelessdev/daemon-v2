-- Each row's schema version, so a migration can ask for a source to be
-- backfilled by naming it (`Migration.backfill`) instead of clearing a marker
-- in the bookkeeping.
--
-- A cleared marker can be consumed by a build that does not know why it was
-- cleared. Migration 004's re-read of a row's summary line, keyed on a NULL
-- `settings_write_seq`, wrote only `host_id`, then set the sequence: the
-- lineage columns, which no build before 004 wrote, stayed NULL on every row
-- the transcript pass did not read again, and the daemon's listing showed
-- those subagents as top-level sessions. Clearing that sequence again would be
-- consumed the same way by any 004 build that refreshes first.
--
-- `schema_version` is NULL on every row here, so the next refresh reads every
-- session's summary line once, without its transcript, and writes all of the
-- summary line's columns. It lives in `session_ingest`, the refresh's own
-- bookkeeping, so a pass that starts a row's transcript over, which deletes
-- the row and its bookkeeping, leaves `schema_version` NULL whichever build
-- ran it.

ALTER TABLE session_ingest ADD COLUMN schema_version INTEGER;
