import fs from 'fs';

import { convertMessageEventToFactoryDroidMessage } from '@factory/common/session';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  parseTranscriptMessageRecord,
  SessionPathReadError,
  visitTranscriptRecordBuffers,
} from '@factory/runtime/session-paths';
import { normalizeClientHistoryMessages } from '@factory/utils/messages';

import { BoundedExpiringMap } from './expiring-map';

import type { DroidMessageEvent } from '@factory/common/session';
import type { DaemonGetSessionMessagesResult } from '@factory/droid-sdk-core/protocol/daemon';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

const LINE_FINGERPRINT_BYTES = 256;
const MAX_INDEXED_SESSIONS = 8;
const NEWLINE = 0x0a;

/** One durable message record, located by byte range. */
interface IndexedRecord {
  offset: number;
  length: number;
  /** The converted message without its content, for ordering and repair. */
  stub: FactoryDroidMessage;
}

interface NormalizedHistory {
  /** Newest first, one entry per message id. */
  entries: Array<{
    record: IndexedRecord;
    parentId: string | undefined;
    seq: number | undefined;
  }>;
  positionById: Map<string, number>;
}

interface SessionMessageIndex {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  /** Bytes covered by newline-terminated lines. */
  completeBytes: number;
  records: IndexedRecord[];
  /** A record parsed from an unterminated final line; re-read on growth. */
  tailRecords: IndexedRecord[];
  lastLine?: { offset: number; length: number; fingerprint: Buffer };
  normalizedByRole: Map<string, NormalizedHistory>;
}

const indexes = new BoundedExpiringMap<SessionMessageIndex>(
  MAX_INDEXED_SESSIONS
);
const refreshes = new Map<string, Promise<SessionMessageIndex>>();

/** A message record that fails the persisted shape is skipped, not fatal. */
function parseMessageLine(line: Buffer): FactoryDroidMessage | undefined {
  let event: DroidMessageEvent;
  try {
    // The shared validator checks the persisted record shape; it knows
    // nothing about the session message model, so the untyped parse result
    // is what gets converted.
    event = JSON.parse(line.toString('utf8'));
    if (!parseTranscriptMessageRecord(event)) return undefined;
  } catch (error) {
    // A partially written final line is not JSON yet.
    if (error instanceof SyntaxError) return undefined;
    if (!(error instanceof SessionPathReadError)) throw error;
    logWarn('[Daemon] Skipping an invalid message record', {
      cause: error,
    });
    return undefined;
  }
  return convertMessageEventToFactoryDroidMessage(event);
}

function toStub(message: FactoryDroidMessage): FactoryDroidMessage {
  return {
    id: message.id,
    role: message.role,
    content: [],
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
    ...(message.parentId !== undefined ? { parentId: message.parentId } : {}),
    ...(message.seq !== undefined ? { seq: message.seq } : {}),
  };
}

async function readRange(
  handle: fs.promises.FileHandle,
  offset: number,
  length: number
): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, offset);
  return buffer.subarray(0, bytesRead);
}

async function isAppendOf(
  handle: fs.promises.FileHandle,
  stats: fs.Stats,
  index: SessionMessageIndex
): Promise<boolean> {
  if (stats.ino !== index.ino || stats.size < index.completeBytes) {
    return false;
  }
  const { lastLine } = index;
  if (!lastLine) return true;
  const [prefix, terminator] = await Promise.all([
    readRange(handle, lastLine.offset, lastLine.fingerprint.length),
    readRange(handle, lastLine.offset + lastLine.length, 1),
  ]);
  return prefix.equals(lastLine.fingerprint) && terminator[0] === NEWLINE;
}

async function buildIndex(
  sessionPath: string,
  stats: fs.Stats,
  previous: SessionMessageIndex | undefined
): Promise<SessionMessageIndex> {
  const next: SessionMessageIndex = previous
    ? {
        ...previous,
        records: [...previous.records],
        tailRecords: [],
        normalizedByRole: new Map(),
      }
    : {
        ino: stats.ino,
        size: 0,
        mtimeMs: 0,
        ctimeMs: 0,
        completeBytes: 0,
        records: [],
        tailRecords: [],
        normalizedByRole: new Map(),
      };
  await visitTranscriptRecordBuffers(
    sessionPath,
    (line, { offset, terminated }) => {
      const message = parseMessageLine(line);
      const record = message
        ? { offset, length: line.length, stub: toStub(message) }
        : undefined;
      if (!terminated) {
        if (record) next.tailRecords.push(record);
        return;
      }
      if (record) next.records.push(record);
      next.completeBytes = offset + line.length + 1;
      next.lastLine = {
        offset,
        length: line.length,
        fingerprint: Buffer.from(
          line.subarray(0, Math.min(line.length, LINE_FINGERPRINT_BYTES))
        ),
      };
    },
    { startByte: next.completeBytes, endByte: stats.size }
  );
  next.ino = stats.ino;
  next.size = stats.size;
  next.mtimeMs = stats.mtimeMs;
  next.ctimeMs = stats.ctimeMs;
  return next;
}

async function refreshIndex(
  sessionPath: string,
  handle: fs.promises.FileHandle
): Promise<SessionMessageIndex> {
  const stats = await handle.stat();
  const cached = indexes.get(sessionPath);
  if (
    cached &&
    cached.ino === stats.ino &&
    cached.size === stats.size &&
    cached.mtimeMs === stats.mtimeMs &&
    cached.ctimeMs === stats.ctimeMs
  ) {
    return cached;
  }
  // Session files are append-only apart from rare rewrites (title edits,
  // rewinds). Growth past an unchanged last line only needs the new bytes.
  const previous =
    cached && (await isAppendOf(handle, stats, cached)) ? cached : undefined;
  const index = await buildIndex(sessionPath, stats, previous);
  indexes.set(sessionPath, index);
  return index;
}

async function getIndex(
  sessionPath: string,
  handle: fs.promises.FileHandle
): Promise<SessionMessageIndex> {
  // Concurrent page requests for one session share a single refresh so they
  // never scan the same bytes twice or race to replace the cached index.
  for (;;) {
    const inFlight = refreshes.get(sessionPath);
    if (!inFlight) break;
    await inFlight.catch(() => undefined);
  }
  const refresh = refreshIndex(sessionPath, handle);
  refreshes.set(sessionPath, refresh);
  try {
    return await refresh;
  } finally {
    if (refreshes.get(sessionPath) === refresh) refreshes.delete(sessionPath);
  }
}

/**
 * Order, dedupe, and seq backfill computed over record stubs, so the result
 * matches normalizing the fully parsed file: seq order, latest payload,
 * first-record parent and seq. The role filter runs after normalization so a
 * filtered page keeps the absolute seqs of the whole transcript.
 */
function getNormalizedHistory(
  index: SessionMessageIndex,
  role: string | undefined
): NormalizedHistory {
  const key = role ?? '';
  const cached = index.normalizedByRole.get(key);
  if (cached) return cached;

  const records = [...index.records, ...index.tailRecords];
  const latestById = new Map<string, IndexedRecord>();
  for (const record of records) latestById.set(record.stub.id, record);
  const entries = normalizeClientHistoryMessages(
    records.map((record) => record.stub)
  )
    .filter((stub) => !role || String(stub.role) === String(role))
    .toReversed()
    .flatMap((stub) => {
      const record = latestById.get(stub.id);
      return record ? [{ record, parentId: stub.parentId, seq: stub.seq }] : [];
    });
  const history: NormalizedHistory = {
    entries,
    positionById: new Map(
      entries.map((entry, position) => [entry.record.stub.id, position])
    ),
  };
  index.normalizedByRole.set(key, history);
  return history;
}

async function readIndexedMessage(
  handle: fs.promises.FileHandle,
  entry: NormalizedHistory['entries'][number]
): Promise<FactoryDroidMessage | undefined> {
  const { record, parentId, seq } = entry;
  const message = parseMessageLine(
    await readRange(handle, record.offset, record.length)
  );
  if (!message || message.id !== record.stub.id) return undefined;
  if (message.parentId === parentId && message.seq === seq) return message;
  return {
    ...message,
    parentId,
    ...(seq !== undefined ? { seq } : {}),
  };
}

/**
 * One newest-first page of a session transcript. Only the returned records
 * are read and parsed; the per-session index is built once and then extended
 * with appended bytes.
 */
export async function readSessionMessagesPage(params: {
  sessionId: string;
  sessionPath: string;
  limit: number;
  cursor?: string;
  role?: string;
}): Promise<DaemonGetSessionMessagesResult> {
  const { sessionId, sessionPath, limit, cursor, role } = params;
  for (let attempt = 0; ; attempt++) {
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(sessionPath, 'r');
    } catch (error) {
      throw new MetaError('Session file not found', {
        sessionId,
        cause: error,
      });
    }
    try {
      const index = await getIndex(sessionPath, handle);
      if (index.size === 0) {
        throw new MetaError('Session file not found', { sessionId });
      }
      const { entries, positionById } = getNormalizedHistory(index, role);
      const cursorIndex = cursor ? (positionById.get(cursor) ?? -1) : -1;
      if (cursor && cursorIndex === -1) {
        // An unknown cursor must not restart from the newest page: a client
        // paging backwards would loop over history it already has.
        return { messages: [], hasMore: false };
      }
      const startIndex = cursorIndex + 1;
      const pageEntries = entries.slice(startIndex, startIndex + limit);
      const messages = await Promise.all(
        pageEntries.map((entry) => readIndexedMessage(handle, entry))
      );
      const pageMessages = messages.filter(
        (message): message is FactoryDroidMessage => message !== undefined
      );
      if (pageMessages.length === pageEntries.length) {
        const hasMore = startIndex + limit < entries.length;
        return {
          messages: pageMessages,
          hasMore,
          nextCursor:
            hasMore && pageMessages.length > 0
              ? pageMessages.at(-1)?.id
              : undefined,
        };
      }
      // The file was rewritten between indexing and reading; rebuild once.
      indexes.delete(sessionPath);
      if (attempt > 0) {
        throw new MetaError('Session file changed while reading messages', {
          sessionId,
        });
      }
    } finally {
      await handle.close();
    }
  }
}
