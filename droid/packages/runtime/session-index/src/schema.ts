import { z } from 'zod';

import { MetaError } from '@factory/logging/errors';

import { LEDGER_SQL } from './constants';
import { isCorruptDatabaseError, openSqliteDriver } from './driver';
import { SchemaFault } from './enums';
import { readInt, readOptionalText, readText } from './row';

import type { Migration, SqliteDriver } from './types';

/** The linear-time decoded-text verifier's subprocess match frame. */
export const DecodedRegexMatchSchema = z.object({
  type: z.literal('match'),
  data: z.object({
    line_number: z.number(),
    absolute_offset: z.number(),
    submatches: z.array(z.object({ start: z.number(), end: z.number() })),
  }),
});

/**
 * Whether a database that opened cleanly is actually shaped like this build.
 *
 * The migration ledger says which migrations *ran*, not what the file looks
 * like now. A column dropped by hand, a trigger added by a stray script, or a
 * file from before the ledger existed each satisfy the ledger and still make
 * this build's statements fail on every call. So the open compares the file's
 * shape with the shape this build's migrations produce, and a difference fails
 * the open once, up front and named, instead of failing every statement
 * afterwards.
 *
 * Structural on purpose. Preparing the store's statements against the file
 * would also catch a dropped column, but it would equally catch a runtime whose
 * SQLite lacks a function the statements use — and a fresh file fails that
 * identically, forever. Comparing shapes cannot see that failure, which is
 * exactly the property wanted.
 */

/** One column as `PRAGMA table_info` describes it, minus its position. */
type ColumnShape = string;

interface TableShape {
  readonly columns: ReadonlyMap<string, ColumnShape>;
}

export interface SchemaSnapshot {
  readonly tables: ReadonlyMap<string, TableShape>;
  readonly indexes: ReadonlySet<string>;
  /**
   * Triggers and views, counted rather than described. This build's migrations
   * create a known number of them; one more is somebody else's.
   */
  readonly foreignObjectCount: number;
}

/** What was found, and for objects this build owns, which one. */
export interface SchemaFaultReport {
  readonly fault: SchemaFault;
  /**
   * `table`, `table.column` or an index name — always one of ours, never the
   * name of a foreign object, which a user could have chosen.
   */
  readonly key?: string;
}

/** A table whose columns were not inspected; only that it exists is known. */
const UNINSPECTED: TableShape = { columns: new Map() };

/**
 * Column shapes for one table, or a failure that names only the table.
 *
 * `pragma_table_info` connects a virtual table before describing it, and a
 * module this runtime does not have fails that with the module's name in the
 * message — a name whoever created the table chose. The failure is rethrown
 * under this package's own wording so that what reaches telemetry is the table
 * this build asked about, which is one of its own. Corruption is passed through
 * untouched, because the open recovers from it by result code.
 */
function readTableShape(driver: SqliteDriver, table: string): TableShape {
  const columns = new Map<string, ColumnShape>();
  try {
    // The table-valued form takes a bound parameter; `PRAGMA table_info(name)`
    // would need the name spliced into SQL text, and the name is whatever the
    // file says it is.
    for (const row of driver.all(
      `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY cid`,
      [table]
    )) {
      columns.set(
        readText(row, 'name'),
        [
          readText(row, 'type'),
          readInt(row, 'notnull'),
          readOptionalText(row, 'dflt_value') ?? '',
          readInt(row, 'pk'),
        ].join('\u0000')
      );
    }
  } catch (cause) {
    if (isCorruptDatabaseError(cause)) throw cause;
    throw new MetaError('Session index table could not be inspected', {
      source: 'session-index',
      key: table,
      cause,
    });
  }
  return { columns };
}

/**
 * The shape of an open database, as far as this package's statements care.
 *
 * Columns are read only for the tables named in `inspect`; every other table is
 * recorded as present and nothing more. Without the argument every table is
 * inspected, which is right for the reference database this package built
 * itself and wrong for a file on disk: a table this build never created is
 * somebody else's, its columns decide nothing here, and describing it can fail
 * in that somebody's words (see {@link readTableShape}).
 */
export function readSchemaSnapshot(
  driver: SqliteDriver,
  inspect?: ReadonlySet<string>
): SchemaSnapshot {
  const tables = new Map<string, TableShape>();
  const indexes = new Set<string>();
  let foreignObjectCount = 0;
  // SQLite's own bookkeeping (`sqlite_sequence`, autoindexes) is excluded: it
  // follows from the schema rather than describing it.
  for (const row of driver.all(
    `SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name`
  )) {
    const type = readText(row, 'type');
    const name = readText(row, 'name');
    if (type === 'table') {
      tables.set(
        name,
        inspect === undefined || inspect.has(name)
          ? readTableShape(driver, name)
          : UNINSPECTED
      );
    } else if (type === 'index') indexes.add(name);
    else foreignObjectCount += 1;
  }
  return { tables, indexes, foreignObjectCount };
}

/**
 * The first difference that would make this build's statements fail, or
 * undefined when the file has everything they need.
 *
 * Only what `expected` contains is required; extra tables and indexes are
 * tolerated, because a file a newer build has migrated has them and an older
 * binary must keep opening it (see `assertLedgerCompatible`). Triggers and
 * views beyond the ones this build's migrations create are the exception —
 * unless the ledger says the file is ahead, in which case a newer build might
 * have added one, and this one cannot tell. A file that is ahead is also
 * allowed to declare a column differently, since SQLite only redeclares a
 * column by recreating the table and a newer build may have done exactly
 * that; what it may not do is drop a
 * table, column or index this build's statements name, because those
 * statements would fail on every call.
 */
export function schemaFaultOf(
  actual: SchemaSnapshot,
  expected: SchemaSnapshot,
  options: { ledgerAhead: boolean }
): SchemaFaultReport | undefined {
  for (const [table, shape] of expected.tables) {
    const found = actual.tables.get(table);
    if (found === undefined) {
      return { fault: SchemaFault.MissingTable, key: table };
    }
    for (const [column, declared] of shape.columns) {
      const present = found.columns.get(column);
      if (present === undefined) {
        return { fault: SchemaFault.MissingColumn, key: `${table}.${column}` };
      }
      if (present !== declared && !options.ledgerAhead) {
        return { fault: SchemaFault.ColumnChanged, key: `${table}.${column}` };
      }
    }
  }
  for (const index of expected.indexes) {
    if (!actual.indexes.has(index)) {
      return { fault: SchemaFault.MissingIndex, key: index };
    }
  }
  if (
    !options.ledgerAhead &&
    actual.foreignObjectCount > expected.foreignObjectCount
  ) {
    return { fault: SchemaFault.ForeignObject };
  }
  return undefined;
}

async function buildReferenceSchema(
  migrations: readonly Migration[]
): Promise<SchemaSnapshot> {
  const driver = await openSqliteDriver(':memory:');
  try {
    driver.exec(LEDGER_SQL);
    for (const migration of migrations) {
      driver.exec(migration.sql);
    }
    return readSchemaSnapshot(driver);
  } finally {
    driver.close();
  }
}

const referenceSchemas = new Map<
  readonly Migration[],
  Promise<SchemaSnapshot>
>();

/**
 * The shape a fresh database has after these migrations, computed once per
 * process by running them against an in-memory database.
 *
 * Derived rather than declared, so a new migration changes what is expected
 * without anyone having to remember a second list. Runs the SQL directly
 * instead of through `applyMigrations`, whose per-migration log line is how
 * real migrations are counted in telemetry.
 */
export function referenceSchema(
  migrations: readonly Migration[]
): Promise<SchemaSnapshot> {
  let snapshot = referenceSchemas.get(migrations);
  if (snapshot === undefined) {
    snapshot = buildReferenceSchema(migrations);
    referenceSchemas.set(migrations, snapshot);
    // A failure here is the runtime's (no memory, no binding), not the file's;
    // memoizing it would make every later open in the process fail for it.
    snapshot.catch(() => referenceSchemas.delete(migrations));
  }
  return snapshot;
}
