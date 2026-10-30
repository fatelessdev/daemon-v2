-- The word-prefix rule for term filters: a filter holds the prefixes of
-- `TERM_PREFIX_LENGTHS` beside each whole word, so a prefix query can rule a
-- session out too. The rule shipped as `TERM_FILTER_SCHEMA_VERSION = 7` with
-- no file behind it: a refresh stamps `max(latest migration, that constant)`,
-- so rows stamped 7 exist in the field with no ledger row for 7. Migration
-- versions are contiguous, so the ledger takes the entry here, and the next
-- change to the cache is 8.
--
-- The entry records the rule in the ledger and declares no backfill. Its only
-- statement is a no-op, because Bun's SQLite rejects a migration with no
-- statement. A reader trusts a filter only on a row stamped at or above 7
-- (`isTermFilterTrusted`), so a row below it already has its filter rebuilt
-- by the next refresh that builds the projection.

SELECT 1;
