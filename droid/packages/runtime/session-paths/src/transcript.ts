import fs from 'fs';
import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { MessageSequenceSchema } from '@factory/droid-sdk-core/protocol/sessionV2';

import {
  SessionPathReadError,
  SessionTranscriptAbortedError,
  SessionTranscriptDeadlineError,
} from './errors.ts';

import type {
  AgentTurnOutcomeRecord,
  TranscriptMessageRecord,
  TranscriptRecordLocation,
  TranscriptRecordScanOptions,
  TranscriptScanOptions,
} from './types.ts';

const TRANSCRIPT_SCAN_CHUNK_BYTES = 1024 * 1024;

/** POSIX-only open flags are absent on Windows. */
function getOptionalTranscriptOpenFlag(
  flag: 'O_NOFOLLOW' | 'O_NONBLOCK'
): number {
  const constants: Record<string, number> = fs.constants;
  const value = constants[flag];
  return typeof value === 'number' ? value : 0;
}

function checkScanBounds(options: TranscriptScanOptions | undefined): void {
  if (!options) return;
  if (options.signal?.aborted) {
    throw new SessionTranscriptAbortedError();
  }
  if (options.deadlineAtMs !== undefined) {
    const now = options.now ?? Date.now;
    if (now() >= options.deadlineAtMs) {
      throw new SessionTranscriptDeadlineError();
    }
  }
}

/**
 * Open a transcript for reading: symlinks are refused and the target must be
 * a regular file. Callers that read several parts of one transcript share the
 * handle, so an atomic replace of the path cannot mix two file versions.
 */
export async function openTranscriptForRead(
  sessionPath: string
): Promise<fs.promises.FileHandle> {
  const handle = await fs.promises.open(
    sessionPath,
    fs.constants.O_RDONLY +
      getOptionalTranscriptOpenFlag('O_NOFOLLOW') +
      getOptionalTranscriptOpenFlag('O_NONBLOCK')
  );
  try {
    if (!(await handle.stat()).isFile()) {
      throw new SessionPathReadError(
        'Session transcript is not a regular file'
      );
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
  return handle;
}

/**
 * Visit raw JSONL records with one reusable read buffer.
 *
 * The supplied Buffer is valid only for the duration of the callback. This is
 * intended for bounded projections that can reject most large records from
 * their byte prefix without allocating a JavaScript string for each payload.
 * Returning `false` from the visitor ends the scan.
 *
 * A missing transcript is not an error: the scan simply visits nothing.
 *
 * `startByte`/`endByte` limit the scan to `[startByte, endByte)`; a record the
 * range cuts short is visited as unterminated. `startByte` must be a record
 * start.
 */
export async function visitTranscriptRecordBuffers(
  sessionPath: string,
  visitor: (
    record: Buffer,
    location: TranscriptRecordLocation
  ) => boolean | void,
  options?: TranscriptRecordScanOptions & { maxRecordBytes?: number }
): Promise<void> {
  checkScanBounds(options);
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await openTranscriptForRead(sessionPath);

    const chunk = Buffer.allocUnsafe(TRANSCRIPT_SCAN_CHUNK_BYTES);
    const endByte = options?.endByte ?? Number.POSITIVE_INFINITY;
    let position = options?.startByte ?? 0;
    let recordOffset = position;
    let carry: Buffer[] = [];
    let carryBytes = 0;
    let oversized = false;
    const maxRecordBytes = options?.maxRecordBytes ?? Number.POSITIVE_INFINITY;
    while (position < endByte) {
      checkScanBounds(options);
      const { bytesRead } = await handle.read(
        chunk,
        0,
        Math.min(chunk.length, endByte - position),
        position
      );
      // The bounds can be crossed while the read is in flight, so nothing that
      // this read produced - including the trailing record flushed after the
      // final empty read - may reach the visitor before they are rechecked.
      checkScanBounds(options);
      if (bytesRead === 0) break;
      const chunkStart = position;
      position += bytesRead;

      let recordStart = 0;
      while (recordStart < bytesRead) {
        const newline = chunk.indexOf(0x0a, recordStart);
        if (newline === -1 || newline >= bytesRead) break;
        const suffix = chunk.subarray(recordStart, newline);
        const record =
          oversized || carryBytes + suffix.length > maxRecordBytes
            ? undefined
            : carry.length === 0
              ? suffix
              : Buffer.concat([...carry, suffix]);
        carry = [];
        carryBytes = 0;
        oversized = false;
        const offset = recordOffset;
        recordOffset = chunkStart + newline + 1;
        if (record !== undefined && record.length > 0) {
          // Bracketed: scanning a chunk can outlast the bounds with no read in
          // between, and every exit after the callback must observe them.
          checkScanBounds(options);
          const stop = visitor(record, { offset, terminated: true }) === false;
          checkScanBounds(options);
          if (stop) return;
        }
        recordStart = newline + 1;
      }
      if (recordStart < bytesRead) {
        // The read buffer is reused, so only the unfinished tail is copied.
        const tail = chunk.subarray(recordStart, bytesRead);
        if (!oversized && carryBytes + tail.length <= maxRecordBytes) {
          carry.push(Buffer.from(tail));
          carryBytes += tail.length;
        } else {
          carry = [];
          carryBytes = 0;
          oversized = true;
        }
      }
    }
    if (carry.length > 0) {
      const record = carry.length === 1 ? carry[0]! : Buffer.concat(carry);
      if (record.length > 0) {
        checkScanBounds(options);
        visitor(record, { offset: recordOffset, terminated: false });
        // The flushed record is ordinary callback work, so it ends the scan on
        // the same terms as an inline one: whether the transcript happens to
        // end in a newline must not change what the caller receives.
        checkScanBounds(options);
      }
    }
  } catch (error) {
    // A transcript that has not been written yet reads as empty.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  } finally {
    await handle?.close();
  }
}

/**
 * {@link visitTranscriptRecordBuffersReverse} over a transcript the caller
 * opened with {@link openTranscriptForRead}. The handle stays open.
 *
 * `startByte`/`endByte` limit the scan to `[startByte, endByte)`, newest
 * first; `endByte` defaults to the file's size. `startByte` must be a record
 * start, and the oldest record in the range is visited at that offset.
 */
export async function visitTranscriptRecordBuffersReverseFromHandle(
  handle: fs.promises.FileHandle,
  visitor: (
    record: Buffer,
    location: TranscriptRecordLocation
  ) => boolean | void,
  options?: TranscriptRecordScanOptions
): Promise<void> {
  checkScanBounds(options);
  const startByte = options?.startByte ?? 0;

  const chunk = Buffer.allocUnsafe(TRANSCRIPT_SCAN_CHUNK_BYTES);
  let position = options?.endByte ?? (await handle.stat()).size;
  let suffix: Buffer[] = [];
  // Only the newest record can lack a closing newline, so every record found
  // after the first newline is terminated.
  let sawNewline = false;
  while (position > startByte) {
    checkScanBounds(options);
    const start = Math.max(startByte, position - chunk.length);
    const requested = position - start;
    // A short read must not be treated as a whole chunk: the window is
    // anchored at `start`, so partial fills would misplace record bounds.
    let filled = 0;
    while (filled < requested) {
      const { bytesRead } = await handle.read(
        chunk,
        filled,
        requested - filled,
        start + filled
      );
      if (bytesRead === 0) {
        throw new SessionPathReadError('Session file shrank while being read');
      }
      filled += bytesRead;
    }
    // The bounds can be crossed while the read is in flight, so nothing that
    // this read produced - including the leading record flushed after the
    // loop - may reach the visitor before they are rechecked.
    checkScanBounds(options);
    const window = chunk.subarray(0, requested);
    let recordEnd = requested;
    for (let index = requested - 1; index >= 0; index -= 1) {
      if (window[index] !== 0x0a) continue;
      const segment = window.subarray(index + 1, recordEnd);
      const record =
        suffix.length === 0 ? segment : Buffer.concat([segment, ...suffix]);
      suffix = [];
      const terminated = sawNewline;
      sawNewline = true;
      if (record.length > 0) {
        // Bracketed: scanning a chunk can outlast the bounds with no read in
        // between, and every exit after the callback must observe them. A
        // leading newline ends the reverse scan here, with no flush to come.
        checkScanBounds(options);
        const stop =
          visitor(record, { offset: start + index + 1, terminated }) === false;
        checkScanBounds(options);
        if (stop) return;
      }
      recordEnd = index;
    }
    if (recordEnd > 0) {
      suffix.unshift(Buffer.from(window.subarray(0, recordEnd)));
    }
    position = start;
  }
  if (suffix.length > 0) {
    const record = suffix.length === 1 ? suffix[0]! : Buffer.concat(suffix);
    if (record.length > 0) {
      checkScanBounds(options);
      visitor(record, { offset: startByte, terminated: sawNewline });
      // The flushed record is ordinary callback work, so it ends the scan on
      // the same terms as an inline one: whether the transcript happens to
      // end in a newline must not change what the caller receives.
      checkScanBounds(options);
    }
  }
}

/**
 * Visit raw JSONL records from newest to oldest with bounded read buffers.
 *
 * Records spanning chunks are materialized individually, but transcript
 * history is never retained as one buffer.
 */
export async function visitTranscriptRecordBuffersReverse(
  sessionPath: string,
  visitor: (
    record: Buffer,
    location: TranscriptRecordLocation
  ) => boolean | void,
  options?: TranscriptScanOptions
): Promise<void> {
  checkScanBounds(options);
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await openTranscriptForRead(sessionPath);
    await visitTranscriptRecordBuffersReverseFromHandle(
      handle,
      visitor,
      options
    );
  } catch (error) {
    // A transcript that has not been written yet reads as empty.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  } finally {
    await handle?.close();
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const TranscriptMessagePayloadShapeSchema = z
  .object({
    role: z.enum(['user', 'assistant']),
    content: z.union([z.string(), z.array(z.unknown())]),
  })
  .passthrough();

/**
 * The payload's full schema belongs to the message model, not to the
 * transcript file format, so only the fields the format relies on are checked
 * and the original payload object is kept untouched.
 */
const TranscriptMessagePayloadSchema = z.custom<
  TranscriptMessageRecord['message']
>((value) => TranscriptMessagePayloadShapeSchema.safeParse(value).success);

const TranscriptMessageRecordSchema: z.ZodType<TranscriptMessageRecord> =
  z.object({
    type: z.literal('message'),
    id: z.string().min(1),
    parentId: z.string().min(1).optional(),
    seq: MessageSequenceSchema.optional(),
    timestamp: z.string().min(1),
    message: TranscriptMessagePayloadSchema,
    tokens: z.number().optional(),
    compactionSummaryId: z.string().optional(),
  });

const AgentTurnOutcomeBaseSchema = z.object({
  type: z.literal('agent_turn_outcome'),
  turnId: z.string().min(1),
  reason: z.string().min(1),
});

const AgentTurnOutcomeRecordSchema: z.ZodType<AgentTurnOutcomeRecord> =
  z.discriminatedUnion('resultKind', [
    AgentTurnOutcomeBaseSchema.extend({
      resultKind: z.literal('structured'),
      result: z.record(z.unknown()),
      schemaFingerprint: z.string().min(1),
    }),
    AgentTurnOutcomeBaseSchema.extend({ resultKind: z.literal('text') }),
    AgentTurnOutcomeBaseSchema.extend({ resultKind: z.literal('null') }),
  ]);

/**
 * Validate a `message` transcript record, or return null when the value is
 * some other record type. Unknown top-level keys are dropped.
 *
 * Throws when the value claims to be a message but does not satisfy the
 * persisted shape: a malformed record must not be silently treated as absent.
 */
export function parseTranscriptMessageRecord(
  value: unknown
): TranscriptMessageRecord | null {
  if (!isPlainRecord(value) || value.type !== 'message') {
    return null;
  }
  const parsed = TranscriptMessageRecordSchema.safeParse(value);
  if (!parsed.success) {
    throw new SessionPathReadError('Existing session message is invalid');
  }
  return parsed.data;
}

/** Parse one raw JSONL record when it contains a persisted message event. */
export function parseTranscriptMessageRecordBuffer(
  record: Buffer
): TranscriptMessageRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(record.toString('utf8')) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  return parseTranscriptMessageRecord(value);
}

/**
 * Validate an `agent_turn_outcome` turn receipt. Throws when the record claims
 * to be a receipt but is malformed, so a damaged receipt is reported rather
 * than read as a missing one.
 */
export function parseAgentTurnOutcomeRecord(
  value: unknown
): AgentTurnOutcomeRecord {
  const parsed = AgentTurnOutcomeRecordSchema.safeParse(value);
  if (!parsed.success) {
    throw new SessionPathReadError('Existing agent turn outcome is invalid');
  }
  return parsed.data;
}

/**
 * Fold one raw `agent_turn_outcome` record into the receipt already seen for
 * the same turn. Identical duplicates are tolerated; a malformed record or one
 * that differs from `previous` throws {@link SessionPathReadError}, because
 * picking either receipt would certify an outcome the transcript disputes.
 */
export function mergeAgentTurnOutcomeRecord(
  previous: AgentTurnOutcomeRecord | null | undefined,
  value: unknown
): AgentTurnOutcomeRecord {
  const parsed = parseAgentTurnOutcomeRecord(value);
  if (previous && !isDeepStrictEqual(previous, parsed)) {
    throw new SessionPathReadError('Conflicting agent turn outcomes found');
  }
  return parsed;
}

type TurnTailScanParams = {
  sessionPath: string;
  turnMessageId?: string;
  isTurnAnchor?: (record: TranscriptMessageRecord) => boolean;
} & TranscriptScanOptions;

async function scanTurnFromTail(
  params: TurnTailScanParams,
  outcomeTurnId: string | undefined
): Promise<{
  messages: (TranscriptMessageRecord | null)[];
  outcome: AgentTurnOutcomeRecord | null;
}> {
  const isTurnAnchor =
    params.isTurnAnchor ?? ((record) => record.message.role === 'user');
  const newestFirst: (TranscriptMessageRecord | null)[] = [];
  let outcome: AgentTurnOutcomeRecord | null = null;
  await visitTranscriptRecordBuffersReverse(
    params.sessionPath,
    (record, { terminated }) => {
      let value: unknown;
      try {
        value = JSON.parse(record.toString('utf8')) as unknown;
      } catch (error) {
        if (error instanceof SyntaxError) {
          // A committed line that cannot be read may have been any record, so
          // its position is kept; an unterminated one is a write in progress.
          if (terminated) newestFirst.push(null);
          return;
        }
        throw error;
      }
      if (
        outcomeTurnId !== undefined &&
        isPlainRecord(value) &&
        value.type === 'agent_turn_outcome' &&
        value.turnId === outcomeTurnId
      ) {
        outcome = mergeAgentTurnOutcomeRecord(outcome, value);
        return;
      }
      const message = parseTranscriptMessageRecord(value);
      if (!message) return;
      newestFirst.push(message);
      if (
        isTurnAnchor(message) &&
        (params.turnMessageId === undefined ||
          message.id === params.turnMessageId)
      ) {
        return false;
      }
    },
    params
  );
  return { messages: newestFirst.reverse(), outcome };
}

/**
 * Read one turn's message records from the transcript tail without parsing the
 * whole file: newest first internally, returned oldest first, stopping at the
 * anchoring user message.
 *
 * With `turnMessageId` the scan stops at that exact prompt, so a later resume
 * of the same session cannot be mistaken for the requested turn. Without it
 * the scan stops at the latest anchoring user message. The anchor is included
 * so callers can apply their own message-level rules to it.
 *
 * `isTurnAnchor` exists because not every persisted user message opens a turn:
 * a caller that can tell a harness-injected reminder from a real prompt
 * supplies that judgement, which depends on the message model rather than on
 * the transcript file format.
 */
export async function readTurnMessageRecordsFromTail(
  params: TurnTailScanParams
): Promise<TranscriptMessageRecord[]> {
  return (await scanTurnFromTail(params, undefined)).messages.filter(
    (record): record is TranscriptMessageRecord => record !== null
  );
}

/**
 * Like {@link readTurnMessageRecordsFromTail} for the exact turn
 * `turnMessageId`, also returning that turn's durable `agent_turn_outcome`
 * receipt (or null) from the same reverse pass.
 *
 * A newline-terminated line that is not valid JSON is returned as a `null`
 * entry in its position, so a caller can refuse a turn whose span it cannot
 * establish instead of reading past the damage. An unterminated final line is
 * an in-progress write and is skipped.
 *
 * Receipts are only ever appended after their turn's prompt, and transcript
 * rewrites touch only the leading summary record, so every receipt for the
 * turn lies inside the scanned tail. Identical duplicate receipts are
 * tolerated; differing or malformed receipts for the turn throw
 * {@link SessionPathReadError} instead of picking one.
 */
export async function readTurnMessagesAndOutcomeFromTail(
  params: Omit<TurnTailScanParams, 'turnMessageId'> & { turnMessageId: string }
): Promise<{
  messages: (TranscriptMessageRecord | null)[];
  outcome: AgentTurnOutcomeRecord | null;
}> {
  return scanTurnFromTail(params, params.turnMessageId);
}
