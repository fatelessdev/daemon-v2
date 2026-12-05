import { stat } from 'node:fs/promises';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  getErrorCode,
  isMissingPathError,
} from '@factory/utils/errors/errorCode';
import { isRecord } from '@factory/utils/json';

import {
  acquireFileLock,
  FileLockTimeoutError,
  readFileLockOwner,
  releaseFileLock,
} from '../../../file-lock/src';
import {
  isMissingFileError,
  readRegularFileBytesSync,
} from '../../../json-store/src';
import {
  CloudRecordSkipReason,
  CloudRecordState,
  RecordOutcomeKind,
} from '../enums';
import { parseSessionKey } from '../ids';
import {
  ENTRIES_PER_TURN,
  HELD_LEDGER_IDLE_MS,
  MAX_SIGHTINGS,
  STATE_FILE_VERSION,
} from './constants';
import { StateUnwritableCause } from './enums';
import { StateUnwritable } from './errors';
import { ledgerPath } from './paths';
import { LedgerFileSchema, unreadLedgerEntriesOf } from './schema';
import {
  nextTurn,
  readStateFile,
  readStateFileBytes,
  readStateFileForUpdate,
  writeStateFileParts,
} from './state-file';

import type {
  ImporterHost,
  LedgerCloudRecord,
  LedgerEntry,
  LedgerView,
  OwedDeletion,
  RecordOutcome,
  SessionKey,
  Sighting,
} from '../types';
import type { LedgerFile, LedgerScope } from './types';

function emptyLedger(scope: LedgerScope): LedgerFile {
  return {
    version: STATE_FILE_VERSION,
    scope:
      scope.organizationId === undefined
        ? { userId: scope.userId }
        : { userId: scope.userId, organizationId: scope.organizationId },
    entries: {},
  };
}

/** A ledger whose recorded scope is not the one asked for is never used or written. */
function assertScope(file: LedgerFile, scope: LedgerScope): void {
  if (
    file.scope.userId !== scope.userId ||
    file.scope.organizationId !== scope.organizationId
  ) {
    throw new StateUnwritable(StateUnwritableCause.ScopeMismatch);
  }
}

/**
 * A ledger this process read or wrote, by path: the bytes its file held
 * then, and the ledger they parse to, frozen so that a change always goes
 * through a new entry. A load or a mutation that finds the file holding the
 * same bytes uses it instead of parsing the file again. It is let go once
 * unused for `HELD_LEDGER_IDLE_MS`.
 */
interface HeldLedger {
  bytes: Buffer;
  file: LedgerFile;
  release: NodeJS.Timeout;
}

const heldLedgers = new Map<string, HeldLedger>();

function freezeDeep(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return;
  }
  Object.freeze(value);
  for (const child of Object.values(value)) freezeDeep(child);
}

function useHeld(held: HeldLedger): LedgerFile {
  held.release.refresh();
  return held.file;
}

/** Holds `file` as what `bytes`, the ledger file at `path`, parse to. */
function hold(path: string, bytes: Buffer, file: LedgerFile): void {
  freezeDeep(file);
  clearTimeout(heldLedgers.get(path)?.release);
  const release = setTimeout(
    () => heldLedgers.delete(path),
    HELD_LEDGER_IDLE_MS
  );
  release.unref();
  heldLedgers.set(path, { bytes, file, release });
}

function letGo(path: string): void {
  clearTimeout(heldLedgers.get(path)?.release);
  heldLedgers.delete(path);
}

/** The ledger file's bytes, or null when it is absent; under its lock only. */
function ledgerBytesSync(path: string): Buffer | null {
  try {
    return readRegularFileBytesSync(path);
  } catch (error) {
    if (isMissingFileError(error, path)) return null;
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      cause: error,
    });
  }
}

/**
 * The ledger as its file holds it, read as `readStateFileForUpdate` reads
 * it, for a mutation under the ledger's lock, with the file's bytes (null
 * when it is absent): the held ledger while the file still holds the same
 * bytes.
 */
function ledgerForUpdate(
  path: string,
  scope: LedgerScope
): { file: LedgerFile; bytes: Buffer | null } {
  const bytes = ledgerBytesSync(path);
  const held = heldLedgers.get(path);
  if (bytes !== null && held?.bytes.equals(bytes)) {
    return { file: useHeld(held), bytes };
  }
  const read = readStateFileForUpdate(path, LedgerFileSchema);
  if (read.kind === 'newer') {
    throw new StateUnwritable(StateUnwritableCause.NewerVersion);
  }
  if (read.kind === 'absent') {
    letGo(path);
    return { file: emptyLedger(scope), bytes: null };
  }
  if (bytes !== null) hold(path, bytes, read.value);
  return { file: read.value, bytes };
}

/**
 * Whether `after` serializes to other JSON than `before`, when `after` is a
 * copy of `before` whose changed entries are new objects.
 */
function ledgerChanged(before: LedgerFile, after: LedgerFile): boolean {
  const { entries: was, ...beforeRest } = before;
  const { entries: now, ...afterRest } = after;
  if (JSON.stringify(beforeRest) !== JSON.stringify(afterRest)) return true;
  const entries = Object.entries(now);
  const entriesBefore = Object.entries(was);
  if (entries.length !== entriesBefore.length) return true;
  for (const [index, [key, entry]] of entries.entries()) {
    const previous = entriesBefore[index];
    if (previous?.[0] !== key) return true;
    if (
      previous[1] !== entry &&
      JSON.stringify(previous[1]) !== JSON.stringify(entry)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The ledger of one user and organisation. A missing ledger is empty. A
 * ledger from a newer Factory, or one that cannot be read together with its
 * backup, throws `StateUnwritable`: the importer never starts over with an
 * empty ledger. The ledger is frozen.
 */
export async function loadLedger(
  host: ImporterHost,
  scope: LedgerScope
): Promise<LedgerFile> {
  const path = ledgerPath(host, scope);
  const held = heldLedgers.get(path);
  if (held) {
    const now = await readStateFileBytes(path).catch((error: unknown) => {
      // The full read below reads the backup or reports why it cannot.
      if (error instanceof StateUnwritable) return undefined;
      throw error;
    });
    if (now?.bytes.equals(held.bytes)) {
      assertScope(held.file, scope);
      return useHeld(held);
    }
  }
  const read = readStateFile(path, LedgerFileSchema);
  if (read.kind === 'newer') {
    throw new StateUnwritable(StateUnwritableCause.NewerVersion);
  }
  const file = read.kind === 'absent' ? emptyLedger(scope) : read.value;
  assertScope(file, scope);
  freezeDeep(file);
  return file;
}

/**
 * The ledger file's inode, size and modification time. Every write replaces
 * the file by a rename, so a write changes the stamp. Undefined when the
 * file is missing or cannot be checked.
 */
export async function ledgerFileStamp(
  host: ImporterHost,
  scope: LedgerScope
): Promise<string | undefined> {
  try {
    const stats = await stat(ledgerPath(host, scope), { bigint: true });
    return `${stats.ino}:${stats.size}:${stats.mtimeNs}`;
  } catch (error) {
    if (!isMissingPathError(error)) {
      logWarn('[ExternalImport] Ledger file could not be checked', {
        reason: getErrorCode(error) ?? 'unknown',
      });
    }
    return undefined;
  }
}

/**
 * Whether the ledger holds `key` in an entry this build cannot read, such as
 * one a newer importer wrote. Such an entry is in no view, is written back
 * as it was read, and a mutation that sets its key is refused.
 */
export function isUnreadLedgerKey(file: LedgerFile, key: string): boolean {
  return Object.hasOwn(unreadLedgerEntriesOf(file), key);
}

/** The ledger as it is written: its entries with the unread ones put back. */
function ledgerToDisk(file: LedgerFile): object {
  const unread = unreadLedgerEntriesOf(file);
  const keys = Object.keys(unread);
  if (keys.length === 0) return file;
  if (keys.some((key) => Object.hasOwn(file.entries, key))) {
    throw new StateUnwritable(StateUnwritableCause.UnreadEntry);
  }
  return { ...file, entries: { ...file.entries, ...unread } };
}

/**
 * The ledger as written: compact JSON, as `JSON.stringify` gives it, in
 * parts of `ENTRIES_PER_TURN` entries with a turn of the event loop
 * between two, so a ledger of many thousand sessions never holds it.
 */
async function ledgerParts(value: object): Promise<Buffer[]> {
  const parts: Buffer[] = [];
  let part = '{';
  let fields = 0;
  for (const [key, field] of Object.entries(value)) {
    const head = `${fields === 0 ? '' : ','}${JSON.stringify(key)}:`;
    if (key !== 'entries' || !isRecord(field)) {
      const json: string | undefined = JSON.stringify(field);
      if (json === undefined) continue;
      part += head + json;
      fields++;
      continue;
    }
    part += `${head}{`;
    fields++;
    let entries = 0;
    for (const [entryKey, entry] of Object.entries(field)) {
      const json: string | undefined = JSON.stringify(entry);
      if (json === undefined) continue;
      if (entries > 0 && entries % ENTRIES_PER_TURN === 0) {
        parts.push(Buffer.from(part));
        part = '';
        await nextTurn();
      }
      part += `${entries === 0 ? '' : ','}${JSON.stringify(entryKey)}:${json}`;
      entries++;
    }
    part += '}';
  }
  parts.push(Buffer.from(`${part}}`));
  return parts;
}

/**
 * Throws, as `HeldFileLock.assertHeld` does, when the ledger's lock is no
 * longer the one `token` took: another party reclaimed it and may have
 * written since the ledger was read.
 */
async function assertLockHeld(lockPath: string, token: string): Promise<void> {
  if ((await readFileLockOwner(lockPath))?.token === token) return;
  throw new MetaError('File lock was reclaimed while held', {
    reason: 'file_lock_lost',
    path: lockPath,
  });
}

/**
 * Changes the ledger under its lock, on a copy of it as it is inside the
 * lock, and writes it only if `mutate` changed it. The copy's entries are
 * the ledger's own, frozen: `mutate` changes an entry by setting a new one.
 * Returns the ledger as written, without the entries this build cannot
 * read. A change that sets the key of such an entry throws
 * `StateUnwritable` and writes nothing. The lock is the one
 * `mutateJsonFileAtomic` takes, so one process's change is never
 * overwritten by another's older copy. The file it replaces becomes its
 * backup, and the new one is written without holding the event loop.
 */
export async function mutateLedger(
  host: ImporterHost,
  scope: LedgerScope,
  mutate: (file: LedgerFile) => void
): Promise<LedgerFile> {
  const path = ledgerPath(host, scope);
  const lockPath = `${path}.lock`;
  let token: string;
  try {
    token = await acquireFileLock(lockPath);
  } catch (error) {
    if (!(error instanceof FileLockTimeoutError)) throw error;
    throw new StateUnwritable(StateUnwritableCause.LockTimeout, {
      cause: error,
    });
  }
  try {
    const { file: current, bytes } = ledgerForUpdate(path, scope);
    assertScope(current, scope);
    const next: LedgerFile = { ...current, entries: { ...current.entries } };
    mutate(next);
    if (!ledgerChanged(current, next)) return current;
    const parts = await ledgerParts(ledgerToDisk(next));
    await assertLockHeld(lockPath, token);
    try {
      await writeStateFileParts(
        path,
        parts,
        bytes === null ? {} : { backup: bytes }
      );
    } catch (error) {
      letGo(path);
      throw error;
    }
    hold(path, Buffer.concat(parts), next);
    return next;
  } finally {
    await releaseFileLock(lockPath, token).catch((error: unknown) => {
      logWarn('[ExternalImport] Ledger lock was not released', {
        reason: getErrorCode(error) ?? 'unknown',
      });
    });
  }
}

function pushTo(
  index: Map<string, { key: SessionKey; entry: LedgerEntry }[]>,
  value: string | undefined,
  hit: { key: SessionKey; entry: LedgerEntry }
): void {
  if (value === undefined) return;
  const list = index.get(value);
  if (list) list.push(hit);
  else index.set(value, [hit]);
}

/** Lookups into one ledger; the indexes are built once. */
export function createLedgerView(file: LedgerFile): LedgerView {
  const byAlias = new Map<string, { key: SessionKey; entry: LedgerEntry }>();
  const byFirstKey = new Map<
    string,
    { key: SessionKey; entry: LedgerEntry }[]
  >();
  const byFirstUserMessage = new Map<
    string,
    { key: SessionKey; entry: LedgerEntry }[]
  >();
  const entries = new Map<SessionKey, LedgerEntry>();
  for (const [raw, entry] of Object.entries(file.entries)) {
    const parsed = parseSessionKey(raw);
    if (parsed === undefined) continue;
    const { key, source } = parsed;
    entries.set(key, entry);
    const hit = { key, entry };
    for (const alias of entry.aliases ?? []) {
      const aliasKey = `${source}:${alias}`;
      if (!byAlias.has(aliasKey)) byAlias.set(aliasKey, hit);
    }
    pushTo(byFirstKey, entry.firstKeySha256, hit);
    pushTo(byFirstUserMessage, entry.firstUserMessageSha256, hit);
  }
  return {
    get: (key) => entries.get(key),
    findByAlias: (source, sourceSessionId) =>
      byAlias.get(`${source}:${sourceSessionId}`),
    findByFirstKeySha256: (sha256) => byFirstKey.get(sha256) ?? [],
    findByFirstUserMessageSha256: (sha256) =>
      byFirstUserMessage.get(sha256) ?? [],
  };
}

/**
 * The entry with `sighting` recorded. A sighting of a place already listed
 * (same root and path) replaces it; the newest `MAX_SIGHTINGS` are kept.
 */
export function addSighting(
  entry: LedgerEntry,
  sighting: Sighting
): LedgerEntry {
  const others = entry.sightings.filter(
    (seen) => seen.root !== sighting.root || seen.path !== sighting.path
  );
  const sightings = [...others, sighting]
    .sort((a, b) => b.seenAtMs - a.seenAtMs)
    .slice(0, MAX_SIGHTINGS);
  return { ...entry, sightings };
}

/**
 * The deletions an entry written again under `factorySessionId` owes: the
 * ones it already owed, and its own record's when that deletion was still
 * owed and the session moved to a fresh id.
 */
export function owedDeletionsAfter(
  existing: LedgerEntry | undefined,
  factorySessionId: string
): OwedDeletion[] {
  const owed = [...(existing?.owedDeletions ?? [])];
  const record = existing?.cloudRecord;
  if (
    existing !== undefined &&
    existing.factorySessionId !== factorySessionId &&
    record?.state === CloudRecordState.DeletePending
  ) {
    owed.push({
      factorySessionId: existing.factorySessionId,
      attempts: record.attempts,
      ...(record.lastAttemptAtMs === undefined
        ? {}
        : { lastAttemptAtMs: record.lastAttemptAtMs }),
    });
  }
  return owed;
}

function refusalReason(
  record: LedgerCloudRecord,
  outcome: RecordOutcome
): CloudRecordSkipReason {
  if (outcome.httpStatus !== 404) return CloudRecordSkipReason.Refused;
  return record.reviveDeleted === true
    ? CloudRecordSkipReason.RevivalRefused
    : CloudRecordSkipReason.RemovedOnWeb;
}

/**
 * A pending cloud record after the server answered its registration. A
 * refusal is final until a run writes the pair again, so a record deleted on
 * the web is never brought back by a retry. A registration still queued, and
 * a skip without a reason (the gate was off), stay pending and are sent later.
 */
export function cloudRecordAfter(
  record: LedgerCloudRecord,
  outcome: RecordOutcome,
  nowMs: number
): LedgerCloudRecord {
  const sent = { attempts: record.attempts + 1, lastAttemptAtMs: nowMs };
  switch (outcome.outcome) {
    case RecordOutcomeKind.Landed:
      return { state: CloudRecordState.Registered, ...sent };
    case RecordOutcomeKind.Refused:
      return {
        state: CloudRecordState.Skipped,
        reason: refusalReason(record, outcome),
        ...(outcome.httpStatus === undefined
          ? {}
          : { httpStatus: outcome.httpStatus }),
        ...sent,
      };
    case RecordOutcomeKind.Skipped:
      if (outcome.skipReason === undefined) return record;
      return {
        state: CloudRecordState.Skipped,
        reason: outcome.skipReason,
        attempts: record.attempts,
        lastAttemptAtMs: nowMs,
      };
    default:
      return { ...record, ...sent };
  }
}
