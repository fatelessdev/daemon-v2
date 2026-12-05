import { open, readFile, stat } from 'node:fs/promises';

import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { isRecord, tryParseJson } from '@factory/utils/json';

import { TORN_JOURNAL_LINE } from './constants';
import { StateFailureCode, StateUnwritableCause } from './enums';
import { StateUnwritable } from './errors';
import { journalPath } from './paths';
import { isKnownJournalTag, JournalLineSchema } from './schema';

import type { ImporterHost } from '../types';
import type { JobFile, JournalLine } from './types';
import type { FileHandle } from 'node:fs/promises';

type IntentLine = Extract<JournalLine, { t: 'intent' }>;

interface HeldJournal {
  dev: number;
  ino: number;
  endBytes: number;
  lines: number;
  tail: Buffer;
}

const NEWLINE = 0x0a;

/** The run's journal as written; empty when the run has none. */
export async function readJournalText(
  host: ImporterHost,
  importId: string
): Promise<string> {
  try {
    return await readFile(journalPath(host, importId), 'utf8');
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return '';
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      cause: error,
    });
  }
}

/**
 * The journal's committed lines as text, in order. What follows the last
 * newline is empty or a line a crash cut short, and is not one of them.
 */
export function journalSegments(text: string): string[] {
  return text
    .split('\n')
    .slice(0, -1)
    .filter((segment) => segment.trim() !== '');
}

/** A committed journal line as a record; one this build cannot read throws. */
function journalLineOf(data: unknown): JournalLine {
  const tag =
    typeof data === 'object' && data !== null && 't' in data
      ? data.t
      : undefined;
  if (typeof tag === 'string' && !isKnownJournalTag(tag)) {
    throw new StateUnwritable(StateUnwritableCause.NewerVersion, {
      code: StateFailureCode.UnknownRecord,
    });
  }
  const parsed = JournalLineSchema.safeParse(data);
  if (!parsed.success) {
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      code: StateFailureCode.Rejected,
    });
  }
  return parsed.data;
}

/**
 * The tag and key of a committed journal line, for a check that needs no
 * more; a line of a kind this build cannot read throws, as in
 * `journalLineOf`.
 */
function journalHeadOf(data: unknown): { t: string; key: unknown } {
  const tag = isRecord(data) ? data.t : undefined;
  if (typeof tag !== 'string') {
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      code: StateFailureCode.Rejected,
    });
  }
  if (!isKnownJournalTag(tag)) {
    throw new StateUnwritable(StateUnwritableCause.NewerVersion, {
      code: StateFailureCode.UnknownRecord,
    });
  }
  return { t: tag, key: isRecord(data) ? data.key : undefined };
}

/**
 * Whether a `torn` line follows the segment at `index` with only cut lines
 * between: an append that failed after one that had already failed can
 * leave a second cut line before the mark.
 */
function tornFollows(segments: readonly string[], index: number): boolean {
  for (const segment of segments.slice(index + 1)) {
    if (segment.trim() === TORN_JOURNAL_LINE) return true;
    // No JSON text parses to undefined.
    if (tryParseJson(segment) !== undefined) return false;
  }
  return false;
}

function parseSegmentsWith<T>(
  segments: readonly string[],
  from: number,
  lineOf: (data: unknown) => T
): (T | undefined)[] {
  const lines: (T | undefined)[] = [];
  for (const [index, segment] of segments.entries()) {
    if (index < from) continue;
    let data: unknown;
    try {
      data = JSON.parse(segment);
    } catch (error) {
      if (!tornFollows(segments, index)) {
        throw new StateUnwritable(StateUnwritableCause.Unreadable, {
          cause: error,
          code: StateFailureCode.InvalidJson,
        });
      }
      logWarn('[ExternalImport] Passed over a journal line a crash cut short', {
        reason: 'journal_line_torn',
      });
      lines.push(undefined);
      continue;
    }
    lines.push(lineOf(data));
  }
  return lines;
}

/** The lines from `from` on of a journal split by `journalSegments`. */
export function parseJournalSegments(
  segments: readonly string[],
  from: number
): (JournalLine | undefined)[] {
  return parseSegmentsWith(segments, from, journalLineOf);
}

/**
 * The run's journal lines in order, read for a fold or a recovery. A line
 * this build cannot read, whether damaged or of a kind a newer importer
 * added, throws `StateUnwritable`: folding or settling without it would
 * decide on part of the run's history. Only a line a crash cut short is
 * passed over: the last one when no newline ends it, and those a `torn` line
 * follows, which keep their place as `undefined` so that
 * `journalFoldedThrough` counts the same lines in every build.
 */
export async function readJournal(
  host: ImporterHost,
  importId: string
): Promise<(JournalLine | undefined)[]> {
  return parseJournalSegments(
    journalSegments(await readJournalText(host, importId)),
    0
  );
}

/**
 * What the last full read of a journal found, by path: the file it read,
 * the bytes up to its last newline, how many committed lines those hold,
 * and the bytes they end with. A journal only grows by appends, and
 * `truncateTornJournal` cuts only bytes past its last newline, so the next
 * read parses only the bytes past them while the file still holds them.
 */
const readJournals = new Map<string, HeldJournal>();

/** Enough of a journal's end that a journal written over is told apart from the one read. */
const JOURNAL_TAIL_BYTES = 4096;

async function readAt(
  handle: FileHandle,
  position: number,
  length: number
): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(
      buffer,
      filled,
      length - filled,
      position + filled
    );
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

/** Whether the journal open on `handle` still holds the bytes `known` describes. */
async function stillHolds(
  handle: FileHandle,
  stats: { dev: number; ino: number; size: number },
  known: HeldJournal
): Promise<boolean> {
  if (
    known.dev !== stats.dev ||
    known.ino !== stats.ino ||
    stats.size < known.endBytes
  ) {
    return false;
  }
  const { tail } = known;
  return (
    await readAt(handle, known.endBytes - tail.length, tail.length)
  ).equals(tail);
}

/**
 * The run's journal lines from `from` on, as `readJournal(...).slice(from)`
 * gives them, a line this build cannot read anywhere in the journal
 * included. Lines an earlier read of this process already checked are not
 * parsed again while the journal still holds them unchanged.
 */
export async function readJournalFrom(
  host: ImporterHost,
  importId: string,
  from: number
): Promise<(JournalLine | undefined)[]> {
  const path = journalPath(host, importId);
  let handle: FileHandle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    readJournals.delete(path);
    if (getErrorCode(error) === 'ENOENT') return [];
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      cause: error,
    });
  }
  try {
    const stats = await handle.stat();
    let known = readJournals.get(path);
    if (
      known &&
      (known.lines > from || !(await stillHolds(handle, stats, known)))
    ) {
      known = undefined;
    }
    const start = known?.endBytes ?? 0;
    const bytes = await readAt(handle, start, Math.max(0, stats.size - start));
    const end = bytes.lastIndexOf(NEWLINE) + 1;
    const parsed = parseJournalSegments(
      journalSegments(bytes.subarray(0, end).toString('utf8')),
      0
    );
    const before = known?.lines ?? 0;
    if (end > 0) {
      const endBytes = start + end;
      const tailLength = Math.min(endBytes, JOURNAL_TAIL_BYTES);
      readJournals.set(path, {
        dev: stats.dev,
        ino: stats.ino,
        endBytes,
        lines: before + parsed.length,
        tail:
          end >= tailLength
            ? Buffer.from(bytes.subarray(end - tailLength, end))
            : await readAt(handle, endBytes - tailLength, tailLength),
      });
    } else if (!known) {
      readJournals.delete(path);
    }
    return parsed.slice(Math.max(0, from - before));
  } catch (error) {
    if (error instanceof StateUnwritable) throw error;
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      cause: error,
    });
  } finally {
    await handle.close();
  }
}
/** Intent lines that no later result line of the same key answers, in journal order. */
export function unansweredIntents(
  lines: readonly (JournalLine | undefined)[]
): IntentLine[] {
  const unanswered = new Map<string, IntentLine>();
  for (const line of lines) {
    if (line?.t === 'intent') unanswered.set(line.key, line);
    else if (line?.t === 'result') unanswered.delete(line.key);
  }
  return [...unanswered.values()];
}

/**
 * Journals `owesRecovery` found settled, by path, with the size, time and
 * fold they had then. Every finished run is checked on each recovery, so a
 * settled journal is read again only after a write changes its size or
 * time.
 */
const settledJournals = new Map<
  string,
  { sizeBytes: number; mtimeMs: number; foldedThrough: number }
>();

/**
 * Whether recovery still owes a run work, whatever state the run ended in:
 * its journal goes past what its job file folded, so the ledger does not
 * know yet what those lines wrote, or an intent has no result, so a pair
 * may be on disk that no ledger entry names. Lines are read only for their
 * tag and key; a line of a kind this build cannot read throws, as in
 * `readJournal`.
 */
export async function owesRecovery(
  host: ImporterHost,
  job: Pick<JobFile, 'importId' | 'journalFoldedThrough'>
): Promise<boolean> {
  const path = journalPath(host, job.importId);
  const seen = await stat(path).catch((error: unknown) => {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      cause: error,
    });
  });
  const settled = settledJournals.get(path);
  if (
    seen &&
    settled?.sizeBytes === seen.size &&
    settled.mtimeMs === seen.mtimeMs &&
    settled.foldedThrough === job.journalFoldedThrough
  ) {
    return false;
  }
  const segments = journalSegments(await readJournalText(host, job.importId));
  if (segments.length > job.journalFoldedThrough) return true;
  const unanswered = new Set<unknown>();
  for (const head of parseSegmentsWith(segments, 0, journalHeadOf)) {
    if (head?.t === 'intent') unanswered.add(head.key);
    else if (head?.t === 'result') unanswered.delete(head.key);
  }
  if (unanswered.size > 0) return true;
  if (seen) {
    settledJournals.set(path, {
      sizeBytes: seen.size,
      mtimeMs: seen.mtimeMs,
      foldedThrough: job.journalFoldedThrough,
    });
  }
  return false;
}
