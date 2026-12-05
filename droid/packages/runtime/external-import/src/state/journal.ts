import {
  appendFileSync,
  closeSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readSync,
} from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';

import { logWarn } from '@factory/logging';
import { getErrorCode, isDiskFullErrno } from '@factory/utils/errors/errorCode';

import { withFileLock } from '../../../file-lock/src';
import { CloudRecordState, LedgerEntryState } from '../enums';
import { TORN_JOURNAL_LINE } from './constants';
import { StateUnwritableCause } from './enums';
import { StateUnwritable } from './errors';
import { countedSources, isFinalJobState, jobToDisk } from './jobs';
import {
  journalSegments,
  parseJournalSegments,
  readJournalFrom,
  readJournalText,
} from './journal-text';
import { mutateLedger } from './ledger';
import { jobFilePath, journalPath } from './paths';
import {
  isJobFileField,
  JobFileSchema,
  unreadJobSelectionOf,
  unreadSourceProgressOf,
  withUnreadJobSelection,
  withUnreadSourceProgress,
} from './schema';
import { readStateFileForUpdate, writeStateFile } from './state-file';

import type { ImporterHost, LedgerEntry, SessionKey } from '../types';
import type { JobFile, JobItem, JournalLine } from './types';
import type { FileHandle } from 'node:fs/promises';

const NEWLINE = 0x0a;

/**
 * Put before a line appended after bytes a failed append left: the reader
 * passes over the cut line a `torn` line follows. The leading newline ends
 * the cut line; an empty line it may add is no line.
 */
const AFTER_TORN_LINE = `\n${TORN_JOURNAL_LINE}\n`;

function serialize(line: JournalLine): string {
  return `${JSON.stringify(line)}\n`;
}

/**
 * Journals whose last failed append left bytes it could not cut off. Those
 * bytes may end in a newline, so the journal's last byte alone does not
 * show them.
 */
const tornJournals = new Set<string>();

/**
 * The appends to each journal of this process and the reads its folds make,
 * one at a time, so a failed append cuts off only its own bytes, before
 * another line follows them or a fold counts them.
 */
const journalTurns = new Map<string, Promise<void>>();

function inJournalTurn<T>(path: string, work: () => Promise<T>): Promise<T> {
  const turn = (journalTurns.get(path) ?? Promise.resolve()).then(work);
  const settled = turn.then(
    () => undefined,
    () => undefined
  );
  journalTurns.set(path, settled);
  void settled.then(() => {
    if (journalTurns.get(path) === settled) journalTurns.delete(path);
  });
  return turn;
}

async function endsTorn(
  path: string,
  handle: FileHandle,
  size: number
): Promise<boolean> {
  if (tornJournals.has(path)) return true;
  if (size === 0) return false;
  const last = Buffer.alloc(1);
  await handle.read(last, 0, 1, size - 1);
  return last[0] !== NEWLINE;
}

function endsTornSync(path: string, descriptor: number, size: number): boolean {
  if (tornJournals.has(path)) return true;
  if (size === 0) return false;
  const last = Buffer.alloc(1);
  readSync(descriptor, last, 0, 1, size - 1);
  return last[0] !== NEWLINE;
}

function appendFailed(error: unknown): StateUnwritable {
  return new StateUnwritable(
    isDiskFullErrno(error)
      ? StateUnwritableCause.DiskFull
      : StateUnwritableCause.WriteFailed,
    { cause: error }
  );
}

/**
 * Appends one line and flushes it to disk before returning. A failed append
 * cuts its bytes back off; what it cannot cut off, the next append marks as
 * torn.
 */
export async function appendJournalLine(
  host: ImporterHost,
  importId: string,
  line: JournalLine
): Promise<void> {
  const path = journalPath(host, importId);
  await inJournalTurn(path, async () => {
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const handle = await open(path, 'a+', 0o600);
      try {
        const { size } = await handle.stat();
        const text = serialize(line);
        const torn = await endsTorn(path, handle, size);
        try {
          await handle.appendFile(torn ? `${AFTER_TORN_LINE}${text}` : text);
          await handle.sync();
        } catch (error) {
          await handle
            .truncate(size)
            .then(() => handle.sync())
            .catch((cutError: unknown) => {
              tornJournals.add(path);
              logWarn(
                '[ExternalImport] A failed journal append could not be cut off',
                { code: getErrorCode(cutError) ?? 'unknown' }
              );
            });
          throw error;
        }
        tornJournals.delete(path);
      } finally {
        await handle.close();
      }
    } catch (error) {
      throw appendFailed(error);
    }
  });
}

/** The same append, for a shutdown that cannot wait. */
export function appendJournalLineSync(
  host: ImporterHost,
  importId: string,
  line: JournalLine
): void {
  const path = journalPath(host, importId);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const descriptor = openSync(path, 'a+', 0o600);
    try {
      const { size } = fstatSync(descriptor);
      const text = serialize(line);
      const torn = endsTornSync(path, descriptor, size);
      try {
        appendFileSync(descriptor, torn ? `${AFTER_TORN_LINE}${text}` : text);
        fsyncSync(descriptor);
      } catch (error) {
        try {
          ftruncateSync(descriptor, size);
          fsyncSync(descriptor);
        } catch (cutError) {
          tornJournals.add(path);
          logWarn(
            '[ExternalImport] A failed journal append at shutdown could not be cut off',
            { code: getErrorCode(cutError) ?? 'unknown' }
          );
        }
        throw error;
      }
      tornJournals.delete(path);
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    throw appendFailed(error);
  }
}

/**
 * The lines of the run's journal past what its job file folded, read as
 * `readJournal` reads them, so one this build cannot read throws. Lines
 * already folded are not read: a run a newer importer folded whole has
 * nothing left here, whatever kinds of line its journal holds.
 */
export async function readUnfoldedJournal(
  host: ImporterHost,
  job: Pick<JobFile, 'importId' | 'journalFoldedThrough'>
): Promise<(JournalLine | undefined)[]> {
  return parseJournalSegments(
    journalSegments(await readJournalText(host, job.importId)),
    job.journalFoldedThrough
  );
}

/**
 * Cuts a torn last line off the journal, back to its last newline, so that a
 * line appended after it starts on a line of its own. Only the bytes no
 * newline ends go, so a crash during the cut leaves the journal either as it
 * was or cut, and the next recovery reads it either way. Only for a run whose
 * writer has stopped.
 */
export async function truncateTornJournal(
  host: ImporterHost,
  importId: string
): Promise<void> {
  try {
    const handle = await open(journalPath(host, importId), 'r+');
    try {
      const bytes = await handle.readFile();
      if (bytes.length === 0 || bytes.at(-1) === NEWLINE) return;
      await handle.truncate(bytes.lastIndexOf(NEWLINE) + 1);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return;
    throw appendFailed(error);
  }
}

/**
 * A pair a run wrote or rebuilt owes the server its cloud record, unless the
 * job already said otherwise. Only this registration, and its retries while
 * pending, ask the server to bring back a record deleted before the import.
 */
function withCloudRecordOwed(entry: LedgerEntry): LedgerEntry {
  if (
    entry.cloudRecord !== undefined ||
    entry.state !== LedgerEntryState.Imported ||
    entry.written === undefined
  ) {
    return entry;
  }
  return {
    ...entry,
    cloudRecord: {
      state: CloudRecordState.Pending,
      reviveDeleted: true,
      attempts: 0,
    },
  };
}

/**
 * The caller's copy of the job, with the fields only a newer importer reads
 * and the source progress, filters and selection this build cannot read
 * taken from the job file as it is now. A fold from an older copy so keeps
 * what was added since.
 */
function withExtensionsOf(onDisk: JobFile, job: JobFile): JobFile {
  const merged = withUnreadJobSelection(
    withUnreadSourceProgress(
      { ...onDisk, ...job },
      unreadSourceProgressOf(onDisk)
    ),
    unreadJobSelectionOf(onDisk)
  );
  for (const key of Object.keys(merged)) {
    const owner = isJobFileField(key) ? job : onDisk;
    if (Object.hasOwn(owner, key)) {
      Reflect.set(merged, key, Reflect.get(owner, key));
    } else {
      Reflect.deleteProperty(merged, key);
    }
  }
  return merged;
}

/**
 * Whether a run's ledger change still applies over what the ledger holds:
 * the entry is absent or this run's, or, for a new entry, no newer run wrote
 * the one there. A run whose lease passed on, or one recovered late, so does
 * not undo what a newer run imported since. An entry a run copies with a new
 * state keeps its time, so it applies while the copy is still current.
 */
function ledgerChangeApplies(
  current: LedgerEntry | undefined,
  change: LedgerEntry | null,
  importId: string
): boolean {
  if (current === undefined || current.lastImportRunId === importId) {
    return true;
  }
  return change !== null && change.importedAtMs >= current.importedAtMs;
}

/** Items of one kind and key are one result; a later line replaces it. */
function itemIdOf(item: JobItem): string {
  return `${item.kind}\n${item.key}`;
}

/**
 * Folds the journal lines past `journalFoldedThrough` into the job: one item
 * per run item with the last line winning, `state` lines applied, and every
 * `result` line's ledger change applied in one ledger mutation, except over
 * an entry a newer run wrote (see {@link ledgerChangeApplies}). The source
 * counts are taken again from the folded items, so a run stopped before its
 * job file caught up still counts every result its journal kept. Then writes
 * the job file and returns it. The job file itself is read, never its
 * backup: one that cannot be read fails the fold and is left as it is.
 *
 * Folds of one run are serialized by a lock, and each reads the journal and
 * the job file inside it. A fold that started from an older copy of the job
 * therefore never applies lines another fold already applied, never puts
 * an older line's ledger value over a newer one's, and keeps the fields of
 * the job file it does not read. A journal line it cannot read fails the
 * fold before anything is written.
 */
export async function foldJournal(
  host: ImporterHost,
  job: JobFile
): Promise<JobFile> {
  const path = jobFilePath(host, job.importId);
  return await withFileLock(`${path}.lock`, async () => {
    const lines = await inJournalTurn(journalPath(host, job.importId), () =>
      readJournalFrom(host, job.importId, job.journalFoldedThrough)
    );
    const onDisk = readStateFileForUpdate(path, JobFileSchema);
    if (onDisk.kind === 'newer') {
      throw new StateUnwritable(StateUnwritableCause.NewerVersion);
    }
    if (onDisk.kind === 'current' && onDisk.value.importId !== job.importId) {
      throw new StateUnwritable(StateUnwritableCause.Unreadable);
    }
    let base =
      onDisk.kind === 'current' ? withExtensionsOf(onDisk.value, job) : job;
    if (
      onDisk.kind === 'current' &&
      onDisk.value.journalFoldedThrough > job.journalFoldedThrough
    ) {
      base = {
        ...base,
        items: onDisk.value.items,
        state: onDisk.value.state,
        failureReason: onDisk.value.failureReason,
        endedAtMs: onDisk.value.endedAtMs,
        journalFoldedThrough: onDisk.value.journalFoldedThrough,
      };
    }

    const pending = lines.slice(
      base.journalFoldedThrough - job.journalFoldedThrough
    );
    const items = new Map<string, JobItem>(
      base.items.map((item) => [itemIdOf(item), item])
    );
    const ledgerChanges = new Map<SessionKey, LedgerEntry | null>();
    let { state, failureReason } = base;
    for (const line of pending) {
      if (line?.t === 'result') {
        // A line's key is the ledger key, which differs from the item's own
        // key when the item updates a session imported under another id.
        items.set(itemIdOf(line.item), line.item);
        if (line.ledger !== undefined) ledgerChanges.set(line.key, line.ledger);
      } else if (line?.t === 'state') {
        state = line.state;
        failureReason = line.failureReason;
      }
    }

    if (ledgerChanges.size > 0) {
      let kept = 0;
      await mutateLedger(host, job.scope, (file) => {
        kept = 0;
        for (const [key, entry] of ledgerChanges) {
          if (!ledgerChangeApplies(file.entries[key], entry, job.importId)) {
            kept++;
          } else if (entry === null) {
            Reflect.deleteProperty(file.entries, key);
          } else {
            file.entries[key] = withCloudRecordOwed(entry);
          }
        }
      });
      if (kept > 0) {
        logWarn('[ExternalImport] Kept ledger entries a newer run wrote', {
          count: kept,
        });
      }
    }

    const nowMs = host.now();
    const folded: JobFile = {
      ...base,
      items: [...items.values()],
      state,
      updatedAtMs: nowMs,
      journalFoldedThrough: base.journalFoldedThrough + pending.length,
    };
    folded.sources = countedSources(folded);
    if (failureReason === undefined) delete folded.failureReason;
    else folded.failureReason = failureReason;
    if (folded.endedAtMs === undefined) {
      if (isFinalJobState(state)) folded.endedAtMs = nowMs;
      else delete folded.endedAtMs;
    }
    writeStateFile(path, jobToDisk(folded));
    return folded;
  });
}
