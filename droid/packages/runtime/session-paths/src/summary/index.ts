import fs from 'fs';
import path from 'path';

import { writeFileSync as writeFileAtomicSync } from 'atomically';

import { SessionSummaryEventSchema } from '@factory/common/session/summary';
import {
  LEADING_SESSION_EVENT_TIMESTAMP_BYTES,
  readLeadingSessionEventTimestampMs,
  resolveSessionStartedAt,
} from '@factory/droid-sdk-core/protocol/session';
import { escapeJsonLineSeparators } from '@factory/droid-sdk-core/protocol/shared';
import { isSharingViolationErrno } from '@factory/utils/errors/errorCode';
import { hasLegacySessionTitle } from '@factory/utils/session';
import { sleep } from '@factory/utils/time';

import {
  withFileLockSync,
  withFileLockSyncSection,
} from '../../../file-lock/src';
import { SessionPathReadError } from '../errors';
import {
  mayContainJsonString,
  parseTranscriptRecord,
  visitTranscriptRecordBuffersFromHandle,
} from '../transcript';
import { SummaryTypeSchema } from './schemas';

import type {
  SessionSummaryMutator,
  SessionSummaryRewriteOptions,
  SessionSummaryRewriteResult,
} from '../types';

const LF = 0x0a;
const SESSION_START_TOKEN = Buffer.from('"session_start"');
/** A summary line fits in this, so most files cost one small read. */
const SESSION_START_FIRST_READ_BYTES = 4096;
/**
 * Bounded async retry budget when a sharing violation (`EPERM`/`EBUSY`/`EACCES`)
 * blocks atomic replacement (for example, an in-process or external Windows
 * reader holding the transcript handle open). Exceeds `readTranscriptAdmission`'s
 * 5s read deadline and matches `atomically`'s async default timeout.
 */
const ASYNC_REPLACE_RETRY_BUDGET_MS = 7_500;
const ASYNC_REPLACE_RETRY_INITIAL_DELAY_MS = 15;
const ASYNC_REPLACE_RETRY_MAX_DELAY_MS = 100;

const RETRY_REPLACE = Symbol('retry-replace');

const pendingSummaryRewrites = new Map<string, Promise<void>>();

function normalizeSummaryRewriteKey(sessionPath: string): string {
  const resolved = path.resolve(sessionPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Serializes in-process async summary rewrites for the same transcript path in
 * arrival order so a rewrite yielding on a sharing violation cannot be
 * overtaken and overwritten by a later rewrite on the same file.
 */
function enqueueSummaryRewrite<T>(
  sessionPath: string,
  operation: () => Promise<T>
): Promise<T> {
  const key = normalizeSummaryRewriteKey(sessionPath);
  const previous = pendingSummaryRewrites.get(key) ?? Promise.resolve();
  const result = previous.then(operation);
  const tail = result.then(
    () => undefined,
    () => undefined
  );
  pendingSummaryRewrites.set(key, tail);
  void tail.then(() => {
    if (pendingSummaryRewrites.get(key) === tail) {
      pendingSummaryRewrites.delete(key);
    }
  });
  return result;
}

type ReplaceRetry = {
  retry: typeof RETRY_REPLACE;
  error: unknown;
};

function isReplaceRetry(
  value: SessionSummaryRewriteResult | ReplaceRetry | undefined
): value is ReplaceRetry {
  return (
    value !== undefined && 'retry' in value && value.retry === RETRY_REPLACE
  );
}

/**
 * The line's record when it is a `session_start` one. Lines that cannot spell
 * the type, which a unicode escape always can, are skipped unparsed, and the
 * parsed type decides, so the text inside a message never passes for a
 * summary. A line that does not parse is skipped without a log: the parse
 * error can quote the line, and a summary line holds the session title.
 */
function parseSessionStartLine(line: Buffer): { record: unknown } | undefined {
  if (!mayContainJsonString(line, SESSION_START_TOKEN)) return undefined;
  const record = parseTranscriptRecord(line);
  return SummaryTypeSchema.safeParse(record).success ? { record } : undefined;
}

/**
 * The transcript's summary as stored: its first `session_start` record, past
 * any blank, unparseable, or other-typed line ahead of it. Undefined when the
 * file holds none, which is what makes a file not a loadable session. The
 * record is returned unvalidated, and fs errors propagate.
 */
export async function readSessionStartRecord(
  sessionPath: string
): Promise<{ record: unknown } | undefined> {
  const handle = await fs.promises.open(sessionPath, 'r');
  try {
    let found: { record: unknown } | undefined;
    await visitTranscriptRecordBuffersFromHandle(
      handle,
      (line) => {
        found = parseSessionStartLine(line);
        return found === undefined;
      },
      { firstReadBytes: SESSION_START_FIRST_READ_BYTES }
    );
    return found;
  } finally {
    await handle.close();
  }
}

/**
 * The leading bytes of the first nonblank line from `start` on, as many as
 * `readLeadingSessionEventTimestampMs` reads and none past the line's end.
 * The rest of the line is never read: a session's first record holds its first
 * prompt, which can run to megabytes. Spaces, tabs and CRs alone make a blank
 * line.
 */
async function readFirstRecordHead(
  handle: fs.promises.FileHandle,
  start: number
): Promise<Buffer | undefined> {
  const buffer = Buffer.allocUnsafe(LEADING_SESSION_EVENT_TIMESTAMP_BYTES);
  let position = start;
  let lineStart = start;
  let recordStart: number | undefined;
  while (recordStart === undefined) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) return undefined;
    for (const [index, byte] of buffer.subarray(0, bytesRead).entries()) {
      if (byte === LF) {
        lineStart = position + index + 1;
      } else if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d) {
        recordStart = lineStart;
        break;
      }
    }
    position += bytesRead;
  }
  const { bytesRead } = await handle.read(
    buffer,
    0,
    buffer.length,
    recordStart
  );
  const end = buffer.subarray(0, bytesRead).indexOf(LF);
  return buffer.subarray(0, end === -1 ? bytesRead : end);
}

/**
 * When the session in `sessionPath` started, by
 * {@link resolveSessionStartedAt}: the time of the first record after its
 * summary, found as {@link readSessionStartRecord} finds it, and the birth
 * time of the file. Of that record, only the leading bytes that hold its time
 * are read. The file is opened as that function opens it, following a
 * symlink. One open file is read and stat'd, so a transcript replaced
 * meanwhile cannot mix two versions. fs errors propagate.
 */
export async function readSessionStartedAt(sessionPath: string): Promise<Date> {
  const handle = await fs.promises.open(sessionPath, 'r');
  try {
    let recordsStart: number | undefined;
    await visitTranscriptRecordBuffersFromHandle(
      handle,
      (line, { offset, terminated }) => {
        if (parseSessionStartLine(line) === undefined) return true;
        if (terminated) recordsStart = offset + line.length + 1;
        return false;
      },
      { firstReadBytes: SESSION_START_FIRST_READ_BYTES }
    );
    const head =
      recordsStart === undefined
        ? undefined
        : await readFirstRecordHead(handle, recordsStart);
    return resolveSessionStartedAt(
      head === undefined ? undefined : readLeadingSessionEventTimestampMs(head),
      await handle.stat()
    );
  } finally {
    await handle.close();
  }
}

function rewriteLocked(
  sessionPath: string,
  mutate: SessionSummaryMutator,
  options: SessionSummaryRewriteOptions,
  yieldOnSharingViolation: false
): SessionSummaryRewriteResult | undefined;
function rewriteLocked(
  sessionPath: string,
  mutate: SessionSummaryMutator,
  options: SessionSummaryRewriteOptions,
  yieldOnSharingViolation: true
): SessionSummaryRewriteResult | ReplaceRetry | undefined;
function rewriteLocked(
  sessionPath: string,
  mutate: SessionSummaryMutator,
  options: SessionSummaryRewriteOptions,
  yieldOnSharingViolation: boolean
): SessionSummaryRewriteResult | ReplaceRetry | undefined {
  const earlyStats = options.readStats?.(sessionPath);
  const lines = fs.readFileSync(sessionPath, 'utf-8').split('\n');
  let firstLine = -1;
  let raw: unknown;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      raw = JSON.parse(line);
    } catch (error) {
      if (options.allowPreamble) continue;
      throw error;
    }
    if (SummaryTypeSchema.safeParse(raw).success) {
      firstLine = index;
      break;
    }
    if (!options.allowPreamble) {
      throw new SessionPathReadError(
        'Invalid session file: first line is not session_start event'
      );
    }
  }
  if (firstLine === -1) return undefined;
  const parsed = SessionSummaryEventSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SessionPathReadError(
      'Invalid session file: invalid session summary',
      { cause: parsed.error }
    );
  }
  const next = mutate(parsed.data, {
    hasLegacyTitle: hasLegacySessionTitle(raw),
  });
  if (next === undefined) return undefined;
  const originalStats = options.readStats
    ? earlyStats
    : fs.statSync(sessionPath);
  lines[firstLine] = escapeJsonLineSeparators(JSON.stringify(next));
  // A flushed copy takes the file's place: a reader holding the transcript
  // open (a daemon answering from a row and flushing it) keeps every byte it
  // read, which a rewrite in place would truncate under it. On the async path,
  // disable synchronous retries (`timeout: 0`) so a Windows sharing violation
  // releases the lock and yields to let in-process readers close their handles.
  try {
    writeFileAtomicSync(
      sessionPath,
      lines.join('\n'),
      yieldOnSharingViolation ? { timeout: 0 } : undefined
    );
  } catch (error) {
    if (yieldOnSharingViolation && isSharingViolationErrno(error)) {
      return { retry: RETRY_REPLACE, error };
    }
    throw error;
  }
  options.afterWrite?.(next, originalStats);
  return {
    summary: next,
    messageCount: Math.max(
      lines.filter((line) => line.trim().length > 0).length - 1,
      0
    ),
    stats: options.readStats?.(sessionPath),
  };
}

/**
 * Read, mutate and replace a summary under the existing transcript append lock.
 * The transcript is replaced by a flushed copy, never rewritten in place.
 * Returning undefined from mutate leaves the file untouched. The critical
 * section is synchronous, including the caller's metadata handling or moves.
 */
export function rewriteSessionSummaryLine(
  sessionPath: string,
  mutate: SessionSummaryMutator,
  options: SessionSummaryRewriteOptions = {}
): SessionSummaryRewriteResult | undefined {
  return withFileLockSync(`${sessionPath}.events.lock`, () =>
    rewriteLocked(sessionPath, mutate, options, false)
  );
}

/**
 * Wait asynchronously for the same lock, without yielding while holding it.
 * When replacing the transcript hits a sharing violation (such as an active
 * Windows reader holding the file open in the same process), releases the
 * append lock, yields with bounded backoff so readers can close and concurrent
 * appenders do not stall, then re-reads and retries under the lock. In-process
 * calls targeting the same transcript path execute in arrival order across
 * retries without holding the append lock while waiting.
 */
export function rewriteSessionSummaryLineAsync(
  sessionPath: string,
  mutate: SessionSummaryMutator,
  options: SessionSummaryRewriteOptions = {}
): Promise<SessionSummaryRewriteResult | undefined> {
  return enqueueSummaryRewrite(sessionPath, async () => {
    const deadline = Date.now() + ASYNC_REPLACE_RETRY_BUDGET_MS;
    let delayMs = ASYNC_REPLACE_RETRY_INITIAL_DELAY_MS;
    for (;;) {
      const outcome = await withFileLockSyncSection(
        `${sessionPath}.events.lock`,
        () => rewriteLocked(sessionPath, mutate, options, true)
      );
      if (!isReplaceRetry(outcome)) {
        return outcome;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw outcome.error;
      }
      await sleep(Math.min(delayMs, remainingMs));
      delayMs = Math.min(delayMs * 2, ASYNC_REPLACE_RETRY_MAX_DELAY_MS);
    }
  });
}
