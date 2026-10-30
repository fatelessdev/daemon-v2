-- The refresh reads transcript records whole, whatever their size. Until now
-- it counted a record over `SESSION_TRANSCRIPT_MAX_LINE_BYTES` in
-- `messages_count` without parsing it: the session lost that record's
-- timestamp, its title text, its spans and its search terms, and its term
-- filter was saturated so no search could rule the session out. No transcript
-- writer bounds a record at that size, so the bound only ever dropped records
-- the files legitimately hold. Search keeps its own bound on the records it
-- frames around a match (`search.ts`); this migration changes the refresh.
--
-- A change to how a row is computed from its transcript is a migration that
-- names the transcript to backfill: a row stamped below 8 is read again from
-- its start, in place, by the next refresh, keeping what its settings file
-- established. Only a row that skipped a record can read differently under
-- the new rule, so a clean row at 7 is stamped 8 here and its transcript
-- stays unread. `transcript_skipped_lines` counts an unparseable record and
-- an oversized one alike, so a row whose skips were all unparseable records
-- is read again and skips them again. A row below 7 still owes older work and
-- keeps its version.

UPDATE session_ingest SET schema_version = 8
 WHERE transcript_skipped_lines = 0 AND schema_version = 7;
