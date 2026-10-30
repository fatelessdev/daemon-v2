import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

import { logInfo, logWarn, logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorKind } from '@factory/utils/errors';

import {
  AUTO_VACUUM_INCREMENTAL,
  AUTO_VACUUM_PRAGMA,
  MIN_SQLITE_VERSION,
  OPEN_PRAGMAS,
  OPPORTUNISTIC_BUSY_TIMEOUT_MS,
  QUARANTINE_DIR,
  QUARANTINE_KEEP,
  SQLITE_SIDECAR_SUFFIXES,
} from './constants';
import {
  DatabaseFailure,
  QuarantineOperation,
  QuarantineOutcome,
  SqliteLibrary,
  WalCheckpointMode,
} from './enums';

import type {
  BuiltinModuleLoader,
  BunSqliteModule,
  NodeSqliteModule,
  SqliteDatabase,
  SqliteDriver,
  SqliteStatement,
} from './types';

/**
 * The one place in this package allowed to construct a SQLite connection.
 *
 * A connection opened anywhere else would miss the pragmas below, and the
 * resulting database is wrong in ways that only show up under contention —
 * a missing `busy_timeout` turns a concurrent write into an error, a missing
 * `journal_mode` leaves readers blocking behind the writer. So the discipline
 * is: nothing outside this file imports a SQLite module, and pragmas live in
 * `OPEN_PRAGMAS` rather than at a call site. The ESLint ban in
 * `packages/runtime/.eslintrc.js` enforces the first half.
 */

function isNodeSqliteModule(loaded: unknown): loaded is NodeSqliteModule {
  return (
    typeof loaded === 'object' &&
    loaded !== null &&
    'DatabaseSync' in loaded &&
    typeof loaded.DatabaseSync === 'function'
  );
}

function isBunSqliteModule(loaded: unknown): loaded is BunSqliteModule {
  return (
    typeof loaded === 'object' &&
    loaded !== null &&
    'Database' in loaded &&
    typeof loaded.Database === 'function'
  );
}

function hasBuiltinModuleLoader(value: unknown): value is BuiltinModuleLoader {
  return (
    typeof value === 'object' &&
    value !== null &&
    'getBuiltinModule' in value &&
    typeof value.getBuiltinModule === 'function'
  );
}

/** True when running under Bun, which ships its own SQLite binding. */
function isBunRuntime(): boolean {
  return 'Bun' in globalThis;
}

/** The closed pair this package knows how to open; see {@link openDatabase}. */
type SqliteModuleId = 'node:sqlite' | 'bun:sqlite';

async function loadSqliteModule(moduleId: SqliteModuleId): Promise<unknown> {
  if (moduleId === 'node:sqlite') {
    // `sqlite` is absent from `module.builtinModules` while it is experimental,
    // so bundlers strip the `node:` prefix and then fail to resolve a bare
    // `sqlite` specifier. Going through the process handle skips the module
    // graph entirely, which is what makes this work under vitest.
    const proc: unknown = process;
    if (hasBuiltinModuleLoader(proc)) {
      const builtin = proc.getBuiltinModule(moduleId);
      if (builtin !== undefined && builtin !== null) {
        return builtin;
      }
    }
  }
  // A non-literal specifier also keeps TypeScript from trying to resolve
  // `bun:sqlite`, which has no types under this package's node-typed tsconfig.
  return import(/* @vite-ignore */ moduleId);
}

/**
 * Where the SQLite library the CLI ships lives, or undefined to take the
 * runtime's. Supplied by the host process; this package cannot know how a
 * given binary embeds its assets. Read exactly once, at the first open.
 */
let resolveSqliteLibrary: (() => string | undefined) | undefined;

/** The outcome of the one pin attempt this process makes. */
let sqliteLibrary: SqliteLibrary | undefined;

/**
 * Tell the index which SQLite library to load instead of the runtime's default.
 *
 * `resolve` is not called here. It runs inside the first open, in the only
 * window where `bun:sqlite` still accepts a library path: after the module is
 * loaded and before the first `Database` is constructed. Nothing about the
 * library — not even whether it exists on disk — is touched at registration,
 * so calling this at process startup costs a function reference and no I/O.
 *
 * Under runtimes other than Bun the resolver is never consulted; `node:sqlite`
 * has no equivalent seam.
 */
export function configureSqliteLibrary(
  resolve: () => string | undefined
): void {
  resolveSqliteLibrary = resolve;
}

/**
 * The library `bun:sqlite` loads on macOS when nothing else is chosen, by the
 * name it resolves itself. Selecting it again is how a failed pin is undone:
 * Bun records a custom path before loading it and, when the load fails, clears
 * only the handle — so every later `Database` retries the path that just
 * failed. Setting the runtime's own name back is what actually falls back.
 * A no-op where Bun links SQLite statically.
 */
const RUNTIME_SQLITE_LIBRARY = 'libsqlite3.dylib';

/**
 * Pin `bun:sqlite` to the configured library, once per process.
 *
 * `setCustomSQLite` is process-global: it is honoured only before the first
 * `Database` exists, and the library it loads is the one every later
 * connection uses. So this runs before the first construction and remembers
 * the outcome rather than repeating it. A resolver that returns nothing or
 * throws, or a pin that throws (the path does not load, or another consumer of
 * `bun:sqlite` constructed a database first), leaves the runtime's library in
 * place — the index worked on that library before there was a pin, and the
 * version check at open is what makes the fallback visible.
 *
 * Nothing about the failure is logged beyond that it happened: a loader error
 * names the path it could not load, and the path is under the user's home.
 */
function pinSqliteLibrary(module: BunSqliteModule): void {
  if (sqliteLibrary !== undefined) return;
  let libraryPath: string | undefined;
  try {
    libraryPath = resolveSqliteLibrary?.();
    if (libraryPath === undefined) {
      sqliteLibrary = SqliteLibrary.Runtime;
      return;
    }
    module.Database.setCustomSQLite(libraryPath);
    sqliteLibrary = SqliteLibrary.Bundled;
  } catch (error) {
    sqliteLibrary = SqliteLibrary.Runtime;
    logWarnOnce(
      'session-index-sqlite-pin',
      'Could not pin the session index to the bundled SQLite library',
      {
        source: 'session-index',
        state: libraryPath === undefined ? 'resolver-failed' : 'load-failed',
        reason: getErrorKind(error),
      }
    );
    if (libraryPath === undefined) return;
    try {
      module.Database.setCustomSQLite(RUNTIME_SQLITE_LIBRARY);
    } catch (restoreError) {
      // Both libraries refused to load; the open that follows will fail on its
      // own terms and be classified there.
      logWarnOnce(
        'session-index-sqlite-restore',
        'Could not select the runtime SQLite library after a failed pin',
        { source: 'session-index', reason: getErrorKind(restoreError) }
      );
    }
  }
}

async function openDatabase(
  filePath: string,
  snapshot: boolean
): Promise<SqliteDatabase> {
  const moduleId: SqliteModuleId = isBunRuntime()
    ? 'bun:sqlite'
    : 'node:sqlite';
  const loaded = await loadSqliteModule(moduleId);
  const snapshotUri = `${pathToFileURL(filePath).href}?immutable=1`;

  if (isBunSqliteModule(loaded)) {
    pinSqliteLibrary(loaded);
    const { SQLITE_OPEN_READONLY, SQLITE_OPEN_URI } = loaded.constants;
    // Two distinct flag bits, so their sum is their union.
    return snapshot
      ? new loaded.Database(snapshotUri, SQLITE_OPEN_READONLY + SQLITE_OPEN_URI)
      : new loaded.Database(filePath);
  }
  if (isNodeSqliteModule(loaded)) {
    sqliteLibrary ??= SqliteLibrary.Runtime;
    return snapshot
      ? new loaded.DatabaseSync(snapshotUri, { readOnly: true })
      : new loaded.DatabaseSync(filePath);
  }
  throw new MetaError('SQLite module missing a database constructor', {
    source: 'session-index',
    key: moduleId,
  });
}

/**
 * `sqlite_version()` as SQLite's own integer encoding, `3.51.3` → `3051003`,
 * or undefined when the string is not a dotted version at all.
 */
export function sqliteVersionNumber(version: string): number | undefined {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(version.trim());
  if (match === null) return undefined;
  const [, major, minor, patch = '0'] = match;
  return Number(major) * 1_000_000 + Number(minor) * 1_000 + Number(patch);
}

const MIN_SQLITE_VERSION_NUMBER = sqliteVersionNumber(MIN_SQLITE_VERSION);

/**
 * Report which SQLite a fresh connection is actually running on.
 *
 * One `SELECT sqlite_version()` per open, on a connection that is about to run
 * migrations anyway. Below {@link MIN_SQLITE_VERSION} it warns rather than
 * fails, for the reason given on the constant; the info line is the fleet-wide
 * record of the version and of whether the pin took. Carried on the generic
 * `version` and `state` fields: `LogMetadata` is a closed schema, and neither
 * value is a query dimension anything outside this package needs.
 *
 * Bun only. `node:sqlite` is reached from tests alone, has no seam through
 * which a library could be supplied, and Node's bundled version is nobody's
 * decision here; reporting it would be noise that no one can act on.
 */
function reportSqliteVersion(prepared: (sql: string) => SqliteStatement): void {
  if (!isBunRuntime()) return;
  const row: unknown = prepared('SELECT sqlite_version() AS version').get();
  const version =
    typeof row === 'object' &&
    row !== null &&
    'version' in row &&
    typeof row.version === 'string'
      ? row.version
      : 'unknown';
  const metadata = {
    version,
    state: sqliteLibrary ?? SqliteLibrary.Runtime,
  };
  const number = sqliteVersionNumber(version);
  if (
    number === undefined ||
    MIN_SQLITE_VERSION_NUMBER === undefined ||
    number < MIN_SQLITE_VERSION_NUMBER
  ) {
    logWarnOnce(
      'session-index-sqlite-version',
      'Session index SQLite version is below the minimum',
      metadata
    );
    return;
  }
  logInfo('[SessionIndex] opened', metadata);
}

/**
 * `SQLITE_CORRUPT` with its extended forms, and `SQLITE_NOTADB`: the codes
 * that mean "unusable". The extended forms are what a binding reports when it
 * reads the extended code, and an error carrying one under unfamiliar wording
 * would otherwise be classified as unknown and never quarantined.
 */
const CORRUPTION_RESULT_CODES = new Set([
  11, // SQLITE_CORRUPT
  267, // SQLITE_CORRUPT_VTAB
  523, // SQLITE_CORRUPT_SEQUENCE
  779, // SQLITE_CORRUPT_INDEX
  26, // SQLITE_NOTADB
]);

function rawMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function messageOf(error: unknown): string {
  return rawMessageOf(error).toLowerCase();
}

/**
 * SQLite result codes carried beside the message. `node:sqlite` puts one on
 * `errcode` and `bun:sqlite` on `errno`, and neither runtime reliably repeats it
 * in the message, so both are read. Only these fields are matched numerically:
 * looking for a bare `11` in message text would classify any message that
 * happens to quote a line number as corruption.
 */
function resultCodesOf(error: unknown): number[] {
  if (typeof error !== 'object' || error === null) return [];
  const codes: number[] = [];
  for (const key of ['errcode', 'errno']) {
    if (!(key in error)) continue;
    const value: unknown = Reflect.get(error, key);
    if (typeof value === 'number' && Number.isFinite(value)) codes.push(value);
  }
  return codes;
}

/**
 * Whether an open or query failure says the file is not a usable database.
 *
 * Classified on both the message text and the SQLite result code, because
 * neither runtime reliably provides both: the code is authoritative when it is
 * present, and the message is all there is when it is not.
 *
 * Corruption is not hypothetical for a file in this position. Concurrent
 * writers against a WAL database can leave a genuinely malformed page behind,
 * and once that happens every subsequent open of the file fails the same way,
 * so a build with no answer for it leaves the feature permanently dead for that
 * user rather than degraded for one launch.
 */
export function isCorruptDatabaseError(error: unknown): boolean {
  const detail = messageOf(error);
  return (
    detail.includes('database disk image is malformed') ||
    detail.includes('database schema is malformed') ||
    detail.includes('database is corrupt') ||
    detail.includes('file is not a database') ||
    detail.includes('sqlite_corrupt') ||
    detail.includes('sqlite_notadb') ||
    resultCodesOf(error).some((code) => CORRUPTION_RESULT_CODES.has(code))
  );
}

/**
 * `SQLITE_BUSY` and its extended forms, plus `SQLITE_LOCKED`.
 *
 * Read as well as the message because the two are not equally reliable: a
 * binding that reworded its errors would silently stop matching the needles
 * below, and the failure that produces is this design's named worst case — a
 * healthy contended cache discarded as if it were damaged. A code cannot be
 * reworded. `SQLITE_LOCKED` (6) is included deliberately even though it is a
 * lock held within a connection rather than by a peer: the cost of reading it as
 * contention is one skipped recovery and a retry next launch, and the cost of
 * reading it as damage is a database moved out from under its owner.
 */
const CONTENTION_RESULT_CODES = new Set([
  5, // SQLITE_BUSY
  6, // SQLITE_LOCKED
  261, // SQLITE_BUSY_RECOVERY
  517, // SQLITE_BUSY_SNAPSHOT
  773, // SQLITE_BUSY_TIMEOUT
]);

/**
 * Whether the failure is another process holding the write lock.
 *
 * Kept apart from corruption on purpose, and this is the easiest part of the
 * recovery path to get wrong. "Another process is writing, try again" and "this
 * database is broken, replace it" are opposite instructions, and applying the
 * second one to a busy file takes a perfectly good database out of service. The CLI and the
 * daemon can both hold this index open, so we do reach this branch.
 */
export function isBusyDatabaseError(error: unknown): boolean {
  const detail = messageOf(error);
  return (
    detail.includes('database is locked') ||
    detail.includes('database is busy') ||
    // `SQLITE_LOCKED`'s wording, which shares none of the needles above.
    detail.includes('database table is locked') ||
    resultCodesOf(error).some((code) => CONTENTION_RESULT_CODES.has(code))
  );
}

/** The `fs`/libuv codes that mean the path itself refused the operation. */
const PERMISSION_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);
const PATH_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP']);
const DISK_FULL_CODES = new Set(['ENOSPC', 'EDQUOT']);
/**
 * `SQLITE_IOERR_SHMSIZE` is an I/O code, but an open fails with it when there is
 * no room to grow the `-shm` file.
 */
const DISK_FULL_RESULT_CODES = new Set([
  13, // SQLITE_FULL
  4874, // SQLITE_IOERR_SHMSIZE
]);

function systemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  if (!('code' in error)) return undefined;
  const value: unknown = Reflect.get(error, 'code');
  return typeof value === 'string' ? value : undefined;
}

/**
 * An `errno` name (`ENOENT`, `EACCES`, `ENOSPC`) as opposed to one of Node's
 * own error codes (`ERR_SQLITE_ERROR`), which the SQLite bindings also put in
 * `code`. The underscore is the whole distinction. Only the former is worth a
 * field: it names the filesystem condition without naming the file, and the
 * SQLite failure it would otherwise duplicate is already carried numerically.
 */
const ERRNO_NAME = /^E[A-Z]+$/;

function errnoCodeOf(error: unknown): string | undefined {
  const code = systemErrorCode(error);
  return code !== undefined && ERRNO_NAME.test(code) ? code : undefined;
}

/**
 * The single SQLite result code, when one of the two runtimes supplied one.
 *
 * Always loggable, unlike the message, and therefore the only signal left for a
 * failure whose message names a path — see {@link loggableFailureMessage}.
 */
function sqliteResultCode(error: unknown): number | undefined {
  return resultCodesOf(error)[0];
}

/** Long enough for any message SQLite produces; short enough not to become the log line. */
const MAX_LOGGED_MESSAGE_LENGTH = 200;

/**
 * Whether this error's message is one of this package's own fixed strings.
 *
 * `MetaError` takes a fixed message by contract (`docs/error-handling.md`) and
 * carries everything variable in metadata, so its message is vocabulary this
 * repository wrote, not something read from a file. Only the class itself
 * qualifies: subclasses such as `FetchError` build their message from a
 * response, and a caller's own `Error` subclass is bound by no such contract.
 * Subclasses announce themselves two ways — every one in this repository
 * re-sets its own prototype after `super()`, as `MetaError` itself does, and
 * sets its own `name` — and either is enough to be turned away.
 */
function isFixedMessageError(error: unknown): error is MetaError {
  return (
    error instanceof MetaError &&
    Object.getPrototypeOf(error) === MetaError.prototype &&
    error.name === 'MetaError'
  );
}

/**
 * The failure's own message, but only when its author is known to be this
 * package or SQLite.
 *
 * SQLite states a failure in terms of schema objects — `table meta already
 * exists`, `no such table: session_ingest`, `UNIQUE constraint failed:
 * sessions.session_id` — and never echoes a bound value, so its wording is this
 * package's own vocabulary rather than anything a user typed. A result code is
 * the marker only the two bindings set, which makes it the one reliable
 * statement that SQLite produced the string. This package's `MetaError`s are the
 * other author whose wording is known in advance: `Session transcript has no
 * summary`, `Session settings are not valid JSON`, and the rest are literals in
 * this source tree, and without them a refresh that rejects a thousand files
 * reports `reason: unknown` a thousand times and nothing else.
 *
 * Everything else is dropped, and that is the whole reason for the two checks.
 * `databaseFailureMetadata` is also handed the failures those `MetaError`s wrap,
 * and a raw `JSON.parse` failure quotes the line it choked on (`Unexpected token
 * 'o', "not json" is not valid JSON`) — session content, short, and free of any
 * path — so a message-shape test alone would upload it and break the promise
 * that user content stays opaque to the platform. A genuine SQLite failure that
 * arrives without a code loses its message; that is the safe direction to fail.
 *
 * The path check then stays as the second line of defence, for the `fs` failures
 * that do name the file (`ENOENT: ... open '/Users/<name>/...'`). A message
 * containing a separator is dropped whole rather than trimmed, since a truncated
 * path is still a path, and those failures are ones
 * {@link classifyDatabaseFailure} already names (`Path`, `Permission`).
 */
function loggableFailureMessage(error: unknown): string | undefined {
  if (sqliteResultCode(error) === undefined && !isFixedMessageError(error)) {
    return undefined;
  }
  const message = rawMessageOf(error);
  if (message.length > MAX_LOGGED_MESSAGE_LENGTH) return undefined;
  return /[/\\]/.test(message) ? undefined : message;
}

/** The shape every session id this package has ever minted takes. */
const SESSION_ID_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A session id as it may appear in telemetry.
 *
 * Ids reach this package's warnings as `.jsonl` basenames, and a basename is
 * whatever the file was called: the CLI names transcripts by UUID, but a
 * renamed or imported file, or a test fixture, carries a name somebody chose,
 * and that is user-supplied content. A UUID passes through so the report can
 * be matched to its file; anything else is replaced by a short digest that is
 * stable across reports and says nothing about the name.
 */
export function loggableSessionId(sessionId: string): string {
  if (SESSION_ID_UUID.test(sessionId)) return sessionId;
  return `sha256:${createHash('sha256').update(sessionId).digest('hex').slice(0, 16)}`;
}

/** Reduce any failure to one of a closed set of values; see {@link DatabaseFailure}. */
export function classifyDatabaseFailure(error: unknown): DatabaseFailure {
  if (isCorruptDatabaseError(error)) return DatabaseFailure.Corrupt;
  if (isBusyDatabaseError(error)) return DatabaseFailure.Busy;
  if (resultCodesOf(error).some((code) => DISK_FULL_RESULT_CODES.has(code))) {
    return DatabaseFailure.DiskFull;
  }

  const systemCode = systemErrorCode(error);
  if (systemCode !== undefined) {
    if (PERMISSION_CODES.has(systemCode)) return DatabaseFailure.Permission;
    if (PATH_CODES.has(systemCode)) return DatabaseFailure.Path;
    if (DISK_FULL_CODES.has(systemCode)) return DatabaseFailure.DiskFull;
    if (systemCode === 'EIO') return DatabaseFailure.Io;
  }

  const detail = messageOf(error);
  if (
    detail.includes('readonly database') ||
    detail.includes('not authorized')
  ) {
    return DatabaseFailure.Permission;
  }
  if (detail.includes('unable to open database file')) {
    return DatabaseFailure.Path;
  }
  // `SQLITE_FULL`: the device, not the file. Named so that a migration failing
  // for want of space is reported rather than answered by quarantining a
  // database that is fine.
  if (detail.includes('database or disk is full')) {
    return DatabaseFailure.DiskFull;
  }
  if (detail.includes('disk i/o error')) return DatabaseFailure.Io;
  return DatabaseFailure.Unknown;
}

/**
 * The only shape in which a database failure may be logged from this package.
 *
 * Never a path. Both SQLite and `fs` name the file they failed on, that file
 * lives under a Factory home a user can repoint with `FACTORY_HOME_OVERRIDE` and
 * which otherwise carries their account name, and `docs/metrics-logging.md`
 * forbids user-supplied paths in telemetry.
 *
 * The message is carried when SQLite or this package wrote it, because the
 * classification cannot separate the causes that share a reason: `reason:
 * 'unknown'` with `code: 1` is every SQL logic error there is, and `reason:
 * 'unknown'` with no code is every rule a transcript can break during refresh.
 * A field report of either is unactionable without knowing whether it read
 * `table sessions has no column named org_id` or `Session transcript has no
 * summary`. See {@link loggableFailureMessage} for why the message of any other
 * failure is dropped rather than shape-checked.
 *
 * For the failures that are *not* SQLite's, the `errno` name is carried instead:
 * `ENOENT`, `EACCES`, `ENOSPC` say what the filesystem refused without saying
 * which file, and without it a `stat` failure reports `reason: 'unknown'` with
 * nothing else at all. Both fields reuse the shared schema's existing
 * `errorMessage` and `errnoCode` rather than introducing fields of their own,
 * because `factory-telemetry-logs` is near Axiom's hard 1,024-field ceiling and
 * events carrying a new field past it are rejected outright; see
 * `packages/logging/src/metadata/types.ts`.
 */
export function databaseFailureMetadata(error: unknown): {
  source: string;
  reason: DatabaseFailure;
  code?: number;
  errnoCode?: string;
  errorMessage?: string;
  errorName?: string;
  subtype?: string;
  key?: string;
} {
  const code = sqliteResultCode(error);
  const errnoCode = errnoCodeOf(error);
  const errorMessage = loggableFailureMessage(error);
  // A failure none of the three describes (a `TypeError`, a runtime's own
  // error class) would otherwise report `reason: 'unknown'` and nothing else.
  // The class name is bounded and never quotes a path or content.
  const errorName =
    code === undefined &&
    errnoCode === undefined &&
    errorMessage === undefined &&
    error instanceof Error
      ? error.name
      : undefined;
  // A `MetaError` this package threw names what it found: a `SchemaFault` in
  // `state`, a table or column in `key`. Both are this package's own
  // vocabulary and the only part of such a failure a reader can act on. The
  // fault travels as `subtype`, leaving `state` to the caller's own outcome.
  const own = isFixedMessageError(error) ? error.metadata : undefined;
  const subtype = typeof own?.state === 'string' ? own.state : undefined;
  const key = typeof own?.key === 'string' ? own.key : undefined;
  return {
    source: 'session-index',
    reason: classifyDatabaseFailure(error),
    ...(code === undefined ? {} : { code }),
    ...(errnoCode === undefined ? {} : { errnoCode }),
    ...(errorMessage === undefined ? {} : { errorMessage }),
    ...(errorName === undefined ? {} : { errorName }),
    ...(subtype === undefined ? {} : { subtype }),
    ...(key === undefined ? {} : { key }),
  };
}

/**
 * Run housekeeping whose failure must not interrupt the caller — a checkpoint,
 * a marker file, a lease row — and say once per key whether it ran. The
 * caller has already done the work that mattered; what is lost here is disk,
 * a slower next open, or a bookkeeping row, and the log line is how an
 * operator sees it.
 */
export function bestEffort(
  key: string,
  message: string,
  fn: () => void
): boolean {
  try {
    fn();
    return true;
  } catch (error) {
    logWarnOnce(key, message, databaseFailureMetadata(error));
    return false;
  }
}

/**
 * The inode of whatever sits at the path — a file, a directory, a dangling
 * symlink — or undefined when nothing does. `lstat` rather than `stat`, so an
 * obstruction is identified as itself rather than through what it points at.
 */
function inodeAt(filePath: string): number | undefined {
  return fs.lstatSync(filePath, { throwIfNoEntry: false })?.ino;
}

/**
 * Whether SQLite reads this name as a filesystem path. Its in-memory, temporary
 * and URI names mean something else to `fs`: `lstat(':memory:')` inspects the
 * cwd, and it can throw (ESTALE, EACCES) where `throwIfNoEntry` only covers a
 * missing entry.
 */
function isFilesystemDatabase(filePath: string): boolean {
  return (
    filePath !== '' && filePath !== ':memory:' && !filePath.startsWith('file:')
  );
}

/**
 * Keep the newest {@link QUARANTINE_KEEP} folders. Folder names begin with an
 * ISO timestamp, which orders lexically; only folders holding a database
 * count, so an empty folder cannot displace a copy.
 */
function pruneQuarantine(directory: string, baseName: string): void {
  bestEffort(
    'session-index-quarantine-prune-failed',
    'Could not prune older quarantined session index copies',
    () => {
      const folders = fs
        .readdirSync(directory)
        .filter((folder) =>
          fs.existsSync(path.join(directory, folder, baseName))
        )
        .sort()
        .reverse();
      for (const folder of folders.slice(QUARANTINE_KEEP)) {
        fs.rmSync(path.join(directory, folder), {
          recursive: true,
          force: true,
        });
      }
    }
  );
}

/**
 * Move a database this process can no longer use, with its sidecars, into
 * `<dir>/quarantine/<timestamp>-<pid>/` beside it, keeping the newest
 * {@link QUARANTINE_KEEP} such folders. The next open creates a fresh file at
 * the path and the daemon's next refresh fills it.
 *
 * A move and never a delete. The rows are a projection of transcripts still on
 * disk, so nothing is lost either way; what a delete loses is the evidence a
 * diagnosis needs.
 *
 * **Only the file this process opened.** `expectedInode` is what the
 * connection recorded at open. A different inode at the path means a peer has
 * already replaced the file — quarantined it and created a fresh one, most
 * likely — and moving that would take a healthy database away from whoever is
 * using it. An `undefined` expectation is an open that never succeeded, where
 * the inode read just before the attempt stands in.
 *
 * **Sidecars first, then the main file, then the sidecars again.** While the
 * main file is still at the path, a peer opening it finds the same database
 * this process did and creates fresh sidecars for it, which belong to the
 * quarantined inode once the main file moves. Left at the live path they would
 * be picked up by the next fresh database, and the peer's later writes and
 * checkpoints through that shared index would damage it. So after the main
 * file has moved the path is checked once more and any sidecar that appeared
 * goes into the same folder under a `.late` name — but only while the path
 * still has no main file. SQLite creates a database before its sidecars, so a
 * sidecar beside an empty path can only belong to the inode that just left;
 * once a peer has created a fresh database there, the sidecars at the path
 * are that database's live log and index, and moving them would split its
 * WAL-index exactly as the 0.226 swap did. The check is repeated immediately
 * before each rename, which leaves the window between the two calls; a peer
 * would have to create the file and reach `journal_mode = WAL` inside it.
 * Moving the main file first instead would leave the *old* log beside a
 * peer's new empty database, which SQLite replays onto whatever database is
 * at the path. Nothing at the live path is ever unlinked on its own for the
 * same reason.
 *
 * Does not log; {@link quarantineDatabase} does. A filesystem that refuses
 * the rename — Windows while a peer holds the file open — throws, leaving the
 * file where it is for the next attempt, and a folder created for a move that
 * never happened is removed.
 */
export function quarantineDatabaseFiles(
  filePath: string,
  expectedInode: number | undefined,
  preserveAll = false
): QuarantineOutcome {
  const present = inodeAt(filePath);
  if (present === undefined) return QuarantineOutcome.Absent;
  if (expectedInode !== undefined && present !== expectedInode) {
    return QuarantineOutcome.Replaced;
  }

  const directory = path.join(path.dirname(filePath), QUARANTINE_DIR);
  // Colons are not allowed in Windows file names; the pid separates two
  // processes that quarantine in the same millisecond.
  const folder = path.join(
    directory,
    `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`
  );
  const baseName = path.basename(filePath);
  fs.mkdirSync(folder, { recursive: true });
  let moved = 0;
  try {
    for (const suffix of [...SQLITE_SIDECAR_SUFFIXES, '']) {
      const from = `${filePath}${suffix}`;
      if (inodeAt(from) === undefined) continue;
      fs.renameSync(from, path.join(folder, `${baseName}${suffix}`));
      moved += 1;
    }
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      const from = `${filePath}${suffix}`;
      if (inodeAt(from) === undefined) continue;
      if (inodeAt(filePath) !== undefined) break;
      fs.renameSync(from, path.join(folder, `${baseName}${suffix}.late`));
      moved += 1;
    }
  } catch (error) {
    if (moved === 0) fs.rmSync(folder, { recursive: true, force: true });
    throw error;
  }
  // Paid annotation output cannot be reconstructed from a transcript.
  if (!preserveAll) pruneQuarantine(directory, baseName);
  return QuarantineOutcome.Moved;
}

/**
 * Quarantine the database because of `cause`, and write the one log record
 * for it: what the caller found (a `SchemaFault` as `subtype` when this
 * package threw, a result code when SQLite did), which `operation` found it,
 * and the outcome as `state`. A move the filesystem refuses gets its own
 * message, with the `errno` name, and is answered with
 * {@link QuarantineOutcome.Failed} rather than a throw, so the caller decides
 * what a file left in place costs it.
 */
export function quarantineDatabase(
  filePath: string,
  expectedInode: number | undefined,
  cause: unknown,
  operation: QuarantineOperation,
  preserveAll = false
): QuarantineOutcome {
  const found = { ...databaseFailureMetadata(cause), operation };
  try {
    const outcome = quarantineDatabaseFiles(
      filePath,
      expectedInode,
      preserveAll
    );
    logWarn('[SessionIndex] database quarantined', {
      ...found,
      state: outcome,
    });
    return outcome;
  } catch (moveError) {
    const errnoCode = errnoCodeOf(moveError);
    logWarn('[SessionIndex] database quarantine failed', {
      ...found,
      ...(errnoCode === undefined ? {} : { errnoCode }),
      state: QuarantineOutcome.Failed,
    });
    return QuarantineOutcome.Failed;
  }
}

/**
 * Finalize every statement this connection prepared, then close it.
 *
 * `bun:sqlite`'s `Database.close()` is `sqlite3_close_v2`: with any `Statement`
 * still unfinalized it returns success and leaves the connection — its file
 * descriptors, its locks and its shared-memory mapping — open until the last
 * statement is finalized, which for a `Statement` nobody kept a reference to
 * is whenever the garbage collector gets to it. Meanwhile a rename of the file
 * fails on Windows, and a reopen of the same inode by another path in this
 * process shares its WAL-index. `node:sqlite` finalizes on close and is
 * unaffected.
 */
function closeForReal(
  db: SqliteDatabase,
  statements: Map<string, SqliteStatement>
): void {
  for (const statement of statements.values()) statement.finalize?.();
  statements.clear();
  db.close();
}

async function openConfigured(
  filePath: string,
  snapshot = false
): Promise<SqliteDriver> {
  const db = await openDatabase(filePath, snapshot);
  // Immediately after the open, which is what created the file if it was
  // absent. A peer replacing the file in the gap between the two calls would
  // make this connection refuse to quarantine a file it did open, which costs
  // one reopen; the opposite mistake costs a peer its database.
  const inode = isFilesystemDatabase(filePath) ? inodeAt(filePath) : undefined;

  // One prepared statement per distinct SQL text, for the life of the
  // connection. Reusing them saves a parse per call; owning them is what lets
  // `close` finalize every one, and that is the part that is not optional —
  // see {@link closeForReal}. The SQL this package runs is a fixed set of
  // strings, so the map is small and bounded by the source.
  const statements = new Map<string, SqliteStatement>();
  const prepared = (sql: string): SqliteStatement => {
    let statement = statements.get(sql);
    if (statement === undefined) {
      statement = db.prepare(sql);
      statements.set(sql, statement);
    }
    return statement;
  };

  try {
    // Read before set: see `AUTO_VACUUM_PRAGMA` for why asserting the mode on
    // a file already in it would take the writer slot on every open.
    const autoVacuum = prepared('PRAGMA auto_vacuum').get();
    if (Number(autoVacuum?.auto_vacuum) !== AUTO_VACUUM_INCREMENTAL) {
      db.exec(AUTO_VACUUM_PRAGMA);
    }
    for (const pragma of OPEN_PRAGMAS) {
      db.exec(pragma);
    }
    reportSqliteVersion(prepared);
  } catch (error) {
    closeForReal(db, statements);
    throw error;
  }

  let inTransaction = false;

  return {
    exec(sql) {
      db.exec(sql);
    },
    all(sql, params = []) {
      return prepared(sql).all(...params);
    },
    get(sql, params = []) {
      // The two runtimes disagree about "no row": `node:sqlite` returns
      // undefined and `bun:sqlite` returns null. Callers guard with
      // `!== undefined`, so passing the runtime's answer through means the same
      // code is correct under one and throws under the other. Normalizing here
      // keeps that difference from reaching every call site.
      return prepared(sql).get(...params) ?? undefined;
    },
    run(sql, params = []) {
      prepared(sql).run(...params);
    },
    withBusyTimeout(timeoutMs, fn) {
      // Restored to the constant rather than to whatever was read back, so a
      // failed restore cannot strand the connection on the long timeout: the
      // resting value is a property of the connection, not of the caller.
      db.exec(`PRAGMA busy_timeout = ${Math.trunc(timeoutMs)}`);
      try {
        return fn();
      } finally {
        db.exec(`PRAGMA busy_timeout = ${OPPORTUNISTIC_BUSY_TIMEOUT_MS}`);
      }
    },
    checkpoint(mode) {
      db.exec(`PRAGMA wal_checkpoint(${mode})`);
    },
    inode,
    transaction(fn, options = {}) {
      if (inTransaction) {
        throw new MetaError('Nested session-index transaction', {
          source: 'session-index',
        });
      }
      // `BEGIN IMMEDIATE` takes the writer slot and can fail on a peer's;
      // only a `BEGIN` that succeeded leaves anything to roll back or to mark,
      // so the flag is set after it and not before.
      db.exec(options.immediate === true ? 'BEGIN IMMEDIATE' : 'BEGIN');
      inTransaction = true;
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        // SQLITE_FULL, SQLITE_NOMEM, SQLITE_IOERR and SQLITE_INTERRUPT can end
        // the transaction themselves; a ROLLBACK after that throws "no
        // transaction is active" and replaces the error that explains the
        // failure, including the corruption that should trigger quarantine.
        if (db.inTransaction !== false) db.exec('ROLLBACK');
        throw error;
      } finally {
        inTransaction = false;
      }
    },
    close() {
      // The last chance to bound the footprint. `wal_autocheckpoint` is off, so
      // without this the log survives the process, and the next open pays to
      // replay it before it can do anything else. A file whose pages cannot be
      // read cannot be checkpointed, and this is reached from the corruption
      // path; closing the handle still has to happen.
      bestEffort(
        'session-index-checkpoint-on-close',
        'Could not checkpoint the session index write-ahead log on close',
        () => {
          db.exec(`PRAGMA wal_checkpoint(${WalCheckpointMode.Truncate})`);
        }
      );
      closeForReal(db, statements);
    },
  };
}

/**
 * Whether something other than a regular file occupies the path — a
 * directory, a dangling symlink, a socket. `SQLITE_CANTOPEN` on a path that
 * *is* a file, or that does not exist, is a different problem (permissions, a
 * missing parent) and is left for the caller to report.
 */
function isObstructed(filePath: string): boolean {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  return stat !== undefined && !stat.isFile();
}

/**
 * Open the index database, creating the file if absent. Callers own closing it.
 *
 * A file that is not a database, or something that is not a file at all, is
 * quarantined once and the path reopened. Retrying without moving the bytes out
 * of the way would loop, and failing outright would leave every process that
 * touches the file permanently broken. Whatever obstructed the path is moved
 * with the same care as a database would be: it is not ours and cannot be
 * recomputed, so whoever put it there can find it in the quarantine folder.
 */
export async function openSqliteDriver(
  filePath: string,
  preserveQuarantine = false
): Promise<SqliteDriver> {
  const isFilesystem = isFilesystemDatabase(filePath);
  // Read before the attempt, because a failed open records no inode of its
  // own and the quarantine below must still refuse a file a peer swapped in
  // meanwhile.
  const inodeBefore = isFilesystem ? inodeAt(filePath) : undefined;
  try {
    return await openConfigured(filePath);
  } catch (error) {
    const unusable =
      isFilesystem &&
      (isCorruptDatabaseError(error) ||
        (classifyDatabaseFailure(error) === DatabaseFailure.Path &&
          isObstructed(filePath)));
    if (
      unusable &&
      quarantineDatabase(
        filePath,
        inodeBefore,
        error,
        QuarantineOperation.Open,
        preserveQuarantine
      ) !== QuarantineOutcome.Failed
    ) {
      // Awaited rather than returned: this frame is what identifies the
      // failure as having happened during recovery rather than during the
      // initial open.
      return await openConfigured(filePath);
    }
    throw error;
  }
}

/**
 * Open the index read-only from the main file alone (`immutable=1`): no locks,
 * and no `-wal` or `-shm`, which a full disk has no room to create or grow. It
 * misses what is still in the `-wal`. Nothing is quarantined from here.
 */
export function openSqliteSnapshot(filePath: string): Promise<SqliteDriver> {
  return openConfigured(filePath, true);
}

/**
 * Changes whenever any row may have: `data_version` moves on another
 * connection's commit and `total_changes()` on this one's.
 */
export function databaseVersion(driver: SqliteDriver): string {
  const dataVersion = driver.get('PRAGMA data_version')?.data_version;
  const ownChanges = driver.get('SELECT total_changes() AS n')?.n;
  return `${String(dataVersion)}:${String(ownChanges)}`;
}
