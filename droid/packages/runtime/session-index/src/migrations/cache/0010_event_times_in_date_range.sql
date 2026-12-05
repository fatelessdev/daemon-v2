-- An event time is read as a `Date` holds it (`readSessionEventTimestampMs` in
-- `@factory/droid-sdk-core`). Until now a numeric `timestamp` counted
-- whatever its size, so a record whose number lies outside the range of dates
-- could set a session's `first_event_at`, which the listing turns into an
-- invalid creation time, or its `last_event_at`. Such a record now has no
-- time, and the first and newest times come from the records that have one.
-- A number in range loses its fraction of a millisecond, as the listing's
-- `Date` already dropped it.
--
-- A change to how a row is computed from its transcript is a migration that
-- names the transcript to backfill: a row stamped below 10 is read again from
-- its start, in place, by the next refresh. Each time the new rule reads, the
-- old rule read the same time, up to that fraction, so a row can list
-- differently only when the old rule chose a number outside the range of dates
-- as its first or newest time, and that number is what the row stores. A
-- version-8 or -9 row whose stored times are dates, or absent, is stamped 10
-- here and its transcript stays unread; 0009 changed no row, so a version-8
-- row owes it nothing. A row below 8 still owes 0008's backfill and keeps its
-- version.

UPDATE session_ingest SET schema_version = 10
 WHERE schema_version IN (8, 9)
   AND session_id IN (
     SELECT session_id FROM sessions
      WHERE (first_event_at IS NULL
          OR first_event_at BETWEEN -8640000000000000 AND 8640000000000000)
        AND (last_event_at IS NULL
          OR last_event_at BETWEEN -8640000000000000 AND 8640000000000000)
   );
