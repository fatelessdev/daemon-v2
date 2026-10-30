-- What the daemon reads from a session that the CLI's listing never needed:
-- the host, and the worktree and artifacts from the settings file. With these,
-- and the tags' metadata that `tags` now carries (see `tags.ts`), the daemon
-- can list from this index instead of its own JSON scan
-- (`session_index_only`).
--
-- No row is rewritten here, because a migration cannot read the files.
-- `settings_write_seq` says which rows need reading: it is NULL on every row
-- from before this migration and every row an older build inserts after it.
-- Every statement of this build that writes the settings-derived columns
-- advances it, and the trigger below clears it when one of those columns is
-- written without it advancing, which only an older build does: its mutation
-- write is also caught by migration 003's trigger, but its refresh records the
-- settings mtime after the write and so defeats that one, and either drops the
-- tags' metadata. A row whose sequence is NULL has its settings and its
-- summary line, which holds the host, re-read by the next refresh (`plan` in
-- `ingest.ts`), and only that refresh starts the sequence again: a mutation
-- write of this build advances a NULL one to NULL, because it need not have
-- read the host. Coverage is kept: the listing reads none of these, and the
-- daemon refreshes on start.

ALTER TABLE sessions ADD COLUMN host_id TEXT;
ALTER TABLE sessions ADD COLUMN worktree TEXT;
ALTER TABLE sessions ADD COLUMN artifacts TEXT;
ALTER TABLE sessions ADD COLUMN settings_write_seq INTEGER;

CREATE TRIGGER sessions_daemon_fields_stale
AFTER UPDATE OF tags, mission, archived_at ON sessions
WHEN NEW.settings_write_seq IS OLD.settings_write_seq
BEGIN
  UPDATE sessions SET settings_write_seq = NULL
   WHERE session_id = NEW.session_id;
END;
