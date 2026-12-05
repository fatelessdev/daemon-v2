import { ANNOTATION_SQL_MIGRATIONS } from './annotations-migrations.generated';
import { BackfillSource } from './enums';
import { orderedMigrations } from './migrate';
import { SQL_MIGRATIONS } from './migrations.generated';

/**
 * Every change to the cache, in order. **Append only**: a released entry is
 * identified in the ledger by the checksum of its SQL, so editing one makes
 * every database that already applied it unusable rather than correcting it.
 * Add `NNNN_<name>.sql` in `migrations/cache/` and regenerate the manifest.
 * Only source backfills are declared here; versions and ledger names come
 * from filenames, whose underscore-separated names become hyphenated ledger
 * names. Never rename a released file to change that identity.
 *
 * A migration is the only way the database changes shape or rules. A new
 * column, index or table is applied in place and keeps every row. A change to
 * how a row's *contents* are computed is a migration too: an `UPDATE` when
 * the new rule can be written in SQL, and otherwise one that names the sources
 * to backfill in `backfill`, which the next refresh reads from the files — see
 * `0005_schema_version.sql`. A new column derived from a source is both: the
 * `ALTER TABLE`, and `backfill` naming its source so existing rows get it.
 * Every rules change ships as a migration even when the SQL is a no-op, so the
 * ledger records when the rules moved.
 *
 * Text imports embed the SQL in the CLI's single executable. `?raw` uses
 * Vite's built-in text loader in tests; Bun uses the text import attribute.
 */
const BACKFILLS: Partial<Record<number, readonly BackfillSource[]>> = {
  5: [BackfillSource.SummaryLine],
  8: [BackfillSource.Transcript],
  10: [BackfillSource.Transcript],
};

export const CACHE_MIGRATIONS = orderedMigrations(
  SQL_MIGRATIONS.map((migration) => {
    const backfill = BACKFILLS[migration.version];
    return backfill ? { ...migration, backfill } : migration;
  })
);

/** Separate ledger and file: a cache rebuild cannot erase paid output. */
export const ANNOTATION_MIGRATIONS = orderedMigrations(
  ANNOTATION_SQL_MIGRATIONS
);
