import * as fs from 'fs';

import {
  CONTEXT_SESSION_BATCH_MAX_BYTES,
  CONTEXT_SESSION_BATCH_MAX_RECORDS,
  CONTEXT_SESSION_MAX_BYTES,
  CONTEXT_SESSION_RECORD_MAX_BYTES,
  ContextJsonlSchema,
} from '@factory/droid-sdk-core/protocol/context';
import { ContextApiError } from '@factory/droid-sdk-ext/node';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { withoutMovedSessionAuthor } from '@factory/utils/session';

import {
  hasErrorCode,
  isDefiniteRejection,
  isNotFound,
} from '@/services/space-sync/api';
import {
  TRANSCRIPT_PAUSE_MS,
  TRANSCRIPT_READ_ATTEMPTS,
  TRANSCRIPT_READ_CHUNK_BYTES,
  TRANSCRIPT_READ_GROWTH_BYTES,
  TRANSCRIPT_STOP_RESERVE_BYTES,
  TRANSCRIPT_SUMMARY_SAMPLE_BYTES,
  TRANSCRIPT_SYNC_EVENT_TYPE,
} from '@/services/space-sync/constants';
import {
  TranscriptPublishResult,
  TranscriptSyncReason,
  TranscriptSyncState,
} from '@/services/space-sync/enums';
import type { SpaceAttachment } from '@/services/space-sync/schema';
import type {
  SpaceSyncApi,
  TranscriptBatch,
} from '@/services/space-sync/types';

type PublishedTranscript = NonNullable<SpaceAttachment['transcript']>;

/** Complete records of a JSONL transcript; a trailing partial line is ignored. */
function splitCompleteRecords(content: string): string[] {
  const complete = content.slice(0, content.lastIndexOf('\n') + 1);
  return complete ? complete.slice(0, -1).split('\n') : [];
}

/** Index of the first record to send: the last published one, resent. */
function firstSentIndex(publishedSequence: bigint): number {
  return publishedSequence > 0 ? Number(publishedSequence) - 1 : 0;
}

/**
 * The complete records of a JSONL transcript file from index `from` on, in
 * one pass over the file. Records before it are only counted by their LF
 * bytes, never decoded or kept. Decoding each LF-terminated run of bytes on
 * its own matches decoding the whole file: UTF-8 never uses the LF byte
 * inside a character, so every LF is a decoder sync point and an invalid
 * sequence, decoded as U+FFFD, never spans one; a resent record thus keeps
 * its bytes. Re-reading the tail at offsets found while counting would
 * pick up the wrong bytes whenever an earlier line is rewritten in place in
 * between, as `rewriteSessionSummaryLine` does; `readConsistentTail` brackets
 * this read to catch that. `first` is `from`, or the record count when the
 * file holds fewer, so the file holds `first + records.length` records.
 */
async function readRecordsFrom(
  path: string,
  from: number,
  sizeHint: number
): Promise<{ first: number; records: string[] }> {
  const handle = await fs.promises.open(path, 'r');
  try {
    const buffer = Buffer.alloc(
      Math.min(
        TRANSCRIPT_READ_CHUNK_BYTES,
        sizeHint + TRANSCRIPT_READ_GROWTH_BYTES
      )
    );
    const records: string[] = [];
    let count = 0;
    // Bytes of the current record read so far, copied out of the reused
    // buffer; at end of file they are a trailing partial line.
    let pending: Buffer[] = [];
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      // Only an empty read is end of file; a short one is not.
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      let offset = 0;
      while (count < from) {
        const lf = chunk.indexOf(0x0a, offset);
        if (lf === -1) break;
        count += 1;
        offset = lf + 1;
      }
      if (count < from) continue;
      const kept = chunk.subarray(offset);
      const lastLf = kept.lastIndexOf(0x0a);
      if (lastLf === -1) {
        if (kept.length > 0) pending.push(Buffer.from(kept));
        continue;
      }
      pending.push(kept.subarray(0, lastLf + 1));
      for (const record of splitCompleteRecords(
        Buffer.concat(pending).toString('utf8')
      )) {
        records.push(record);
      }
      pending = [];
      const rest = kept.subarray(lastLf + 1);
      if (rest.length > 0) pending.push(Buffer.from(rest));
    }
    return { first: count, records };
  } finally {
    await handle.close();
  }
}

/** A transcript's first line: its bytes, and whether it is the summary row. */
type FirstLine = { bytes: number; summary: boolean };

/** Whether a complete line is the session's summary row, the row a write rewrites. */
function isSummaryLine(line: Buffer): boolean {
  try {
    const parsed: unknown = JSON.parse(line.toString('utf8'));
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      Reflect.get(parsed, 'type') === 'session_start'
    );
  } catch {
    return false;
  }
}

/**
 * A transcript's first line: the line a session rewrites in place when the
 * title or working directory changes, under `${path}.events.lock`, a lock a
 * reader must never take. Only its length shifts the bytes after it, so only
 * its length is measured. The read is `readRecordsFrom`'s, not
 * `readFirstJsonlLine`'s: that helper ends on a short read, which would let
 * two samples of a long line disagree. Its text is read too, to tell a
 * transcript from a legacy file whose summary sits below a preamble, since a
 * rewrite of that later line is invisible here. A line longer than one sample
 * is counted as the summary: a summary that long is reachable with a title
 * and cwd, while no transcript opens with a preamble that long, so this only
 * chooses the guarded read that the longer case needs. `undefined` while the
 * file has no complete first line.
 */
async function firstLine(path: string): Promise<FirstLine | undefined> {
  const handle = await fs.promises.open(path, 'r');
  try {
    const buffer = Buffer.alloc(TRANSCRIPT_SUMMARY_SAMPLE_BYTES);
    const first = await handle.read(buffer, 0, buffer.length, null);
    if (first.bytesRead === 0) return undefined;
    const newline = buffer.subarray(0, first.bytesRead).indexOf(0x0a);
    if (newline !== -1) {
      return {
        bytes: newline + 1,
        summary: isSummaryLine(buffer.subarray(0, newline)),
      };
    }
    let bytes = first.bytesRead;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) return undefined;
      const end = buffer.subarray(0, bytesRead).indexOf(0x0a);
      if (end !== -1) return { bytes: bytes + end + 1, summary: true };
      bytes += bytesRead;
    }
  } finally {
    await handle.close();
  }
}

/**
 * `read` the file at `path`, run only between two equal first-line lengths: a
 * different length moves every byte after that line, so what the read saw is
 * not the file's, while a length-preserving rewrite leaves every offset in
 * place. A read that never sees one stable line is refused rather than
 * returned, so the caller's next attempt reads again. `sampled` is a sample
 * the caller has already taken, so it pays for one only when it needs one.
 */
async function readStable<T>(
  path: string,
  sampled: FirstLine | undefined,
  read: (file: string) => Promise<T>
): Promise<T> {
  let before = sampled;
  for (let attempt = 1; ; attempt += 1) {
    const result = await read(path);
    const after = await firstLine(path);
    if (after?.bytes === before?.bytes) return result;
    if (attempt === TRANSCRIPT_READ_ATTEMPTS) {
      throw new MetaError('The transcript changed while it was being read', {
        reason: 'transcript_changed',
      });
    }
    before = after;
  }
}

/** `read` the file at `path`, run only between two equal first-line lengths. */
export async function readWhileStable<T>(
  path: string,
  read: (file: string) => Promise<T>
): Promise<T> {
  return await readStable(path, await firstLine(path), read);
}

/**
 * The transcript's whole record list, in one `readFile`, at `first` 0.
 *
 * `readFile` loops over chunks, so a rewrite landing mid-read can still tear a
 * record here. What it cannot do is start decoding in the wrong place:
 * `readRecordsFrom` counts the line breaks before `from` as it streams, and a
 * rewrite of an earlier line moves every byte after it, so that count lands
 * mid-record and the records after it are spliced from two versions. With
 * `from` 0 there is no prefix to count. That is why a preamble file, whose
 * rewritten row `firstLine` does not sample, takes this read: it keeps the
 * exposure every publish had before this change instead of the tail read's.
 */
async function readWhole(
  path: string
): Promise<{ first: number; records: string[] }> {
  const file = await fs.promises.readFile(path);
  return { first: 0, records: splitCompleteRecords(file.toString('utf8')) };
}

/**
 * The transcript's records from `from` on.
 *
 * The tail read is sound only while the row a write rewrites is the row
 * `firstLine` samples. That holds for every transcript this CLI writes, whose
 * summary is line 1, and there the read runs between two equal lengths. A
 * legacy file keeps its summary below a preamble (`allowPreamble`), and its
 * summary line, not line 1, is what a write replaces; sampling line 1 cannot
 * see that, so the tail read of such a file stitches two versions of it. Those
 * files keep the read every publish made before this change, `readWhole`,
 * which is one `readFile` of the file: it leaves that shape's exposure as it
 * was instead of making it worse.
 */
async function readConsistentTail(
  path: string,
  from: number,
  sizeHint: number
): Promise<{ first: number; records: string[] }> {
  const sampled = await firstLine(path);
  if (sampled && !sampled.summary) return await readWhole(path);
  return await readStable(path, sampled, (stablePath) =>
    readRecordsFrom(stablePath, from, sizeHint)
  );
}

function recordBytes(record: string): number {
  return Buffer.byteLength(`${record}\n`, 'utf8');
}

/**
 * Splits records into append batches that start at the last published
 * record. Resending that record makes the server verify that the local prefix
 * still matches before accepting new records. Record N is sequence N.
 * `records` holds the transcript's records from index `first` on, so the
 * transcript holds `first + records.length` records. `prepare` runs only on
 * records that are sent.
 */
function planRecordBatches(
  records: readonly string[],
  first: number,
  publishedSequence: bigint,
  prepare: (record: string, sequence: number) => string
): TranscriptBatch[] {
  const count = first + records.length;
  if (BigInt(count) < publishedSequence) {
    throw new MetaError(
      `The local transcript has ${count} records, but ${publishedSequence} are already published`,
      { reason: 'local_transcript_behind' }
    );
  }
  if (BigInt(count) === publishedSequence) return [];

  const batches: TranscriptBatch[] = [];
  let batchStart = firstSentIndex(publishedSequence);
  let batchRecords: string[] = [];
  let batchBytes = 0;
  const flush = () => {
    if (batchRecords.length === 0) return;
    batches.push({
      startSequence: String(batchStart + 1),
      contentJsonl: `${batchRecords.join('\n')}\n`,
    });
    batchStart += batchRecords.length;
    batchRecords = [];
    batchBytes = 0;
  };
  for (let index = batchStart; index < count; index += 1) {
    const record = prepare(records[index - first] ?? '', index + 1);
    const size = recordBytes(record);
    if (
      batchRecords.length === CONTEXT_SESSION_BATCH_MAX_RECORDS ||
      batchBytes + size > CONTEXT_SESSION_BATCH_MAX_BYTES
    ) {
      flush();
    }
    batchRecords.push(record);
    batchBytes += size;
  }
  flush();
  return batches;
}

function rejectInvalidRecord(record: string, sequence: number): string {
  const size = recordBytes(record);
  if (size > CONTEXT_SESSION_RECORD_MAX_BYTES) {
    throw new MetaError(
      `Record ${sequence} is ${size} bytes; the limit is ${CONTEXT_SESSION_RECORD_MAX_BYTES}`,
      { reason: 'record_too_large', index: sequence }
    );
  }
  if (!ContextJsonlSchema.safeParse(`${record}\n`).success) {
    throw new MetaError(`Record ${sequence} is not a JSON object`, {
      reason: 'invalid_record',
      index: sequence,
    });
  }
  return record;
}

/**
 * Plans the batches that publish a transcript's unpublished tail, refusing
 * any record the server would reject. Used by `droid space session push`.
 */
export function planTranscriptBatches(
  content: string,
  publishedSequence: bigint
): TranscriptBatch[] {
  return planRecordBatches(
    splitCompleteRecords(content),
    0,
    publishedSequence,
    rejectInvalidRecord
  );
}

/**
 * The Droid transcript's first record (`session_start`) is rewritten in place
 * when the title or working directory changes, so only its immutable fields
 * are published; otherwise the prefix check would fail after a rename.
 */
function stableSessionStart(record: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(record);
  } catch {
    return record;
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('type' in parsed) ||
    parsed.type !== 'session_start'
  ) {
    return record;
  }
  const stable: Record<string, unknown> = { type: 'session_start' };
  for (const key of ['id', 'parent', 'callingSessionId', 'callingToolUseId']) {
    const value: unknown = Reflect.get(parsed, key);
    if (typeof value === 'string') stable[key] = value;
  }
  return JSON.stringify(stable);
}

/**
 * Publishes a record the server accepts in place of one it would reject, so
 * later records keep their sequence numbers. Deterministic, so a retry after
 * a lost response resends identical bytes.
 */
function publishableDroidRecord(record: string, sequence: number): string {
  const candidate = sequence === 1 ? stableSessionStart(record) : record;
  if (ContextJsonlSchema.safeParse(`${candidate}\n`).success) return candidate;
  const bytes = Buffer.byteLength(candidate, 'utf8');
  return JSON.stringify({
    type: 'omitted_record',
    reason:
      bytes + 1 > CONTEXT_SESSION_RECORD_MAX_BYTES ? 'too_large' : 'invalid',
    bytes,
  });
}

/**
 * Bytes the server holds for records `from` + 1 through `to`, as they are
 * published. `records` holds the transcript's records from index `first` on.
 */
function publishedBytes(
  records: readonly string[],
  first: number,
  from: number,
  to: number
): number {
  let bytes = 0;
  for (let index = from; index < to; index += 1) {
    bytes += recordBytes(
      publishableDroidRecord(records[index - first] ?? '', index + 1)
    );
  }
  return bytes;
}

/**
 * At least the bytes the server holds for records 1 through `to`, published
 * before this run, counted from local records. A move may since have
 * attributed an owner message the server holds without its author, so such a
 * record counts as the larger of the two. The author lengthens it, unless it
 * pushes the record past the record limit, which would now publish it as a
 * short `omitted_record`.
 */
function heldBytesThrough(
  records: readonly string[],
  first: number,
  to: number
): number {
  let bytes = 0;
  for (let index = 0; index < to; index += 1) {
    const record = records[index - first] ?? '';
    const published = publishableDroidRecord(record, index + 1);
    const unattributed =
      published === record ? undefined : withoutMovedSessionAuthor(record);
    bytes += Math.max(
      recordBytes(published),
      unattributed === undefined
        ? 0
        : recordBytes(publishableDroidRecord(unattributed, index + 1))
    );
  }
  return bytes;
}

function transcriptSyncNote(
  state: TranscriptSyncState,
  reason: TranscriptSyncReason,
  time: string
): string {
  if (reason === TranscriptSyncReason.SizeLimit) {
    return `This transcript reached the Shared File Space's size limit at ${time} and stops updating here.`;
  }
  return state === TranscriptSyncState.Resumed
    ? `Cloud Sync was turned back on at ${time}; this transcript updates again, including what was written while it was off.`
    : `Cloud Sync was turned off at ${time}; this transcript stops updating here.`;
}

/**
 * The line that tells readers of a transcript's published copy why it
 * paused, resumed or stopped, so a copy that ends early says whether that
 * was on purpose. The session's own loaders skip it, like every line that
 * is not a message.
 */
export function createTranscriptSyncRecord(
  state: TranscriptSyncState,
  reason: TranscriptSyncReason,
  at = new Date()
): string {
  const timestamp = at.toISOString();
  return JSON.stringify({
    type: TRANSCRIPT_SYNC_EVENT_TYPE,
    timestamp,
    state,
    reason,
    note: transcriptSyncNote(state, reason, timestamp),
  });
}

/**
 * How many of `records` come through the last `paused` line among them, or 0
 * when the latest `transcript_sync` line among them is not one. Lines before
 * a paused line were written while Cloud Sync was on.
 */
function recordsThroughLastPause(records: readonly string[]): number {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index] ?? '';
    if (!record.includes(`"${TRANSCRIPT_SYNC_EVENT_TYPE}"`)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(record);
    } catch {
      continue;
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Reflect.get(parsed, 'type') !== TRANSCRIPT_SYNC_EVENT_TYPE
    ) {
      continue;
    }
    return Reflect.get(parsed, 'state') === TranscriptSyncState.Paused
      ? index + 1
      : 0;
  }
  return 0;
}

/**
 * Publishing stops for the rest of the process when retrying cannot succeed:
 * a published record changed locally, or the registration belongs to another
 * parent. A transcript that is merely shorter is not permanent: the session
 * truncates it while rewriting it. Nor is a refusal, which only pauses: the
 * organization can turn transcripts or shared folders back on.
 */
function publishFailureReason(error: unknown): unknown {
  return error instanceof MetaError
    ? (error.metadata as { reason?: unknown } | undefined)?.reason
    : undefined;
}

function isRefusal(error: unknown): boolean {
  return isDefiniteRejection(error) && error.status === 403;
}

function isPermanentPublishFailure(error: unknown): boolean {
  if (error instanceof MetaError) {
    return publishFailureReason(error) === 'space_not_found';
  }
  if (hasErrorCode(error, 'sequence_gap')) return false;
  return (
    isDefiniteRejection(error) && ![401, 404, 408, 429].includes(error.status)
  );
}

/**
 * Publishes local Droid transcripts to one space's session records. Keeps
 * the published sequence and last-seen file size in memory, so an unchanged
 * transcript costs one `stat` per call.
 */
export class TranscriptPublisher {
  /**
   * What each transcript last published from: the file's size and mtime,
   * whether only lines through its last paused line were eligible, and the
   * bytes the server holds once known.
   */
  private readonly published = new Map<
    string,
    {
      size: number;
      mtimeMs: number;
      lastSequence: bigint;
      throughLastPause: boolean;
      bytes?: number;
    }
  >();

  private readonly stopped = new Set<string>();

  /** When each session refused by the server is tried again. */
  private readonly pausedUntil = new Map<string, number>();

  /** Size and mtime of transcripts last seen shorter than the published one. */
  private readonly behind = new Map<
    string,
    { size: number; mtimeMs: number }
  >();

  private readonly inFlight = new Map<
    string,
    Promise<TranscriptPublishResult>
  >();

  private readonly spaceId: string;

  private readonly api: SpaceSyncApi;

  private readonly maxSessionBytes: number;

  constructor(
    spaceId: string,
    api: SpaceSyncApi,
    { maxSessionBytes = CONTEXT_SESSION_MAX_BYTES } = {}
  ) {
    this.spaceId = spaceId;
    this.api = api;
    this.maxSessionBytes = maxSessionBytes;
  }

  /**
   * Concurrent calls for the same session share one run. `mayContinue` is
   * asked before each append, so a run stops between batches once it says no.
   * `throughLastPause` publishes only the lines through the transcript's last
   * paused line, which were written while Cloud Sync was on, for a session
   * whose Cloud Sync is now off.
   */
  publish(
    sessionId: string,
    transcript: PublishedTranscript,
    mayContinue: () => boolean = () => true,
    { throughLastPause = false }: { throughLastPause?: boolean } = {}
  ): Promise<TranscriptPublishResult> {
    return this.shareRun(sessionId, () =>
      this.publishNow(sessionId, transcript, mayContinue, throughLastPause)
    );
  }

  /**
   * Waits out any run in flight, which may have read the transcript before
   * its last records, then publishes what the transcript holds now, unless
   * `mayContinue` says no by then.
   */
  async publishLatest(
    sessionId: string,
    transcript: PublishedTranscript,
    mayContinue: () => boolean
  ): Promise<TranscriptPublishResult> {
    let running = this.inFlight.get(sessionId);
    while (running) {
      await running.catch(() => undefined);
      running = this.inFlight.get(sessionId);
    }
    if (!mayContinue()) return TranscriptPublishResult.Unchanged;
    return await this.publish(sessionId, transcript, mayContinue);
  }

  /** Ends every pause at once, for when the organization's policy changed. */
  resume(): void {
    this.pausedUntil.clear();
  }

  private isPaused(sessionId: string): boolean {
    return (this.pausedUntil.get(sessionId) ?? 0) > Date.now();
  }

  private pause(sessionId: string, error: unknown): TranscriptPublishResult {
    this.published.delete(sessionId);
    this.pausedUntil.set(sessionId, Date.now() + TRANSCRIPT_PAUSE_MS);
    logWarn('[SpaceSync] Paused publishing a session transcript', {
      contextId: this.spaceId,
      reason:
        error instanceof ContextApiError
          ? (error.code ?? String(error.status))
          : String(error),
    });
    return TranscriptPublishResult.Paused;
  }

  /** Joins the session's run in flight, or starts one with `start`. */
  private shareRun(
    sessionId: string,
    start: () => Promise<TranscriptPublishResult>
  ): Promise<TranscriptPublishResult> {
    const running = this.inFlight.get(sessionId);
    if (running) return running;
    const run = start().finally(() => {
      this.inFlight.delete(sessionId);
    });
    this.inFlight.set(sessionId, run);
    return run;
  }

  private async publishNow(
    sessionId: string,
    transcript: PublishedTranscript,
    mayContinue: () => boolean,
    throughLastPause: boolean
  ): Promise<TranscriptPublishResult> {
    if (this.stopped.has(sessionId)) return TranscriptPublishResult.Stopped;
    if (this.isPaused(sessionId)) return TranscriptPublishResult.Paused;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(transcript.path);
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT')
        return TranscriptPublishResult.Unchanged;
      throw error;
    }
    const known = this.published.get(sessionId);
    if (
      known &&
      known.size === stat.size &&
      known.mtimeMs === stat.mtimeMs &&
      known.throughLastPause === throughLastPause
    ) {
      return TranscriptPublishResult.Unchanged;
    }
    const behind = this.behind.get(sessionId);
    if (
      behind &&
      behind.size === stat.size &&
      behind.mtimeMs === stat.mtimeMs
    ) {
      return TranscriptPublishResult.LocalBehind;
    }
    this.behind.delete(sessionId);
    try {
      const publishedSequence =
        known?.lastSequence ??
        (await this.ensureRegistered(sessionId, transcript.parentSessionId));
      if (publishedSequence === undefined)
        return TranscriptPublishResult.WaitingForParent;
      const start = Number(publishedSequence);
      // Summing the bytes the server holds needs every record, but only on
      // the first publish in this process. After it, the records before the
      // last published one, which is resent, are only counted.
      const read = await readConsistentTail(
        transcript.path,
        known?.bytes === undefined ? 0 : firstSentIndex(publishedSequence),
        stat.size
      );
      const { first } = read;
      let { records } = read;
      if (throughLastPause) {
        // A transcript_sync line before the records read precedes the last
        // published record, so it leaves nothing new to publish either way.
        records = records.slice(0, recordsThroughLastPause(records));
        if (first + records.length <= start) {
          this.published.set(sessionId, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            lastSequence: publishedSequence,
            throughLastPause,
            bytes: known?.bytes,
          });
          return TranscriptPublishResult.Unchanged;
        }
      }
      const heldBytes =
        known?.bytes ??
        (first + records.length >= start
          ? heldBytesThrough(records, first, start)
          : 0);
      // The copy ends with a line saying it stopped, in room kept for it,
      // before the server would refuse the next record for good.
      let room =
        this.maxSessionBytes - TRANSCRIPT_STOP_RESERVE_BYTES - heldBytes;
      let reachesLimit = false;
      for (let index = start; index < first + records.length; index += 1) {
        const size = recordBytes(
          publishableDroidRecord(records[index - first] ?? '', index + 1)
        );
        if (size > room) {
          records = [
            ...records.slice(0, index - first),
            createTranscriptSyncRecord(
              TranscriptSyncState.Stopped,
              TranscriptSyncReason.SizeLimit
            ),
          ];
          reachesLimit = true;
          break;
        }
        room -= size;
      }
      let batches = planRecordBatches(
        records,
        first,
        publishedSequence,
        publishableDroidRecord
      );
      let lastSequence = publishedSequence;
      let sent = 0;
      for (let index = 0; index < batches.length; index += 1) {
        if (!mayContinue()) break;
        let appended: { lastSequence: string };
        try {
          appended = await this.api.appendSession(sessionId, batches[index]);
        } catch (error) {
          // The last published record may be an owner message a move has
          // since attributed; resend it as published. The shorter record can
          // move the first batch's boundary, so the rest follows the new plan.
          const unattributed =
            index === 0 && start > 0 && hasErrorCode(error, 'sequence_conflict')
              ? withoutMovedSessionAuthor(records[start - 1 - first] ?? '')
              : undefined;
          if (unattributed === undefined) throw error;
          batches = planRecordBatches(
            records,
            first,
            publishedSequence,
            (record, sequence) =>
              publishableDroidRecord(
                sequence === start ? unattributed : record,
                sequence
              )
          );
          if (!mayContinue()) break;
          appended = await this.api.appendSession(sessionId, batches[0]);
        }
        lastSequence = BigInt(appended.lastSequence);
        sent += 1;
      }
      const bytes =
        heldBytes + publishedBytes(records, first, start, Number(lastSequence));
      if (reachesLimit && sent === batches.length) {
        this.stop(
          sessionId,
          new Error('The transcript reached its size limit')
        );
        return TranscriptPublishResult.Stopped;
      }
      // A run cut short keeps no file state, so the next one reads the rest.
      this.published.set(
        sessionId,
        sent === batches.length
          ? {
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              lastSequence,
              throughLastPause,
              bytes,
            }
          : { size: -1, mtimeMs: -1, lastSequence, throughLastPause, bytes }
      );
      return sent > 0
        ? TranscriptPublishResult.Published
        : TranscriptPublishResult.Unchanged;
    } catch (error) {
      this.published.delete(sessionId);
      if (publishFailureReason(error) === 'local_transcript_behind') {
        this.behind.set(sessionId, { size: stat.size, mtimeMs: stat.mtimeMs });
        return TranscriptPublishResult.LocalBehind;
      }
      if (isRefusal(error)) return this.pause(sessionId, error);
      if (!isPermanentPublishFailure(error)) throw error;
      this.stop(sessionId, error);
      return TranscriptPublishResult.Stopped;
    }
  }

  private stop(sessionId: string, error: unknown): void {
    this.stopped.add(sessionId);
    logWarn('[SpaceSync] Stopped publishing a session transcript', {
      contextId: this.spaceId,
      reason:
        error instanceof ContextApiError
          ? (error.code ?? String(error.status))
          : error instanceof Error
            ? error.message
            : String(error),
    });
  }

  /** Returns the published sequence, or `undefined` while the parent is unregistered. */
  private async ensureRegistered(
    sessionId: string,
    parentSessionId: string | undefined
  ): Promise<bigint | undefined> {
    try {
      return BigInt((await this.api.getSession(sessionId)).lastSequence);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    try {
      return BigInt(
        (await this.api.registerSession(sessionId, parentSessionId))
          .lastSequence
      );
    } catch (error) {
      if (!isNotFound(error)) throw error;
      if (parentSessionId) return undefined;
      throw new MetaError('The space no longer exists', {
        reason: 'space_not_found',
        cause: error,
      });
    }
  }
}
