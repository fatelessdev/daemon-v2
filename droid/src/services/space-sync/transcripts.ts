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

import {
  hasErrorCode,
  isDefiniteRejection,
  isNotFound,
} from '@/services/space-sync/api';
import {
  TRANSCRIPT_PAUSE_MS,
  TRANSCRIPT_STOP_RESERVE_BYTES,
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

function recordBytes(record: string): number {
  return Buffer.byteLength(`${record}\n`, 'utf8');
}

/**
 * Splits records into append batches that start at the last published
 * record. Resending that record makes the server verify that the local prefix
 * still matches before accepting new records. Record N is sequence N.
 * `prepare` runs only on records that are sent.
 */
function planRecordBatches(
  records: readonly string[],
  publishedSequence: bigint,
  prepare: (record: string, sequence: number) => string
): TranscriptBatch[] {
  if (BigInt(records.length) < publishedSequence) {
    throw new MetaError(
      `The local transcript has ${records.length} records, but ${publishedSequence} are already published`,
      { reason: 'local_transcript_behind' }
    );
  }
  if (BigInt(records.length) === publishedSequence) return [];

  const batches: TranscriptBatch[] = [];
  let batchStart = publishedSequence > 0 ? Number(publishedSequence) - 1 : 0;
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
  for (let index = batchStart; index < records.length; index += 1) {
    const record = prepare(records[index] ?? '', index + 1);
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

/** Bytes the server holds for records `from` + 1 through `to`, as they are published. */
function publishedBytes(
  records: readonly string[],
  from: number,
  to: number
): number {
  let bytes = 0;
  for (let index = from; index < to; index += 1) {
    bytes += recordBytes(
      publishableDroidRecord(records[index] ?? '', index + 1)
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
    return `This transcript reached the shared folder's size limit at ${time} and stops updating here.`;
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
 * How many records the transcript has through its last `paused` line, or 0
 * when its latest `transcript_sync` line is not one. Lines before a paused
 * line were written while Cloud Sync was on.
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
      const file = await fs.promises.readFile(transcript.path);
      // Invalid UTF-8 decodes to U+FFFD, which keeps the output deterministic.
      const content = file
        .subarray(0, file.lastIndexOf(0x0a) + 1)
        .toString('utf8');
      let records = splitCompleteRecords(content);
      const start = Number(publishedSequence);
      if (throughLastPause) {
        records = records.slice(0, recordsThroughLastPause(records));
        if (records.length <= start) {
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
        (records.length >= start ? publishedBytes(records, 0, start) : 0);
      // The copy ends with a line saying it stopped, in room kept for it,
      // before the server would refuse the next record for good.
      let room =
        this.maxSessionBytes - TRANSCRIPT_STOP_RESERVE_BYTES - heldBytes;
      let reachesLimit = false;
      for (let index = start; index < records.length; index += 1) {
        const size = recordBytes(
          publishableDroidRecord(records[index] ?? '', index + 1)
        );
        if (size > room) {
          records = [
            ...records.slice(0, index),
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
      const batches = planRecordBatches(
        records,
        publishedSequence,
        publishableDroidRecord
      );
      let lastSequence = publishedSequence;
      let sent = 0;
      for (const batch of batches) {
        if (!mayContinue()) break;
        lastSequence = BigInt(
          (await this.api.appendSession(sessionId, batch)).lastSequence
        );
        sent += 1;
      }
      const bytes =
        heldBytes + publishedBytes(records, start, Number(lastSequence));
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
