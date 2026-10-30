import fs from 'fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import {
  AgentTurnResultKind,
  type AgentTurnOutcomeEvent,
  type DroidMessageEvent,
} from '@factory/common/session';
import { SessionSummaryEventSchema } from '@factory/common/session/summary';
import { MessageRole } from '@factory/droid-sdk-core/protocol/sessionV2';
import { escapeJsonLineSeparators } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  withFileLockSync,
  withFileLockSyncSection,
} from '@factory/runtime/auth';
import {
  mergeAgentTurnOutcomeRecord,
  openTranscriptForRead,
  parseAgentTurnOutcomeRecord,
  parseTranscriptMessageRecord,
  parseTranscriptMessageRecordBuffer,
  SessionPathReadError,
  visitTranscriptRecordBuffers,
  visitTranscriptRecordBuffersReverseFromHandle,
  type AgentTurnOutcomeRecord,
} from '@factory/runtime/session-paths';
import {
  getErrorCode,
  isUnsupportedDirectoryFsyncErrno,
} from '@factory/utils/errors/errorCode';
import { canonicalJsonStringify } from '@factory/utils/json';
import { isSessionVisibleForActiveOrg } from '@factory/utils/session';

import type { DroidSessionEvent } from '@/services/types';
import { toKnownAgentTurnCompletionReason } from '@/utils/agentTurnCompletion';

const MAX_AGENT_TURN_OUTCOME_BYTES = 1024 * 1024;
const TRANSCRIPT_METADATA_RECORD_MAX_BYTES = 1024 * 1024;
const TRANSCRIPT_REVERSE_SCAN_CHUNK_BYTES = 64 * 1024;
const TRANSCRIPT_SCAN_CHUNK_BYTES = 1024 * 1024;
const AGENT_TURN_OUTCOME_RECORD_TYPE = Buffer.from('"agent_turn_outcome"');
const JSON_UNICODE_ESCAPE = Buffer.from('\\u');

/**
 * Cheap byte test for whether a record can spell a JSON string literal. Unicode
 * escapes can spell any literal, so escaped records still go through
 * JSON.parse. Key order and whitespace do not affect this test.
 */
function mayContainJsonString(record: Buffer, literal: Buffer): boolean {
  return record.includes(literal) || record.includes(JSON_UNICODE_ESCAPE);
}

function decodeTranscriptRecord(record: Buffer): string {
  const end = record.at(-1) === 0x0d ? record.length - 1 : record.length;
  return record.toString('utf8', 0, end);
}

/** Any input type: CLI schemas `.catch()` malformed optional fields. */
type TranscriptRecordSchema<T> = z.ZodType<T, z.ZodTypeDef, unknown>;

type TranscriptRecordMatch<T extends { type: string }> = {
  literal: Buffer;
  schema: TranscriptRecordSchema<T>;
  accept?: (record: T) => boolean;
};

function transcriptRecordMatch<T extends { type: string }>(
  recordType: T['type'] & DroidSessionEvent['type'],
  schema: TranscriptRecordSchema<T>,
  accept?: (record: T) => boolean
): TranscriptRecordMatch<T> {
  return {
    literal: Buffer.from(JSON.stringify(recordType)),
    schema,
    ...(accept ? { accept } : {}),
  };
}

/** Decode one record of the matched type, or null for other or torn records. */
function selectTranscriptRecord<T extends { type: string }>(
  record: Buffer,
  match: TranscriptRecordMatch<T>
): T | null {
  if (!mayContainJsonString(record, match.literal)) return null;
  let value: unknown;
  try {
    value = JSON.parse(decodeTranscriptRecord(record));
  } catch {
    // A crash can leave a torn tail; keep looking for the previous record.
    return null;
  }
  const parsed = match.schema.safeParse(value);
  if (!parsed.success || (match.accept && !match.accept(parsed.data))) {
    return null;
  }
  return parsed.data;
}

/**
 * Bridge the transcript reader's file-format literals to the session model's
 * enum. The reader deliberately knows nothing about `@factory/common`, so the
 * one place the two meet is here.
 */
const AGENT_TURN_RESULT_KIND_BY_RECORD_VALUE = {
  structured: AgentTurnResultKind.Structured,
  text: AgentTurnResultKind.Text,
  null: AgentTurnResultKind.Null,
} as const satisfies Record<
  AgentTurnOutcomeRecord['resultKind'],
  AgentTurnResultKind
>;

/**
 * One turn's evidence, or the error that turn alone must surface. Errors are
 * values so a coalesced scan can answer sibling callers whose turns are fine.
 */
type AgentTurnOutcomeScanResult =
  | { persisted: AgentTurnOutcomeRecord; event: AgentTurnOutcomeEvent }
  | Error;

/**
 * A message appended by this process keeps its serialized transcript record
 * instead of a fingerprint; the fingerprint is derived from that record when a
 * later append for the same id needs it, exactly as a rebuild from disk would.
 */
type PersistedMessageSummary = {
  parentId?: string;
  seq?: number;
  timestamp: string;
} & (
  | { fingerprint: string; record?: undefined }
  | { fingerprint?: undefined; record: string }
);

type MessageIndexCacheEntry = {
  size: number;
  mtimeMs: number;
  lastMessageId?: string;
  messageCount: number;
  maxSeq?: number;
  messagesById: Map<string, PersistedMessageSummary[]>;
};

type TranscriptRevision = {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

type MissingAgentTurnOutcomesCacheEntry = {
  revision: TranscriptRevision;
  turnIds: Set<string>;
};

const MAX_MESSAGE_INDEX_CACHE_ENTRIES = 32;
const messageIndexCache = new Map<string, MessageIndexCacheEntry>();
const MAX_MISSING_AGENT_TURN_OUTCOME_CACHE_ENTRIES = 64;
const MAX_MISSING_AGENT_TURN_OUTCOME_IDS_PER_ENTRY = 4096;
const missingAgentTurnOutcomesCache = new Map<
  string,
  MissingAgentTurnOutcomesCacheEntry
>();
const pendingAgentTurnOutcomeReads = new Map<
  string,
  {
    turnIds: Set<string>;
    result: Promise<Map<string, AgentTurnOutcomeScanResult>>;
  }
>();

function getOptionalOpenFlag(flag: 'O_NOFOLLOW' | 'O_NONBLOCK'): number {
  // POSIX-only flags are absent on Windows.
  const constants: Record<string, number> = fs.constants;
  const value = constants[flag];
  return typeof value === 'number' ? value : 0;
}

function openRegularTranscriptSync(
  sessionPath: string,
  accessMode: number
): number {
  const descriptor = fs.openSync(
    sessionPath,
    accessMode +
      getOptionalOpenFlag('O_NOFOLLOW') +
      getOptionalOpenFlag('O_NONBLOCK')
  );
  if (!fs.fstatSync(descriptor).isFile()) {
    fs.closeSync(descriptor);
    throw new MetaError('Session transcript is not a regular file');
  }
  return descriptor;
}

function openTranscriptForReadSync(sessionPath: string): number {
  return openRegularTranscriptSync(sessionPath, fs.constants.O_RDONLY);
}

function writeCompleteBufferSync(
  descriptor: number,
  buffer: Buffer,
  position?: number
): void {
  let offset = 0;
  while (offset < buffer.length) {
    const written =
      position === undefined
        ? fs.writeSync(descriptor, buffer, offset, buffer.length - offset)
        : fs.writeSync(
            descriptor,
            buffer,
            offset,
            buffer.length - offset,
            position + offset
          );
    if (written <= 0) {
      throw new MetaError('Failed to write the complete session transcript');
    }
    offset += written;
  }
}

type TranscriptReplacement = {
  sessionPath: string;
  transcript: Buffer;
  sourceTranscript: Buffer;
  sourceStat: fs.Stats;
};

type PreparedTranscriptReplacement = TranscriptReplacement & {
  tempPath: string;
};

function removeClaimTempSync(tempPath: string): void {
  try {
    fs.unlinkSync(tempPath);
  } catch {
    // Cleanup is best-effort and must not mask the claim failure.
  }
}

function prepareTranscriptReplacementSync(
  params: TranscriptReplacement
): PreparedTranscriptReplacement {
  const tempPath = `${params.sessionPath}.${randomUUID()}.claim.tmp`;
  let tempDescriptor: number | undefined;
  try {
    tempDescriptor = fs.openSync(
      tempPath,
      fs.constants.O_CREAT +
        fs.constants.O_EXCL +
        fs.constants.O_WRONLY +
        getOptionalOpenFlag('O_NOFOLLOW') +
        getOptionalOpenFlag('O_NONBLOCK'),
      0o600
    );
    writeCompleteBufferSync(tempDescriptor, params.transcript);
    fs.fsyncSync(tempDescriptor);
    fs.closeSync(tempDescriptor);
    tempDescriptor = undefined;
    return { ...params, tempPath };
  } finally {
    if (tempDescriptor !== undefined) {
      fs.closeSync(tempDescriptor);
      removeClaimTempSync(tempPath);
    }
  }
}

function commitTranscriptReplacementSync(
  params: PreparedTranscriptReplacement,
  checkContents = false
): { renameError: unknown } | undefined {
  const currentStat = fs.lstatSync(params.sessionPath);
  if (
    !currentStat.isFile() ||
    currentStat.dev !== params.sourceStat.dev ||
    currentStat.ino !== params.sourceStat.ino
  ) {
    throw new MetaError('Session transcript changed during organization claim');
  }

  if (checkContents) {
    const descriptor = openTranscriptForReadSync(params.sessionPath);
    try {
      const stat = fs.fstatSync(descriptor);
      if (
        stat.dev !== params.sourceStat.dev ||
        stat.ino !== params.sourceStat.ino ||
        !fs.readFileSync(descriptor).equals(params.sourceTranscript)
      ) {
        throw new MetaError(
          'Session transcript changed during organization claim'
        );
      }
    } finally {
      // No Factory descriptor can remain open when Windows replaces the file.
      fs.closeSync(descriptor);
    }
  }
  try {
    fs.renameSync(params.tempPath, params.sessionPath);
  } catch (error) {
    // Only rename failures qualify for recovery, never read, write, or fsync failures.
    return { renameError: error };
  }

  let directoryDescriptor: number | undefined;
  try {
    directoryDescriptor = fs.openSync(
      path.dirname(params.sessionPath),
      fs.constants.O_RDONLY
    );
    fs.fsyncSync(directoryDescriptor);
  } catch (error) {
    if (!isUnsupportedDirectoryFsyncErrno(error)) throw error;
  } finally {
    if (directoryDescriptor !== undefined) {
      fs.closeSync(directoryDescriptor);
    }
  }
}

function replaceTranscriptAtomicallySync(params: TranscriptReplacement): void {
  const replacement = prepareTranscriptReplacementSync(params);
  try {
    const failure = commitTranscriptReplacementSync(replacement);
    if (failure) throw failure.renameError;
  } finally {
    removeClaimTempSync(replacement.tempPath);
  }
}

function readRecordAtOffsetSync({
  descriptor,
  offset,
  maxRecordBytes = TRANSCRIPT_METADATA_RECORD_MAX_BYTES,
}: {
  descriptor: number;
  offset: number;
  maxRecordBytes?: number;
}): Buffer | null {
  const chunk = Buffer.allocUnsafe(64 * 1024);
  const segments: Buffer[] = [];
  let bytes = 0;
  let position = offset;
  while (bytes <= maxRecordBytes) {
    const bytesRead = fs.readSync(
      descriptor,
      chunk,
      0,
      Math.min(chunk.length, maxRecordBytes + 1 - bytes),
      position
    );
    if (bytesRead === 0) break;
    const newline = chunk.indexOf(0x0a, 0);
    const segmentEnd =
      newline === -1 || newline >= bytesRead ? bytesRead : newline;
    if (segmentEnd > 0)
      segments.push(Buffer.from(chunk.subarray(0, segmentEnd)));
    bytes += segmentEnd;
    if (newline !== -1 && newline < bytesRead) break;
    position += bytesRead;
  }
  if (bytes === 0 || bytes > maxRecordBytes) return null;
  return Buffer.concat(segments, bytes);
}

/** Read the bounded session_start record without materializing the transcript. */
export function readFirstTranscriptRecordSync(
  sessionPath: string
): string | null {
  let descriptor: number | undefined;
  try {
    descriptor = openTranscriptForReadSync(sessionPath);
    const record = readRecordAtOffsetSync({ descriptor, offset: 0 });
    return record ? decodeTranscriptRecord(record) : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

type OrganizationClaimParams = {
  sessionPath: string;
  organizationId: string;
  additionalOrganizationIds?: readonly string[];
  airgapEnabled?: boolean;
};

function prepareSessionOrganizationClaimUnderLock(
  params: OrganizationClaimParams
): TranscriptReplacement | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openTranscriptForReadSync(params.sessionPath);

    // Keep the normal path cheap: every non-legacy session is decided from the
    // bounded summary record. Only an untagged legacy session is read in full,
    // once, so its first line can be rewritten before the user message lands.
    const firstLine = readRecordAtOffsetSync({ descriptor, offset: 0 });
    if (firstLine === null) {
      throw new MetaError('Session transcript is missing a valid summary');
    }

    let firstRecord: unknown;
    try {
      firstRecord = JSON.parse(decodeTranscriptRecord(firstLine));
    } catch {
      throw new MetaError('Session transcript is missing a valid summary');
    }

    const parsedSummary = SessionSummaryEventSchema.safeParse(firstRecord);
    if (!parsedSummary.success) {
      throw new MetaError('Session transcript is missing a valid summary');
    }

    const existingOrganizationId = parsedSummary.data.organizationId;
    if (
      existingOrganizationId !== undefined &&
      !isSessionVisibleForActiveOrg({
        sessionOrganizationId: existingOrganizationId,
        activeOrganizationId: params.organizationId,
        additionalOrganizationIds: params.additionalOrganizationIds,
        airgapEnabled: params.airgapEnabled,
      })
    ) {
      throw new MetaError(
        'Session is not available for the active organization'
      );
    }
    if (existingOrganizationId !== undefined) {
      return;
    }

    // Continue through the descriptor opened with O_NOFOLLOW and validated as
    // a regular file. Reopening by path here would permit a path swap while
    // the separate transcript lock is held.
    const transcript = fs.readFileSync(descriptor);
    const firstLineEnd = transcript.indexOf(0x0a);
    const claimedSummary = {
      ...parsedSummary.data,
      organizationId: params.organizationId,
    };
    // Rewritten in place, never appended: the desktop optimistic read takes
    // the summary, including organizationId, from the first line only.
    const remainingTranscript =
      firstLineEnd === -1
        ? Buffer.from('\n')
        : transcript.subarray(firstLineEnd);
    const claimedTranscript = Buffer.concat([
      Buffer.from(escapeJsonLineSeparators(JSON.stringify(claimedSummary))),
      remainingTranscript,
    ]);
    const sourceStat = fs.fstatSync(descriptor);
    // Windows can reject replacement while the destination descriptor is open.
    // The transcript lock and pre-rename identity check still protect the claim.
    fs.closeSync(descriptor);
    descriptor = undefined;
    return {
      sessionPath: params.sessionPath,
      transcript: claimedTranscript,
      sourceTranscript: transcript,
      sourceStat,
    };
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

export async function claimSessionOrganization(
  params: OrganizationClaimParams & { canWrite?: () => boolean }
): Promise<void> {
  let replacement: PreparedTranscriptReplacement | undefined;
  const tryClaim = (checkContents: boolean) => {
    // Freeze can occur during lock acquisition or backoff. Check under the lock,
    // before preparation or rename, without yielding before the write.
    if (params.canWrite?.() === false) return;
    if (!replacement) {
      const claim = prepareSessionOrganizationClaimUnderLock(params);
      if (!claim) return;
      replacement = prepareTranscriptReplacementSync(claim);
    }
    return commitTranscriptReplacementSync(replacement, checkContents);
  };
  try {
    for (let attempt = 1; ; attempt++) {
      const failure = await withFileLockSyncSection(
        `${params.sessionPath}.events.lock`,
        () => tryClaim(attempt > 1)
      );
      if (!failure) return;
      const code = getErrorCode(failure.renameError);
      if (
        process.platform !== 'win32' ||
        (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') ||
        attempt >= 10
      ) {
        throw failure.renameError;
      }
      logWarn(
        'Retrying session organization claim after a Windows sharing violation',
        { code, attempt }
      );
      // Release the lock before yielding: synchronous writers share this lock.
      // Ten attempts allow 2.25 seconds of timer waits, without blocking the daemon.
      await new Promise<void>((resolve) => {
        setTimeout(resolve, attempt * 50);
      });
    }
  } finally {
    if (replacement) removeClaimTempSync(replacement.tempPath);
  }
}

function claimSessionOrganizationUnderLock(
  params: OrganizationClaimParams
): void {
  const replacement = prepareSessionOrganizationClaimUnderLock(params);
  if (replacement) replaceTranscriptAtomicallySync(replacement);
}

/** A record found by a scan: where it starts, and its bytes. */
type ScannedRecord = {
  offset: number;
  bytes: Buffer;
};

/**
 * Where a remembered record starts, its length, and a digest of its bytes. A
 * memo keeps no record bytes, because compaction records reach megabytes and
 * reusing a memo reads the record back anyway, to check it and to return it.
 */
type RememberedRecord = {
  offset: number;
  length: number;
  digest: Buffer;
};

/**
 * The newest record of one type a reverse scan found, and how far that scan
 * read, so the next scan of the same file reads only what was appended since.
 * The agent loop asks for the latest todo state on every model request, and a
 * transcript without one is otherwise read end to end on each ask.
 *
 * A memo is reused for the same file, no shorter than the scanned range, while
 * the bytes that end the range are still in place and the remembered record
 * reads back with the same digest. That rejects rewrites that remove or change
 * the record, or touch the end of the range; it does not see one that turns an
 * earlier record into a newer match of the same length. Transcripts are
 * appended to, and their rewrites replace the first line or the whole file, so
 * reuse assumes no such rewrite.
 */
type LatestRecordMemo = {
  dev: bigint;
  ino: bigint;
  /** Bytes scanned. The file ended in a newline here, so a record starts here. */
  scannedBytes: number;
  /** The bytes that end the scanned range. */
  guard: Buffer;
  /** The newest matching record before `scannedBytes`, when there is one. */
  record?: RememberedRecord;
};

const LATEST_RECORD_MEMO_GUARD_BYTES = 256;
const MAX_LATEST_RECORD_MEMOS = 64;
const latestRecordMemos = new Map<string, LatestRecordMemo>();

function digestRecord(bytes: Buffer): Buffer {
  return createHash('sha256').update(bytes).digest();
}

function toRememberedRecord(
  offset: number,
  bytes: Buffer,
  digest = digestRecord(bytes)
): RememberedRecord {
  return { offset, length: bytes.length, digest };
}

function latestRecordMemoKey(
  reader: 'sync' | 'async',
  sessionPath: string,
  recordType: DroidSessionEvent['type'],
  variant = ''
): string {
  return `${reader}\0${sessionPath}\0${recordType}\0${variant}`;
}

/** The memo, when it was taken from this file and the file has not shrunk. */
function memoForFile(
  memo: LatestRecordMemo | undefined,
  stat: fs.BigIntStats
): LatestRecordMemo | undefined {
  return memo !== undefined &&
    memo.dev === stat.dev &&
    memo.ino === stat.ino &&
    memo.scannedBytes <= Number(stat.size)
    ? memo
    : undefined;
}

/**
 * Whether the file still holds the memo's bytes: `guard`, read where the
 * scanned range ends, and `record`, read where the remembered record starts,
 * with the remembered length and digest.
 */
function memoBytesUnchanged(
  memo: LatestRecordMemo,
  guard: Buffer,
  record: Buffer | undefined
): boolean {
  return (
    guard.equals(memo.guard) &&
    (memo.record === undefined ||
      (record !== undefined &&
        record.length === memo.record.length &&
        digestRecord(record).equals(memo.record.digest)))
  );
}

/**
 * Remember `record` as the newest match through `before.size`, given the
 * bytes that end there. Nothing is remembered from a scan the file changed
 * under (`after`, taken once the scan finished, differs from `before`), which
 * may have read parts of two revisions, nor while the file ends partway
 * through a record still being written; the next scan starts from the
 * earlier memo instead.
 */
function rememberLatestRecord(
  key: string,
  before: fs.BigIntStats,
  after: fs.BigIntStats,
  tail: Buffer,
  record: RememberedRecord | undefined
): void {
  const size = Number(before.size);
  if (
    after.size !== before.size ||
    after.mtimeNs !== before.mtimeNs ||
    after.ctimeNs !== before.ctimeNs ||
    tail.length !== Math.min(size, LATEST_RECORD_MEMO_GUARD_BYTES) ||
    (tail.length > 0 && tail.at(-1) !== 0x0a)
  ) {
    return;
  }
  latestRecordMemos.delete(key);
  latestRecordMemos.set(key, {
    dev: before.dev,
    ino: before.ino,
    scannedBytes: size,
    guard: tail,
    ...(record ? { record } : {}),
  });
  if (latestRecordMemos.size > MAX_LATEST_RECORD_MEMOS) {
    const oldest = latestRecordMemos.keys().next().value;
    if (oldest !== undefined) latestRecordMemos.delete(oldest);
  }
}

function readBytesBeforeSync(
  descriptor: number,
  end: number,
  length: number
): Buffer {
  const start = Math.max(0, end - length);
  const bytes = Buffer.alloc(end - start);
  let filled = 0;
  while (filled < bytes.length) {
    const bytesRead = fs.readSync(
      descriptor,
      bytes,
      filled,
      bytes.length - filled,
      start + filled
    );
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return bytes.subarray(0, filled);
}

async function readBytesBefore(
  handle: fs.promises.FileHandle,
  end: number,
  length: number
): Promise<Buffer> {
  const start = Math.max(0, end - length);
  const bytes = Buffer.alloc(end - start);
  let filled = 0;
  while (filled < bytes.length) {
    const { bytesRead } = await handle.read(
      bytes,
      filled,
      bytes.length - filled,
      start + filled
    );
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return bytes.subarray(0, filled);
}

/**
 * Read the last valid bounded (1 MiB) JSONL record of a given type. Walk line
 * boundaries backwards without retaining history, and only as far back as the
 * previous read of the same file when the file has only been appended to
 * since. Serves synchronous callers of small metadata such as todo state;
 * unbounded records such as compaction summaries go through
 * {@link readLastTranscriptRecord}.
 */
export function readLastTranscriptRecordSync({
  sessionPath,
  recordType,
}: {
  sessionPath: string;
  recordType: DroidSessionEvent['type'];
}): string | null {
  const match = transcriptRecordMatch(
    recordType,
    z.object({ type: z.literal(recordType) }).passthrough()
  );
  const memoKey = latestRecordMemoKey('sync', sessionPath, recordType);
  let descriptor: number | undefined;
  try {
    descriptor = openTranscriptForReadSync(sessionPath);
    const fileDescriptor = descriptor;
    const stat = fs.fstatSync(fileDescriptor, { bigint: true });
    const size = Number(stat.size);
    const readBefore = (end: number, length: number): Buffer =>
      readBytesBeforeSync(fileDescriptor, end, length);
    const candidate = memoForFile(latestRecordMemos.get(memoKey), stat);
    const guard =
      candidate && readBefore(candidate.scannedBytes, candidate.guard.length);
    const rememberedBytes =
      candidate?.record &&
      readBefore(
        candidate.record.offset + candidate.record.length,
        candidate.record.length
      );
    const resumed =
      candidate &&
      guard &&
      memoBytesUnchanged(candidate, guard, rememberedBytes)
        ? candidate
        : undefined;
    const resumedRecord =
      resumed?.record && rememberedBytes
        ? { offset: resumed.record.offset, bytes: rememberedBytes }
        : undefined;
    // A read that returns fewer bytes than it asked for saw the file shorter
    // than the stat taken before the scan: a rewrite truncated it mid-scan.
    // The answer is still returned but not remembered, because the refilled
    // file can pass the checks after the scan when its timestamps are too
    // coarse to move.
    let shortRead = false;
    const remember = (newest: ScannedRecord | undefined): string | null => {
      if (!shortRead) {
        const tail = readBefore(size, LATEST_RECORD_MEMO_GUARD_BYTES);
        rememberLatestRecord(
          memoKey,
          stat,
          fs.fstatSync(fileDescriptor, { bigint: true }),
          tail,
          newest &&
            toRememberedRecord(
              newest.offset,
              newest.bytes,
              newest === resumedRecord ? resumed?.record?.digest : undefined
            )
        );
      }
      return newest ? decodeTranscriptRecord(newest.bytes) : null;
    };
    const scanStart = resumed?.scannedBytes ?? 0;
    if (scanStart === size) return remember(resumedRecord);

    const chunk = Buffer.allocUnsafe(TRANSCRIPT_REVERSE_SCAN_CHUNK_BYTES);
    const readMatchingRecord = (
      offset: number,
      end: number
    ): ScannedRecord | undefined => {
      const length = end - offset;
      if (length <= 0 || length > TRANSCRIPT_METADATA_RECORD_MAX_BYTES) {
        return undefined;
      }
      const bytes = readRecordAtOffsetSync({
        descriptor: fileDescriptor,
        offset,
        maxRecordBytes: length,
      });
      if (bytes?.length !== length) shortRead = true;
      return bytes && selectTranscriptRecord(bytes, match)
        ? { offset, bytes }
        : undefined;
    };

    let recordEnd = size;
    let searchEnd = size;
    while (searchEnd > scanStart) {
      const start = Math.max(
        scanStart,
        searchEnd - TRANSCRIPT_REVERSE_SCAN_CHUNK_BYTES
      );
      const requested = searchEnd - start;
      const bytesRead = fs.readSync(descriptor, chunk, 0, requested, start);
      if (bytesRead < requested) shortRead = true;
      const window = chunk.subarray(0, bytesRead);
      let index = window.lastIndexOf(0x0a);
      while (index >= 0) {
        const record = readMatchingRecord(start + index + 1, recordEnd);
        if (record) return remember(record);
        recordEnd = start + index;
        if (index === 0) break;
        index = window.lastIndexOf(0x0a, index - 1);
      }
      searchEnd = start;
    }
    return remember(readMatchingRecord(scanStart, recordEnd) ?? resumedRecord);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return null;
    throw error;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

/**
 * Read the last valid JSONL record of a given type, newest first, yielding to
 * the event loop between read chunks. Record size is unbounded because
 * compaction summaries embed environment context with no persisted cap. The
 * supplied schema validates each matching candidate and supplies the typed
 * result to the optional predicate without parsing the JSON twice.
 *
 * Like {@link readLastTranscriptRecordSync}, a later read of a file that has
 * only been appended to reads only the appended bytes, newest first, however
 * many there are. A predicate cannot be compared, so a caller that passes
 * `accept` names it with `memoKey`; without one the whole file is scanned each
 * time.
 */
export async function readLastTranscriptRecord<T extends { type: string }>({
  sessionPath,
  recordType,
  schema,
  accept,
  memoKey,
}: {
  sessionPath: string;
  recordType: T['type'] & DroidSessionEvent['type'];
  schema: TranscriptRecordSchema<T>;
  accept?: (record: T) => boolean;
  memoKey?: string;
}): Promise<T | null> {
  const match = transcriptRecordMatch(recordType, schema, accept);
  // The unfiltered lookup and each named predicate get their own memo, and an
  // unnamed predicate none.
  const key =
    accept === undefined
      ? latestRecordMemoKey('async', sessionPath, recordType)
      : memoKey === undefined
        ? undefined
        : latestRecordMemoKey(
            'async',
            sessionPath,
            recordType,
            `accept:${memoKey}`
          );
  let handle: fs.promises.FileHandle;
  try {
    handle = await openTranscriptForRead(sessionPath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    const size = Number(stat.size);
    const candidate =
      key === undefined
        ? undefined
        : memoForFile(latestRecordMemos.get(key), stat);
    const guard =
      candidate &&
      (await readBytesBefore(
        handle,
        candidate.scannedBytes,
        candidate.guard.length
      ));
    const rememberedBytes =
      candidate?.record &&
      (await readBytesBefore(
        handle,
        candidate.record.offset + candidate.record.length,
        candidate.record.length
      ));
    const resumed =
      candidate &&
      guard &&
      memoBytesUnchanged(candidate, guard, rememberedBytes)
        ? candidate
        : undefined;

    // Newest first, back to where the memo's scan ended or to the start of the
    // file. The visitor rejects when the file shrinks under it, so a scan that
    // a rewrite truncated is never remembered.
    const found: { newest?: RememberedRecord & { data: T } } = {};
    await visitTranscriptRecordBuffersReverseFromHandle(
      handle,
      (record, { offset }) => {
        const data = selectTranscriptRecord(record, match);
        if (data === null) return;
        found.newest = { ...toRememberedRecord(offset, record), data };
        return false;
      },
      { startByte: resumed?.scannedBytes ?? 0, endByte: size }
    );
    let newest = found.newest;
    if (newest === undefined && resumed?.record && rememberedBytes) {
      const data = selectTranscriptRecord(rememberedBytes, match);
      if (data !== null) newest = { ...resumed.record, data };
    }
    if (key !== undefined) {
      const tail = await readBytesBefore(
        handle,
        size,
        LATEST_RECORD_MEMO_GUARD_BYTES
      );
      rememberLatestRecord(
        key,
        stat,
        await handle.stat({ bigint: true }),
        tail,
        newest && {
          offset: newest.offset,
          length: newest.length,
          digest: newest.digest,
        }
      );
    }
    return newest?.data ?? null;
  } finally {
    await handle.close();
  }
}

function toAgentTurnOutcomeEvent(
  persisted: AgentTurnOutcomeRecord
): AgentTurnOutcomeEvent {
  const base = {
    type: persisted.type,
    turnId: persisted.turnId,
    reason: toKnownAgentTurnCompletionReason(persisted.reason),
  };
  switch (persisted.resultKind) {
    case 'structured':
      return {
        ...base,
        resultKind: AGENT_TURN_RESULT_KIND_BY_RECORD_VALUE.structured,
        result: persisted.result,
        schemaFingerprint: persisted.schemaFingerprint,
      };
    case 'text':
      return {
        ...base,
        resultKind: AGENT_TURN_RESULT_KIND_BY_RECORD_VALUE.text,
      };
    case 'null':
    default:
      return {
        ...base,
        resultKind: AGENT_TURN_RESULT_KIND_BY_RECORD_VALUE.null,
      };
  }
}

function* iterateTranscriptRecordBuffersSync(
  sessionPath: string
): Generator<Buffer> {
  let descriptor: number;
  try {
    descriptor = fs.openSync(
      sessionPath,
      fs.constants.O_RDONLY +
        getOptionalOpenFlag('O_NOFOLLOW') +
        getOptionalOpenFlag('O_NONBLOCK')
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    if (!fs.fstatSync(descriptor).isFile()) {
      throw new MetaError('Session transcript is not a regular file');
    }
    const chunk = Buffer.allocUnsafe(TRANSCRIPT_SCAN_CHUNK_BYTES);
    let carry: Buffer[] = [];
    while (true) {
      const bytesRead = fs.readSync(descriptor, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      let lineStart = 0;
      while (lineStart < bytesRead) {
        const newline = chunk.indexOf(0x0a, lineStart);
        if (newline === -1 || newline >= bytesRead) break;
        const segment = chunk.subarray(lineStart, newline);
        const record =
          carry.length > 0 ? Buffer.concat([...carry, segment]) : segment;
        carry = [];
        lineStart = newline + 1;
        if (record.length > 0) yield record;
      }
      if (lineStart < bytesRead) {
        carry.push(Buffer.from(chunk.subarray(lineStart, bytesRead)));
      }
    }
    if (carry.length > 0) yield Buffer.concat(carry);
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Fold one raw record into a cohort's outcome evidence. */
function collectAgentTurnOutcome(
  record: Buffer,
  turnIds: ReadonlySet<string>,
  found: Map<string, AgentTurnOutcomeScanResult>
): void {
  if (!mayContainJsonString(record, AGENT_TURN_OUTCOME_RECORD_TYPE)) return;
  let value: unknown;
  try {
    value = JSON.parse(decodeTranscriptRecord(record));
  } catch {
    // Historical transcripts can contain malformed unrelated lines.
    return;
  }
  if (
    !value ||
    typeof value !== 'object' ||
    !('type' in value) ||
    value.type !== 'agent_turn_outcome' ||
    !('turnId' in value) ||
    typeof value.turnId !== 'string' ||
    !turnIds.has(value.turnId)
  ) {
    return;
  }
  const previous = found.get(value.turnId);
  if (previous instanceof Error) return;
  let persisted: AgentTurnOutcomeRecord;
  try {
    persisted = mergeAgentTurnOutcomeRecord(previous?.persisted, value);
  } catch (error) {
    if (!(error instanceof SessionPathReadError)) throw error;
    found.set(value.turnId, error);
    return;
  }
  found.set(value.turnId, {
    persisted,
    event: toAgentTurnOutcomeEvent(persisted),
  });
}

/** Blocking scan for append-time conflict checks under the transcript lock. */
function scanAgentTurnOutcomeEventsSync(
  sessionPath: string,
  turnIds: ReadonlySet<string>
): Map<string, AgentTurnOutcomeScanResult> {
  const found = new Map<string, AgentTurnOutcomeScanResult>();
  if (turnIds.size === 0) return found;
  for (const record of iterateTranscriptRecordBuffersSync(sessionPath)) {
    collectAgentTurnOutcome(record, turnIds, found);
  }
  return found;
}

async function scanAgentTurnOutcomeEvents(
  sessionPath: string,
  turnIds: ReadonlySet<string>
): Promise<Map<string, AgentTurnOutcomeScanResult>> {
  const found = new Map<string, AgentTurnOutcomeScanResult>();
  if (turnIds.size === 0) return found;
  await visitTranscriptRecordBuffers(sessionPath, (record) => {
    collectAgentTurnOutcome(record, turnIds, found);
  });
  return found;
}

function readRegularTranscriptRevisionSync(
  sessionPath: string
): TranscriptRevision | undefined {
  try {
    const stat = fs.lstatSync(sessionPath, { bigint: true });
    if (!stat.isFile()) return undefined;
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    };
  } catch {
    // Revision checks only enable reuse. The transcript scan remains the
    // authority for missing-file and unsafe-path behavior.
    return undefined;
  }
}

function isSameTranscriptRevision(
  left: TranscriptRevision,
  right: TranscriptRevision
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function cacheMissingAgentTurnOutcomes({
  sessionPath,
  revision,
  scannedTurnIds,
  outcomes,
}: {
  sessionPath: string;
  revision: TranscriptRevision;
  scannedTurnIds: ReadonlySet<string>;
  outcomes: ReadonlyMap<string, AgentTurnOutcomeScanResult>;
}): void {
  // Scans of one transcript overlap once they yield, so a sibling may have
  // written evidence meanwhile. Evidence verified at this same revision stays
  // valid and is kept; evidence from any other revision is not merged.
  const live = missingAgentTurnOutcomesCache.get(sessionPath);
  const turnIds = new Set(
    live && isSameTranscriptRevision(live.revision, revision)
      ? live.turnIds
      : []
  );
  for (const turnId of scannedTurnIds) {
    if (outcomes.has(turnId)) continue;
    turnIds.delete(turnId);
    turnIds.add(turnId);
    if (turnIds.size > MAX_MISSING_AGENT_TURN_OUTCOME_IDS_PER_ENTRY) {
      const oldest = turnIds.values().next().value as string | undefined;
      if (oldest !== undefined) turnIds.delete(oldest);
    }
  }
  if (turnIds.size === 0) return;

  missingAgentTurnOutcomesCache.delete(sessionPath);
  missingAgentTurnOutcomesCache.set(sessionPath, { revision, turnIds });
  if (
    missingAgentTurnOutcomesCache.size >
    MAX_MISSING_AGENT_TURN_OUTCOME_CACHE_ENTRIES
  ) {
    const oldest = missingAgentTurnOutcomesCache.keys().next().value as
      | string
      | undefined;
    if (oldest !== undefined) missingAgentTurnOutcomesCache.delete(oldest);
  }
}

function repairTranscriptTail(sessionPath: string): void {
  let descriptor: number;
  try {
    descriptor = fs.openSync(
      sessionPath,
      fs.constants.O_RDWR +
        getOptionalOpenFlag('O_NOFOLLOW') +
        getOptionalOpenFlag('O_NONBLOCK')
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }

  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) {
      throw new MetaError('Session transcript is not a regular file');
    }
    if (stat.size === 0) return;

    const finalByte = Buffer.allocUnsafe(1);
    fs.readSync(descriptor, finalByte, 0, 1, stat.size - 1);
    if (finalByte[0] === 0x0a) return;

    const chunks: Buffer[] = [];
    const chunkSize = 64 * 1024;
    let position = stat.size;
    let recordStart = 0;
    while (position > 0) {
      const bytesToRead = Math.min(chunkSize, position);
      position -= bytesToRead;
      const chunk = Buffer.allocUnsafe(bytesToRead);
      fs.readSync(descriptor, chunk, 0, bytesToRead, position);
      const finalNewline = chunk.lastIndexOf(0x0a);
      if (finalNewline >= 0) {
        recordStart = position + finalNewline + 1;
        chunks.unshift(chunk.subarray(finalNewline + 1));
        break;
      }
      chunks.unshift(chunk);
    }
    const record = Buffer.concat(chunks).toString('utf8');
    let isCompleteRecord = true;
    try {
      JSON.parse(record);
    } catch {
      isCompleteRecord = false;
    }
    if (isCompleteRecord) {
      fs.writeSync(descriptor, Buffer.from('\n'), 0, 1, stat.size);
    } else {
      if (recordStart === 0) {
        throw new MetaError(
          'Session transcript begins with an incomplete event'
        );
      }
      fs.ftruncateSync(descriptor, recordStart);
    }
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Append one JSONL record and return it as written, without the newline. */
function appendSessionEvent(params: {
  sessionPath: string;
  event: unknown;
  fsync: boolean;
}): string {
  const record = escapeJsonLineSeparators(JSON.stringify(params.event));
  const serialized = Buffer.from(`${record}\n`);
  const descriptor = fs.openSync(
    params.sessionPath,
    fs.constants.O_APPEND +
      fs.constants.O_WRONLY +
      getOptionalOpenFlag('O_NOFOLLOW') +
      getOptionalOpenFlag('O_NONBLOCK'),
    0o600
  );
  try {
    if (!fs.fstatSync(descriptor).isFile()) {
      throw new MetaError('Session transcript is not a regular file');
    }
    writeCompleteBufferSync(descriptor, serialized);
    if (params.fsync) {
      fs.fsyncSync(descriptor);
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return record;
}

/** Parse one persisted transcript value when it is a message event. */
export function parsePersistedMessageEvent(
  value: unknown
): DroidMessageEvent | null {
  const parsed = parseTranscriptMessageRecord(value);
  if (!parsed) return null;
  // The shared reader validates the transcript record shape, including that
  // the payload has a persisted role and content. It deliberately does not
  // depend on the session model, so the payload type is reattached here.
  return parsed as DroidMessageEvent;
}

/** Parse one raw JSONL record when it contains a persisted message event. */
export function parsePersistedMessageRecord(
  record: Buffer
): DroidMessageEvent | null {
  const parsed = parseTranscriptMessageRecordBuffer(record);
  if (!parsed) return null;
  // Same boundary as `parsePersistedMessageEvent`: the shared reader validates
  // the transcript record shape but deliberately knows nothing about the
  // session message model, so the payload type is reattached here.
  return parsed as DroidMessageEvent;
}

const ID_KEY = Buffer.from('id');

function isJsonWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

/**
 * Read a top-level string id from one JSON object record without materializing
 * the rest of the payload. Nested `id` fields are deliberately ignored.
 */
export function readTranscriptRecordId(record: Buffer): string | undefined {
  let depth = 0;
  let escaped = false;
  let inString = false;
  for (let index = 0; index < record.length; index += 1) {
    const byte = record[index]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (byte === 0x5c) {
        escaped = true;
      } else if (byte === 0x22) {
        inString = false;
      }
      continue;
    }
    if (byte === 0x22) {
      if (
        depth === 1 &&
        record[index + 3] === 0x22 &&
        record.subarray(index + 1, index + 3).equals(ID_KEY)
      ) {
        let cursor = index + 4;
        while (cursor < record.length && isJsonWhitespace(record[cursor]!)) {
          cursor += 1;
        }
        if (record[cursor] !== 0x3a) continue;
        cursor += 1;
        while (cursor < record.length && isJsonWhitespace(record[cursor]!)) {
          cursor += 1;
        }
        if (record[cursor] !== 0x22) return undefined;
        const valueStart = cursor + 1;
        cursor = valueStart;
        let valueEscaped = false;
        while (cursor < record.length) {
          const valueByte = record[cursor]!;
          if (valueEscaped) {
            valueEscaped = false;
          } else if (valueByte === 0x5c) {
            valueEscaped = true;
          } else if (valueByte === 0x22) {
            return record.toString('utf8', valueStart, cursor);
          }
          cursor += 1;
        }
        return undefined;
      }
      inString = true;
    } else if (byte === 0x7b || byte === 0x5b) {
      depth += 1;
    } else if (byte === 0x7d || byte === 0x5d) {
      depth -= 1;
    }
  }
  return undefined;
}

function messageFingerprint(
  event: Pick<DroidMessageEvent, 'message' | 'tokens' | 'compactionSummaryId'>
): string {
  const encoded = canonicalJsonStringify({
    message: event.message,
    tokens: event.tokens,
    compactionSummaryId: event.compactionSummaryId,
  });
  return createHash('sha256').update(encoded).digest('hex');
}

function summarizeMessageEvent(
  event: DroidMessageEvent,
  source: { fingerprint: string } | { record: string }
): PersistedMessageSummary {
  return {
    ...source,
    timestamp: event.timestamp,
    ...(event.parentId ? { parentId: event.parentId } : {}),
    ...(event.seq !== undefined ? { seq: event.seq } : {}),
  };
}

function summaryFingerprint(summary: PersistedMessageSummary): string {
  if (summary.fingerprint !== undefined) return summary.fingerprint;
  // The record is this process's own JSON.stringify output of an event the
  // schema validated before the write; it re-enters through the same
  // persisted-message boundary as records read back from disk.
  const persisted: unknown = JSON.parse(summary.record);
  const event = parsePersistedMessageEvent(persisted);
  if (!event) {
    throw new MetaError('Existing session message is invalid');
  }
  const fingerprint = messageFingerprint(event);
  Object.assign(summary, { fingerprint, record: undefined });
  return fingerprint;
}

/**
 * Stamped with the revision read before the scan: a record another writer
 * appends while the scan runs leaves the file newer than the stamp, so the
 * next read rebuilds instead of trusting an index that may lack the record.
 */
function buildMessageIndexSync(
  sessionPath: string,
  revision: Pick<fs.Stats, 'size' | 'mtimeMs'>
): MessageIndexCacheEntry {
  const messagesById = new Map<string, PersistedMessageSummary[]>();
  let lastMessageId: string | undefined;
  let messageCount = 0;
  let maxSeq: number | undefined;
  for (const record of iterateTranscriptRecordBuffersSync(sessionPath)) {
    const event = parsePersistedMessageRecord(record);
    if (!event) continue;
    const summaries = messagesById.get(event.id) ?? [];
    summaries.push(
      summarizeMessageEvent(event, { fingerprint: messageFingerprint(event) })
    );
    messagesById.set(event.id, summaries);
    lastMessageId = event.id;
    messageCount += 1;
    if (event.seq !== undefined) {
      maxSeq = Math.max(maxSeq ?? -1, event.seq);
    }
  }
  return {
    size: revision.size,
    mtimeMs: revision.mtimeMs,
    ...(lastMessageId ? { lastMessageId } : {}),
    messageCount,
    ...(maxSeq !== undefined ? { maxSeq } : {}),
    messagesById,
  };
}

function readIndexedMessageSummarySync(
  sessionPath: string
): MessageIndexCacheEntry {
  const stat = fs.lstatSync(sessionPath);
  if (!stat.isFile()) {
    throw new MetaError('Session transcript is not a regular file');
  }
  const cached = messageIndexCache.get(sessionPath);
  if (cached?.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached;
  }
  const index = buildMessageIndexSync(sessionPath, stat);
  messageIndexCache.delete(sessionPath);
  messageIndexCache.set(sessionPath, index);
  if (messageIndexCache.size > MAX_MESSAGE_INDEX_CACHE_ENTRIES) {
    const oldest = messageIndexCache.keys().next().value as string | undefined;
    if (oldest) messageIndexCache.delete(oldest);
  }
  return index;
}

function updateMessageIndexAfterAppend({
  sessionPath,
  index,
  event,
  record,
}: {
  sessionPath: string;
  index: MessageIndexCacheEntry;
  event: DroidMessageEvent;
  record: string;
}): void {
  const stat = fs.lstatSync(sessionPath);
  const summary = summarizeMessageEvent(event, { record });
  const summaries = index.messagesById.get(event.id) ?? [];
  summaries.push(summary);
  index.messagesById.set(event.id, summaries);
  index.lastMessageId = event.id;
  index.messageCount += 1;
  if (event.seq !== undefined) {
    index.maxSeq = Math.max(index.maxSeq ?? -1, event.seq);
  }
  // Replace the retained record with its digest once the append has returned,
  // so the index never holds a session's transcript text for long.
  void setImmediate().then(() => summaryFingerprint(summary));
  messageIndexCache.delete(sessionPath);
  messageIndexCache.set(sessionPath, {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    lastMessageId: index.lastMessageId,
    messageCount: index.messageCount,
    ...(index.maxSeq !== undefined ? { maxSeq: index.maxSeq } : {}),
    messagesById: index.messagesById,
  });
}

function fsyncTranscript(sessionPath: string): void {
  const descriptor = fs.openSync(
    sessionPath,
    fs.constants.O_WRONLY +
      getOptionalOpenFlag('O_NOFOLLOW') +
      getOptionalOpenFlag('O_NONBLOCK')
  );
  try {
    if (!fs.fstatSync(descriptor).isFile()) {
      throw new MetaError('Session transcript is not a regular file');
    }
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Whether the transcript holds a message record with this id anywhere, read
 * from the index the append path dedupes against.
 */
export function hasTranscriptMessageSync(
  sessionPath: string,
  messageId: string
): boolean {
  return (
    fs.existsSync(sessionPath) &&
    readIndexedMessageSummarySync(sessionPath).messagesById.has(messageId)
  );
}

export function appendMessageEventToTranscriptSync(params: {
  sessionPath: string;
  event: DroidMessageEvent;
  fsync?: boolean;
  organizationIdToClaim?: string;
  additionalOrganizationIds?: readonly string[];
  airgapEnabled?: boolean;
}): { event: DroidMessageEvent; appended: boolean } {
  const hasRequestedParent = Object.hasOwn(params.event, 'parentId');
  const requested = parsePersistedMessageEvent(params.event);
  if (!requested) {
    throw new MetaError('Existing session message is invalid');
  }
  return withFileLockSync(`${params.sessionPath}.events.lock`, () => {
    repairTranscriptTail(params.sessionPath);
    if (
      requested.message.role === MessageRole.User &&
      params.organizationIdToClaim !== undefined
    ) {
      claimSessionOrganizationUnderLock({
        sessionPath: params.sessionPath,
        organizationId: params.organizationIdToClaim,
        additionalOrganizationIds: params.additionalOrganizationIds,
        airgapEnabled: params.airgapEnabled,
      });
    }
    const index = readIndexedMessageSummarySync(params.sessionPath);
    const existing = index.messagesById.get(requested.id);
    if (existing) {
      const requestedFingerprint = messageFingerprint(requested);
      for (const summary of existing) {
        if (
          summaryFingerprint(summary) !== requestedFingerprint ||
          (hasRequestedParent && summary.parentId !== requested.parentId)
        ) {
          throw new MetaError('Conflicting session message');
        }
      }
      if (params.fsync) fsyncTranscript(params.sessionPath);
      return {
        event: {
          ...requested,
          timestamp: existing[0].timestamp,
          ...(existing[0].parentId !== undefined
            ? { parentId: existing[0].parentId }
            : {}),
          ...(existing[0].seq !== undefined ? { seq: existing[0].seq } : {}),
        },
        appended: false,
      };
    }

    const parentId = hasRequestedParent
      ? requested.parentId
      : index.lastMessageId;
    // seq is derived, never counted in memory: the max() over what the file
    // already holds keeps it strictly increasing across legacy lines written
    // by older binaries and across fork prefix copies.
    // The desktop optimistic read (apps/desktop/src/main/readSessionFile.ts)
    // reads only the newest stamped rows and depends on two properties kept
    // here: stamped seqs never decrease in file order, and an id already in
    // the file is never appended again (the check above predates stamping).
    const seq = Math.max((index.maxSeq ?? -1) + 1, index.messageCount);
    const event: DroidMessageEvent = {
      ...requested,
      seq,
      ...(parentId ? { parentId } : {}),
    };
    const record = appendSessionEvent({
      sessionPath: params.sessionPath,
      event,
      fsync: params.fsync ?? false,
    });
    updateMessageIndexAfterAppend({
      sessionPath: params.sessionPath,
      index,
      event,
      record,
    });
    return { event, appended: true };
  });
}

export async function appendAgentTurnOutcomesToTranscript(params: {
  sessionPath: string;
  outcomes: Iterable<AgentTurnOutcomeEvent>;
}): Promise<void> {
  const outcomesByTurnId = new Map<string, AgentTurnOutcomeRecord>();
  for (const outcome of params.outcomes) {
    const parsed = parseAgentTurnOutcomeRecord(outcome);
    const serialized = `${escapeJsonLineSeparators(JSON.stringify(parsed))}\n`;
    if (Buffer.byteLength(serialized) > MAX_AGENT_TURN_OUTCOME_BYTES) {
      throw new MetaError('Agent turn outcome exceeds the 1 MiB limit');
    }
    const duplicate = outcomesByTurnId.get(parsed.turnId);
    if (duplicate && !isDeepStrictEqual(duplicate, parsed)) {
      throw new MetaError('Conflicting agent turn outcomes in append batch');
    }
    outcomesByTurnId.set(parsed.turnId, parsed);
  }

  withFileLockSync(`${params.sessionPath}.events.lock`, () => {
    repairTranscriptTail(params.sessionPath);
    const missing: AgentTurnOutcomeRecord[] = [];
    const existingOutcomes = scanAgentTurnOutcomeEventsSync(
      params.sessionPath,
      new Set(outcomesByTurnId.keys())
    );
    for (const outcome of outcomesByTurnId.values()) {
      const existing = existingOutcomes.get(outcome.turnId);
      if (existing instanceof Error) throw existing;
      if (existing) {
        if (!isDeepStrictEqual(existing.persisted, outcome)) {
          throw new MetaError('Conflicting agent turn outcome');
        }
        continue;
      }
      missing.push(outcome);
    }
    for (const outcome of missing) {
      appendSessionEvent({
        sessionPath: params.sessionPath,
        event: outcome,
        fsync: false,
      });
    }
    fsyncTranscript(params.sessionPath);
  });
}

/**
 * Scan one coalesced cohort, reusing cached misses only while the transcript
 * revision observed around the scan proves them current. The cohort is fixed
 * before the first await; callers arriving later start their own scan.
 */
async function readCoalescedAgentTurnOutcomes(
  sessionPath: string,
  turnIds: ReadonlySet<string>
): Promise<Map<string, AgentTurnOutcomeScanResult>> {
  const beforeRevision = readRegularTranscriptRevisionSync(sessionPath);
  const cached = missingAgentTurnOutcomesCache.get(sessionPath);
  let reusable =
    beforeRevision &&
    cached &&
    isSameTranscriptRevision(beforeRevision, cached.revision)
      ? cached
      : undefined;
  if (!reusable) missingAgentTurnOutcomesCache.delete(sessionPath);

  const turnIdsToScan = new Set<string>();
  for (const turnId of turnIds) {
    if (!reusable?.turnIds.has(turnId)) turnIdsToScan.add(turnId);
  }
  if (turnIdsToScan.size === 0) {
    const afterRevision = readRegularTranscriptRevisionSync(sessionPath);
    if (
      reusable &&
      beforeRevision &&
      afterRevision &&
      isSameTranscriptRevision(beforeRevision, afterRevision)
    ) {
      missingAgentTurnOutcomesCache.delete(sessionPath);
      missingAgentTurnOutcomesCache.set(sessionPath, reusable);
      return new Map<string, AgentTurnOutcomeScanResult>();
    }
    reusable = undefined;
    missingAgentTurnOutcomesCache.delete(sessionPath);
    for (const turnId of turnIds) turnIdsToScan.add(turnId);
  }

  let scannedTurnIds: ReadonlySet<string> = turnIdsToScan;
  let scanRevision = beforeRevision;
  let outcomes = await scanAgentTurnOutcomeEvents(sessionPath, scannedTurnIds);
  let afterRevision = readRegularTranscriptRevisionSync(sessionPath);
  if (
    reusable &&
    (!afterRevision ||
      !isSameTranscriptRevision(reusable.revision, afterRevision))
  ) {
    missingAgentTurnOutcomesCache.delete(sessionPath);
    scannedTurnIds = turnIds;
    scanRevision = readRegularTranscriptRevisionSync(sessionPath);
    outcomes = await scanAgentTurnOutcomeEvents(sessionPath, scannedTurnIds);
    afterRevision = readRegularTranscriptRevisionSync(sessionPath);
  }
  if (
    scanRevision &&
    afterRevision &&
    isSameTranscriptRevision(scanRevision, afterRevision)
  ) {
    cacheMissingAgentTurnOutcomes({
      sessionPath,
      revision: afterRevision,
      scannedTurnIds,
      outcomes,
    });
  } else {
    missingAgentTurnOutcomesCache.delete(sessionPath);
  }
  return outcomes;
}

/** Read a cohort's completion evidence in one transcript pass. */
export async function readAgentTurnOutcomesFromTranscript(params: {
  sessionPath: string;
  turnIds: ReadonlySet<string>;
}): Promise<Map<string, AgentTurnOutcomeEvent>> {
  if (params.turnIds.size === 0) return new Map();
  let pending = pendingAgentTurnOutcomeReads.get(params.sessionPath);
  if (!pending) {
    const turnIds = new Set<string>();
    // Let independent polling callbacks join before scanning; a microtask
    // would run between callbacks and make each poll reread the transcript.
    const result = setImmediate().then(() => {
      pendingAgentTurnOutcomeReads.delete(params.sessionPath);
      return readCoalescedAgentTurnOutcomes(params.sessionPath, turnIds);
    });
    pending = { turnIds, result };
    pendingAgentTurnOutcomeReads.set(params.sessionPath, pending);
  }
  for (const turnId of params.turnIds) pending.turnIds.add(turnId);
  const outcomes = await pending.result;
  const selected = new Map<string, AgentTurnOutcomeEvent>();
  for (const [turnId, outcome] of outcomes) {
    if (!params.turnIds.has(turnId)) continue;
    if (outcome instanceof Error) throw outcome;
    selected.set(turnId, outcome.event);
  }
  return selected;
}

/** Read a set of durable turn receipt ids through the canonical outcome reader. */
export async function readAgentTurnOutcomeTurnIdsFromTranscript(params: {
  sessionPath: string;
  turnIds: ReadonlySet<string>;
}): Promise<Set<string>> {
  return new Set((await readAgentTurnOutcomesFromTranscript(params)).keys());
}

/**
 * Blocking check for one turn's completion evidence, for a caller that must
 * not yield: during exit a lagging event loop can hold an async scan past the
 * transcript freeze.
 */
export function hasAgentTurnOutcomeInTranscriptSync(params: {
  sessionPath: string;
  turnId: string;
}): boolean {
  const outcome = scanAgentTurnOutcomeEventsSync(
    params.sessionPath,
    new Set([params.turnId])
  ).get(params.turnId);
  if (outcome instanceof Error) throw outcome;
  return outcome !== undefined;
}

export async function readAgentTurnOutcomeFromTranscript(params: {
  sessionPath: string;
  turnId: string;
}): Promise<AgentTurnOutcomeEvent | null> {
  const outcomes = await readAgentTurnOutcomesFromTranscript({
    sessionPath: params.sessionPath,
    turnIds: new Set([params.turnId]),
  });
  return outcomes.get(params.turnId) ?? null;
}
