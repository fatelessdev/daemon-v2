import fs from 'fs';
import path from 'path';

import { MetaError } from '@factory/logging/errors';
import { getSessionIndexPath } from '@factory/utils/session';

import { bestEffort } from './driver';
import { CacheOpenOutcome } from './enums';
import {
  applyMigrations,
  openMigratedDatabase,
  readMigrationState,
} from './migrate';
import { CACHE_MIGRATIONS } from './migrations';
import { readSchemaSnapshot, referenceSchema, schemaFaultOf } from './schema';

import type { SchemaSnapshot } from './schema';
import type { MigrationState, SessionIndexCache, SqliteDriver } from './types';

/**
 * Opening the session index database.
 *
 * Everything in this file is a projection of the session JSONL, so nothing in
 * it is irreplaceable — but it is also a file other processes have open, and
 * the two facts pull in opposite directions. Because the rows can be
 * recomputed, a file that cannot be used is moved aside and a fresh one
 * created; because peers have it open, the live path is never swapped, emptied
 * or unlinked from under them. Every change to the database, of shape or of
 * rules, is a migration applied in place (`migrate.ts`, `migrations/cache/`).
 * A file SQLite reports as corrupt is quarantined (`driver.ts`), never
 * deleted; a file that is merely not this build's — a ledger that disagrees,
 * a shape the statements cannot use — is left where it is and the open
 * reports it. A change no migration can express would be a new file name
 * (`index_2.db`), so old and new binaries never meet on one inode; the build
 * that first needs that brings the naming with it.
 */

/** Where this build's database lives. */
export function defaultCachePath(factoryDir: string): string {
  return path.normalize(getSessionIndexPath(factoryDir));
}

/**
 * Asks Spotlight to leave the cache directory alone.
 *
 * The directory holds a SQLite database that grows to hundreds of megabytes on a
 * real corpus, rewritten by every refresh, plus a WAL that changes constantly. Indexing it
 * buys nothing: it is a derived projection of transcripts Spotlight has already
 * seen, and nobody searches for it by name. Observed on macOS after a large
 * refresh, `mds` and four `mdworker_shared` processes sat at roughly 250% CPU
 * combined re-reading these files.
 *
 * `.metadata_never_index` is the documented marker and is inert on other
 * platforms, so this is unconditional. Best effort by design: failing to write
 * a hint must never stop the index from opening.
 */
function markDirectoryUnindexable(directory: string): void {
  bestEffort(
    'session-index-unindexable-marker',
    'Could not mark the session index cache directory unindexable',
    () => {
      const marker = path.join(directory, '.metadata_never_index');
      if (!fs.existsSync(marker)) fs.writeFileSync(marker, '');
    }
  );
}

/**
 * Whether the ledger records a migration this build has never heard of — the
 * file has been opened by a newer build, whose additions this one must not
 * mistake for damage. See `assertLedgerCompatible` for why that is tolerated.
 */
function isLedgerAhead(state: MigrationState): boolean {
  const known = new Set(CACHE_MIGRATIONS.map((migration) => migration.version));
  return state.appliedVersions.some((version) => !known.has(version));
}

/**
 * Bring the file up to this build's migrations and say what that took, or
 * throw when the file is not one this build's statements can use.
 *
 * Thrown rather than returned, because the answer is not this function's to
 * give: it runs inside `openMigratedDatabase`, which closes the connection and
 * propagates, and the process-level owner then reports the open as failed
 * and remembers that. A file the ledger says is complete but whose catalog
 * lacks something the statements name is refused here, with the fault in the
 * error's metadata (`subtype`, `key`); a file from before the ledger existed
 * refuses itself, when the baseline's `CREATE TABLE` meets the table already
 * there. Neither is quarantined: only damage SQLite itself reports is, and a
 * file that is not this build's is evidence worth leaving exactly where it is.
 */
function bringCacheUpToDate(
  driver: SqliteDriver,
  expected: SchemaSnapshot
): CacheOpenOutcome {
  const before = readMigrationState(driver, CACHE_MIGRATIONS);
  const isNewFile = before.appliedVersions.length === 0;

  applyMigrations(driver, CACHE_MIGRATIONS);

  // After the migrations, so a file that was merely behind is compared once it
  // has caught up. The ledger says what ran; the snapshot says what is there
  // now, which is what the statements will meet.
  //
  // The ledger is read again here, in the same transaction as the catalog,
  // rather than reused from `before`: a newer build can commit a migration —
  // with, say, a trigger and its ledger row — between the two, and judged
  // against the earlier ledger that trigger reads as foreign. Only the tables
  // this build's statements name have their columns read; the rest of the
  // catalog is somebody else's and is counted, not described.
  const fault = driver.transaction(() =>
    schemaFaultOf(
      readSchemaSnapshot(driver, new Set(expected.tables.keys())),
      expected,
      {
        ledgerAhead: isLedgerAhead(
          readMigrationState(driver, CACHE_MIGRATIONS)
        ),
      }
    )
  );
  if (fault !== undefined) {
    throw new MetaError(
      'Session index database is not shaped like this build',
      {
        source: 'session-index',
        state: fault.fault,
        key: fault.key,
      }
    );
  }

  if (isNewFile) return CacheOpenOutcome.Created;
  return before.pendingVersions.length > 0
    ? CacheOpenOutcome.Migrated
    : CacheOpenOutcome.Current;
}

/**
 * Open the cache and bring it up to this build's migrations.
 *
 * A file whose pages SQLite cannot read is quarantined and the path reopened
 * fresh; see `openMigratedDatabase` for the envelope and
 * `quarantineDatabaseFiles` for the move. Anything else that keeps the file
 * from being brought to this build — a ledger that disagrees, a shape the
 * statements cannot use, a lock held by another process — propagates with the
 * file untouched.
 */
export async function openIndexCache(options: {
  filePath: string;
  upgradeTimeoutMs: number;
}): Promise<SessionIndexCache> {
  const directory = path.dirname(options.filePath);
  fs.mkdirSync(directory, { recursive: true });
  markDirectoryUnindexable(directory);

  // Resolved before the file is opened, because `upgrade` runs synchronously
  // inside the open and the reference takes a database of its own to build.
  const expected = await referenceSchema(CACHE_MIGRATIONS);
  const opened = await openMigratedDatabase({
    filePath: options.filePath,
    upgrade: (driver) => bringCacheUpToDate(driver, expected),
    upgradeTimeoutMs: options.upgradeTimeoutMs,
    upgradeWrote: (outcome) => outcome !== CacheOpenOutcome.Current,
  });
  return {
    driver: opened.driver,
    outcome: opened.upgraded,
    close() {
      opened.driver.close();
    },
  };
}
