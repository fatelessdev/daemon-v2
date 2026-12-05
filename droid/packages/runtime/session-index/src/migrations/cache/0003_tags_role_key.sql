-- The `tags` column now carries the mission role as a derived key,
-- `mission-session:role`, resolved from the settings file's structured tag
-- metadata (see `tags.ts`). Rows written before this rule hold no such key.
--
-- A migration cannot read settings files, so it does not rewrite the rows; it
-- marks every session's settings as unread and lets the refresh do the
-- reading. The refresh re-reads settings for any session whose recorded mtime
-- differs from what discovery reports, so every row is rewritten under the
-- new rule on the next pass, incrementally, under the refresh's own partial
-- pass and busy handling — and resumably, since each row's bookkeeping is
-- written as it is re-read. `last_full_refresh_at` goes with it, so readers
-- fall back to the JSON listing until a covering refresh has done the work.
--
-- The unread marker is `-1`, not `0`: discovery reports `0` for a session
-- that has no settings file, and those sessions are exactly the ones whose
-- role this rule derives from the transcript summary instead. Marked `0`, they
-- would compare equal to the file and never be re-read.
--
-- The trigger is for the *mutation write* of builds that do not know this
-- rule. It rewrites `tags` under the previous rule and records nothing about
-- it, so a row this build's refresh had already rewritten would silently
-- regress. Any write to the settings-derived columns therefore marks the
-- settings unread again. A build that knows the trigger records the settings
-- mtime after its row write, in the same transaction, and so is not re-read;
-- an older build's mutation write does not, and is. An older build's
-- *refresh* records the mtime too, and would defeat the trigger for the rows
-- it touches; that is why the refresh gate has to keep pre-N daemons off the
-- file, not this trigger.

UPDATE session_ingest SET settings_mtime_ms = -1;
DELETE FROM meta WHERE key = 'last_full_refresh_at';

CREATE TRIGGER sessions_settings_rewritten
AFTER UPDATE OF tags, mission, archived_at ON sessions
BEGIN
  UPDATE session_ingest SET settings_mtime_ms = -1
   WHERE session_id = NEW.session_id;
END;
