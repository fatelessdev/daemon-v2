import { MetaError } from '@factory/logging/errors';

import type { SqlRow, SqlValue } from './types';

/**
 * Column readers. The driver returns loosely typed rows on purpose: a query
 * that selects the wrong column, or a schema that drifted, should fail at the
 * read naming the column rather than producing `undefined` three layers later.
 * Readers are added here as the queries that need them land.
 */

function describe(value: SqlValue | undefined): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  return typeof value;
}

/** An INTEGER column, or a REAL one: both read as a number. */
export function readInt(row: SqlRow, column: string): number {
  const value = row[column];
  if (typeof value === 'number') return value;
  // node:sqlite returns INTEGER as a bigint once it exceeds 2^31.
  if (typeof value === 'bigint') return Number(value);
  throw new MetaError('Expected integer column', {
    key: column,
    type: describe(value),
  });
}

export function readText(row: SqlRow, column: string): string {
  const value = row[column];
  if (typeof value === 'string') return value;
  throw new MetaError('Expected text column', {
    key: column,
    type: describe(value),
  });
}

/**
 * A BLOB column as the driver returned it, for a caller that copies out of it
 * at once. `bun:sqlite` returns a `Uint8Array` and `node:sqlite` a
 * `Uint8Array` subclass. A SQLite binding may create the view in another JS
 * realm, where `instanceof Uint8Array` is false, so both the native view and
 * its byte-array tag are checked instead.
 */
export function readBlobView(row: SqlRow, column: string): Uint8Array {
  const value = row[column];
  if (
    ArrayBuffer.isView(value) &&
    Object.prototype.toString.call(value) === '[object Uint8Array]'
  ) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new MetaError('Expected blob column', {
    key: column,
    type: describe(value),
  });
}

/** A BLOB column, copied so the caller cannot mutate driver memory. */
export function readBlob(row: SqlRow, column: string): Uint8Array {
  return Uint8Array.from(readBlobView(row, column));
}

/**
 * `undefined` for a NULL column, the value otherwise.
 *
 * Separate from {@link readText} rather than folded into it, because a column
 * whose NULL is meaningful and one whose NULL is a schema drift need opposite
 * answers, and only the caller knows which it is reading.
 */
export function readOptionalText(
  row: SqlRow,
  column: string
): string | undefined {
  return row[column] === null ? undefined : readText(row, column);
}

/** See {@link readOptionalText}. */
export function readOptionalInt(
  row: SqlRow,
  column: string
): number | undefined {
  return row[column] === null ? undefined : readInt(row, column);
}

/**
 * SQLite has no boolean type, so these are INTEGER columns holding 0 or 1.
 * Anything else means the column was written by something that did not know
 * that, which is a bug worth naming rather than coercing. Also the reader for
 * a boolean expression a query selects.
 */
export function readBool(row: SqlRow, column: string): boolean {
  const value = readInt(row, column);
  if (value === 0 || value === 1) return value === 1;
  throw new MetaError('Expected a boolean column to hold 0 or 1', {
    key: column,
    count: value,
  });
}

/**
 * The tri-state form: `undefined` for NULL, which for
 * `has_user_visible_messages` means undetermined rather than absent and is why
 * that column is nullable at all.
 */
export function readOptionalBool(
  row: SqlRow,
  column: string
): boolean | undefined {
  return row[column] === null ? undefined : readBool(row, column);
}
