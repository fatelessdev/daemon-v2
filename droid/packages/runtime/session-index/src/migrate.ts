import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

import { logInfo } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import {
  DELIBERATE_BUSY_TIMEOUT_MS,
  LEDGER_SQL,
  MIGRATIONS_TABLE,
} from './constants';
import {
  bestEffort,
  isCorruptDatabaseError,
  openSqliteDriver,
  quarantineDatabase,
} from './driver';
import {
  QuarantineOperation,
  QuarantineOutcome,
  WalCheckpointMode,
} from './enums';
import { readInt, readText } from './row';

import type { Migration, MigrationState, SqliteDriver } from './types';

/**
 * The migration runner, shared by both databases.
 *
 * Numbered, append-only and checksummed, with the current version derived from
 * the list rather than from hashing the DDL text. Hashing text conflates
 * reformatting with a real change, and the cost of a false positive is a
 * quarantined database and a full refresh for every user.
 *
 * Written as a runner rather than inlined into the cache because the shape is not
 * specific to it: ordering, the one-transaction-per-migration apply, checksum
 * validation and the open/quarantine/retry envelope are the same for any database
 * this package comes to own.
 */

/**
 * Sort a migration list and reject a version claimed twice.
 *
 * Two branches can both append what each believes is the next free version, and
 * the merge is clean. Failing at import time makes that a broken build rather
 * than a database that silently skipped one of them.
 */
export function orderedMigrations(
  migrations: readonly Migration[]
): readonly Migration[] {
  const seen = new Set<number>();
  for (const migration of migrations) {
    if (migration.version < 1) {
      throw new MetaError('Session index migration version must be positive', {
        source: 'session-index',
        key: `${migration.version}:${migration.name}`,
      });
    }
    if (seen.has(migration.version)) {
      throw new MetaError('Duplicate session index migration version', {
        source: 'session-index',
        key: `${migration.version}:${migration.name}`,
      });
    }
    seen.add(migration.version);
  }
  return [...migrations].sort((a, b) => a.version - b.version);
}

/**
 * The SQL a migration actually runs, with everything that does not change its
 * meaning removed: comments stripped, runs of whitespace collapsed.
 *
 * This is what makes "reformatting the schema or adding a SQL comment costs
 * nothing" true rather than merely stated. Hashing the template verbatim made a
 * `--` comment inside a released migration change its ledger checksum, which the
 * open path reads as "this file was written by a different build" and answers by
 * quarantining the database. That is the whole cost of a typo fix in a comment,
 * and it fires fleet-wide.
 *
 * String literals and quoted identifiers are copied through untouched, including
 * their internal whitespace. Normalising inside them would make two migrations
 * with genuinely different SQL hash the same, which is the dangerous direction for
 * a checksum: a missed DDL change is worse than a spurious one.
 */
function normalizeMigrationSql(sql: string): string {
  // Two kinds of run: SQL, which is normalised, and quoted, which is copied
  // through byte for byte. Kept apart so no rewriting can reach inside a literal.
  const runs: { readonly quoted: boolean; readonly text: string }[] = [];
  let plain = '';
  let index = 0;

  const flushPlain = (): void => {
    if (plain.length > 0) runs.push({ quoted: false, text: plain });
    plain = '';
  };

  /** Consume a quoted run, honouring SQL's doubled-quote escape. */
  const readQuoted = (quote: string): string => {
    let end = index + 1;
    while (end < sql.length) {
      if (sql[end] !== quote) {
        end += 1;
        continue;
      }
      if (sql[end + 1] === quote) {
        end += 2;
        continue;
      }
      end += 1;
      break;
    }
    const literal = sql.slice(index, end);
    index = end;
    return literal;
  };

  while (index < sql.length) {
    const char = sql[index];
    if (char === "'" || char === '"') {
      flushPlain();
      runs.push({ quoted: true, text: readQuoted(char) });
      continue;
    }
    if (char === '-' && sql[index + 1] === '-') {
      const lineEnd = sql.indexOf('\n', index);
      index = lineEnd === -1 ? sql.length : lineEnd;
      // Replaced by a space rather than removed, so a comment cannot glue the
      // tokens on either side of it together.
      plain += ' ';
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      const close = sql.indexOf('*/', index + 2);
      index = close === -1 ? sql.length : close + 2;
      plain += ' ';
      continue;
    }
    plain += char;
    index += 1;
  }
  flushPlain();

  return runs
    .map((run) =>
      run.quoted
        ? run.text
        : run.text
            .replace(/\s+/g, ' ')
            // Whitespace beside punctuation carries no meaning, so indentation and
            // line breaks around it stop mattering. Only ever *removed* next to
            // these characters, never inserted, so two different statements cannot
            // be made to agree by it.
            .replace(/\s*([(),;])\s*/g, '$1')
    )
    .join('')
    .trim();
}

/**
 * Content hash, not just a version number.
 *
 * Two branches can each append what they believe is the next free version, and
 * a user who ran one build and then the other ends up with a ledger row whose
 * number matches a migration whose SQL never ran. A ledger holding only version
 * numbers cannot see that; a checksum can.
 *
 * Over {@link normalizeMigrationSql}, so the identity is the statement rather than
 * its formatting.
 */
function migrationChecksum(migration: Migration): string {
  return createHash('sha256')
    .update(
      `${migration.version}\u0000${migration.name}\u0000${normalizeMigrationSql(migration.sql)}`
    )
    .digest('hex')
    .slice(0, 16);
}

interface LedgerRow {
  version: number;
  name: string;
  checksum: string;
}

function readLedger(driver: SqliteDriver): LedgerRow[] {
  return driver
    .all(
      `SELECT version, name, checksum FROM ${MIGRATIONS_TABLE} ORDER BY version`
    )
    .map((row) => ({
      version: readInt(row, 'version'),
      name: readText(row, 'name'),
      checksum: readText(row, 'checksum'),
    }));
}

/**
 * Reject a ledger that disagrees with this build about a migration this build
 * knows, and tolerate one that is simply ahead.
 *
 * "Ahead of me" is not an error. The CLI and the daemon can be different builds
 * against the same file, and an older binary that refuses to open a database a
 * newer one has already migrated is broken for no reason. The relaxation is
 * narrow on purpose: versions this build knows are still validated by checksum,
 * so only unknown-and-higher is tolerated.
 */
function assertLedgerCompatible(
  ledger: readonly LedgerRow[],
  migrations: readonly Migration[]
): void {
  const known = new Map(
    migrations.map((migration) => [
      migration.version,
      migrationChecksum(migration),
    ])
  );
  for (const row of ledger) {
    const expected = known.get(row.version);
    if (expected === undefined) continue;
    if (expected !== row.checksum) {
      throw new MetaError('Session index migration checksum mismatch', {
        source: 'session-index',
        key: `${row.version}:${row.name}`,
      });
    }
  }
}

function pendingMigrations(
  ledger: readonly LedgerRow[],
  migrations: readonly Migration[]
): readonly Migration[] {
  const applied = new Set(ledger.map((row) => row.version));
  // Sorted here as well as in `orderedMigrations`, because a caller may hand the
  // runner a list it built itself, and applying an `ALTER TABLE` before the
  // `CREATE TABLE` it depends on is a failure the ledger cannot undo.
  return [...migrations]
    .filter((migration) => !applied.has(migration.version))
    .sort((a, b) => a.version - b.version);
}

function ledgerTableExists(driver: SqliteDriver): boolean {
  const row = driver.get(
    `SELECT COUNT(*) AS present FROM sqlite_master WHERE type = 'table' AND name = ?`,
    [MIGRATIONS_TABLE]
  );
  return row !== undefined && readInt(row, 'present') > 0;
}

/**
 * What this build has already applied to the file and what it still owes it.
 * Read before applying anything, because it is the only way to tell a file this
 * process just created from one it merely brought forward.
 */
export function readMigrationState(
  driver: SqliteDriver,
  migrations: readonly Migration[]
): MigrationState {
  if (!ledgerTableExists(driver)) {
    return {
      appliedVersions: [],
      pendingVersions: migrations.map((migration) => migration.version),
    };
  }
  const ledger = readLedger(driver);
  return {
    appliedVersions: ledger.map((row) => row.version),
    pendingVersions: pendingMigrations(ledger, migrations).map(
      (migration) => migration.version
    ),
  };
}

/**
 * Whether this build knows every migration applied to the file. A ledger
 * ahead of this build opens (see {@link assertLedgerCompatible}), and this is
 * how a caller learns it is ahead: a newer build's migration may have changed
 * rules this build would otherwise apply to rows that build reads.
 */
export function knowsEveryAppliedMigration(
  driver: SqliteDriver,
  migrations: readonly Migration[]
): boolean {
  if (!ledgerTableExists(driver)) return true;
  const known = new Set(migrations.map((migration) => migration.version));
  return readLedger(driver).every((row) => known.has(row.version));
}

/**
 * Create the ledger if absent and apply every pending migration. Returns the
 * state the file was in beforehand, which is the only way a caller can tell a
 * file it just created from one it merely brought forward.
 *
 * One immediate transaction per migration, each covering the ledger re-read,
 * the DDL and its ledger row, so a crash or a failure leaves the file at a
 * version that was fully applied rather than half of one. A single transaction
 * spanning all pending migrations would be simpler and worse: the whole batch
 * would have to be replayed, and a migration that fails only on some corpora
 * would block the ones before it.
 *
 * `BEGIN IMMEDIATE` takes the writer slot before the ledger is read again, and
 * the read inside decides whether there is still anything to do. Two processes
 * opening a file that is behind by one migration both see it pending; under a
 * deferred transaction both applied it and the second failed on the ledger's
 * primary key — an error the envelope would answer by quarantining a healthy
 * database. Under an immediate one the second waits for
 * the first, reads the row it committed, and skips.
 *
 * A file with nothing pending is not written to at all: a write issued when
 * there is nothing to do still needs the writer slot, so it can fail against a
 * peer's open transaction and turn an open that had no work into an error.
 */
export function applyMigrations(
  driver: SqliteDriver,
  migrations: readonly Migration[]
): MigrationState {
  const before = readMigrationState(driver, migrations);
  if (before.pendingVersions.length === 0) {
    if (ledgerTableExists(driver)) {
      assertLedgerCompatible(readLedger(driver), migrations);
    }
    return before;
  }

  const pending = new Set(before.pendingVersions);
  for (const migration of migrations.filter((candidate) =>
    pending.has(candidate.version)
  )) {
    const applied = driver.transaction(
      () => {
        driver.exec(LEDGER_SQL);
        const ledger = readLedger(driver);
        assertLedgerCompatible(ledger, migrations);
        if (ledger.some((row) => row.version === migration.version)) {
          return false;
        }
        driver.exec(migration.sql);
        driver.run(
          `INSERT INTO ${MIGRATIONS_TABLE} (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)`,
          [
            migration.version,
            migration.name,
            migrationChecksum(migration),
            Date.now(),
          ]
        );
        return true;
      },
      { immediate: true }
    );
    logInfo('[SessionIndex] migration settled', {
      source: 'session-index',
      key: `${migration.version}:${migration.name}`,
      state: applied ? 'applied' : 'applied-by-peer',
    });
  }
  return before;
}

/**
 * Copy the write-ahead log back into the database, tolerating a peer that will
 * not let go of it. Never throws: a throw from here would reach the quarantine
 * envelope, where a transient IO error at the checkpoint reads as "migration
 * failed" and is answered by quarantining a database that migrated.
 */
function drainWriteAheadLog(driver: SqliteDriver): void {
  bestEffort(
    'session-index-drain-failed',
    'Could not drain the session index write-ahead log after the open',
    () => {
      driver.checkpoint(WalCheckpointMode.Truncate);
    }
  );
}

/**
 * Open a database and bring it up to this build, quarantining once a file that
 * turns out to be unusable.
 *
 * `upgrade` runs against an open connection and owns everything version-related
 * for that database: applying migrations, and for the cache also comparing the
 * shape. It is called at most twice — once on the file as found, and once more
 * on a fresh file if the first attempt failed for a reason that describes the
 * file. A second failure propagates and leaves the fresh file in place, because
 * a third attempt would quarantine the file it just created and loop.
 *
 * Only damage SQLite itself reports (`SQLITE_CORRUPT`, `SQLITE_NOTADB`) is
 * answered by moving the file, the policy `codex-rs/state` also holds to.
 * Everything else the upgrade can meet — a ledger checksum that disagrees, a
 * file from before the ledger, a shape the statements cannot use, a migration
 * statement the file rejects, a busy file, a full disk, a permission — leaves
 * the file exactly where it is and propagates; the caller reports it and
 * remembers the outcome for the process. A wrong classification in that
 * direction costs a feature until someone looks; in the other direction it
 * costs a healthy database, which is the failure this package has already had.
 */
export async function openMigratedDatabase<T>(options: {
  filePath: string;
  upgrade: (driver: SqliteDriver) => T;
  /** Never prune quarantined copies of paid, non-recomputable output. */
  preserveQuarantine?: boolean;
  /**
   * How long the upgrade may wait on a peer's writer slot. Chosen by the caller
   * because only the caller knows whether anything is waiting on it: see
   * {@link DELIBERATE_BUSY_TIMEOUT_MS} and `prepareSessionIndex`. Defaults to
   * the deliberate wait, which is correct for every caller that awaits.
   */
  upgradeTimeoutMs?: number;
  /**
   * Whether the upgrade wrote to the file, judged from what it returned. Only
   * then is the log drained; defaults to always. A file that was already
   * current holds only its peers' writes in the log, which those peers
   * checkpoint on their own cadence and on close.
   */
  upgradeWrote?: (upgraded: T) => boolean;
}): Promise<{ driver: SqliteDriver; upgraded: T }> {
  fs.mkdirSync(path.dirname(options.filePath), { recursive: true });

  // Bringing a file up to this build is normally deliberate work the caller is
  // waiting on, and abandoning it leaves the database behind the code that reads
  // it, so it gets the generous timeout. Connections rest at the opportunistic
  // one for the sake of the per-mutation write in `record.ts`, which must not
  // block the interactive thread; see `OPPORTUNISTIC_BUSY_TIMEOUT_MS`.
  const upgradeTimeoutMs =
    options.upgradeTimeoutMs ?? DELIBERATE_BUSY_TIMEOUT_MS;
  const bringUp = (
    open: SqliteDriver
  ): { driver: SqliteDriver; upgraded: T } => {
    try {
      return open.withBusyTimeout(upgradeTimeoutMs, () => {
        const upgraded = options.upgrade(open);
        // Applying migrations is the largest single write this file ever
        // takes, and `wal_autocheckpoint` is off, so without this the log it
        // produced is left for whatever writes next — the per-mutation write
        // on the interactive path. Never throws, so a failure to drain cannot
        // be read below as a failure to migrate.
        //
        // Only after a write of this open's own. A truncating checkpoint of a
        // current file copies its peers' log and waits on their readers under
        // the upgrade timeout.
        if (options.upgradeWrote?.(upgraded) ?? true) drainWriteAheadLog(open);
        return { driver: open, upgraded };
      });
    } catch (error) {
      // A connection that is not handed back is closed here. Closing a
      // database whose pages are unreadable can itself fail, and a throw from
      // that would mask the failure that got it there.
      bestEffort(
        'session-index-close-after-corruption',
        'Could not close the unusable session index cleanly',
        () => {
          open.close();
        }
      );
      throw error;
    }
  };

  const first = await openSqliteDriver(
    options.filePath,
    options.preserveQuarantine
  );
  try {
    return bringUp(first);
  } catch (error) {
    if (
      isCorruptDatabaseError(error) &&
      quarantineDatabase(
        options.filePath,
        first.inode,
        error,
        QuarantineOperation.Migrate,
        options.preserveQuarantine
      ) !== QuarantineOutcome.Failed
    ) {
      // A second failure propagates and leaves the file where it is. It is
      // either the fresh file this envelope created, which held nothing, or a
      // peer's file that replaced it while the first attempt ran, which is not
      // this process's to move. The next open meets the same failure and
      // quarantines it in turn, which is bounded by `QUARANTINE_KEEP`.
      return bringUp(
        await openSqliteDriver(options.filePath, options.preserveQuarantine)
      );
    }
    throw error;
  }
}
