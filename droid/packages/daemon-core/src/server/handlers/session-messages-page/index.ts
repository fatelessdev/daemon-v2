import fs from 'fs';

import { convertMessageEventToFactoryDroidMessage } from '@factory/common/session';
import { SessionNotFoundError } from '@factory/droid-sdk';
import {
  answersToolCall,
  readsToolCallHistory,
  MessageContentBlockType,
  MessageRole,
  toolCallNamingStub,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  isSharedCopyMarkerMessageId,
  parseAskUserAnswerMessageId,
  parseAskUserReceiptMessageId,
  TOOL_LLM_ID_MESSAGE_USER,
  TOOL_LLM_ID_SEND_MESSAGE,
} from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  openTranscriptForRead,
  parseTranscriptMessageRecord,
  SessionPathReadError,
  visitTranscriptRecordBuffers,
} from '@factory/runtime/session-paths';
import { getErrorCode } from '@factory/utils/errors';
import { isRecord } from '@factory/utils/json';
import {
  getCompactionNoticeEvent,
  getCompactionNoticeKey,
  getToolInputFilePaths,
  getToolResultFilePaths,
  isPendingToolResultMarker,
  normalizeClientHistoryMessages,
  projectMessagesForDisplay,
  projectProgressUpdatesAsText,
  takeNewestWithinBytes,
} from '@factory/utils/messages';
import {
  getMarkdownMediaFilePath,
  getMarkdownMediaSources,
} from '@factory/utils/text';

import { BoundedExpiringMap } from '../expiring-map';

import type {
  CompactionStateEvent,
  DroidMessageEvent,
} from '@factory/common/session';
import type {
  DaemonGetMessageBlocksRequestParams,
  DaemonGetMessageBlocksResult,
  DaemonGetSessionMessagesResult,
} from '@factory/droid-sdk-core/protocol/daemon';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';
import type { ToolResultFilePaths } from '@factory/utils/messages';

type ContentBlock = FactoryDroidMessage['content'][number];

const LINE_FINGERPRINT_BYTES = 256;
const MAX_INDEXED_SESSIONS = 8;
const NEWLINE = 0x0a;

async function populatePdfDataFromDisk(
  block: ContentBlock
): Promise<ContentBlock> {
  if (
    block.type !== MessageContentBlockType.Document ||
    block.source.mediaType !== 'application/pdf' ||
    !block.source.path ||
    block.source.data
  ) {
    return block;
  }
  try {
    const data = (await fs.promises.readFile(block.source.path)).toString(
      'base64'
    );
    return { ...block, source: { ...block.source, data } };
  } catch (error) {
    logWarn('[Daemon] Failed to read a PDF attachment from disk', {
      path: block.source.path,
      cause: error,
    });
    return block;
  }
}

/**
 * Persisted PDFs keep only their attachment path, so every reader that hands
 * messages to a display consumer must read the bytes back from disk.
 */
export async function populateMessagesWithPdfContent(
  messages: FactoryDroidMessage[]
): Promise<FactoryDroidMessage[]> {
  return await Promise.all(
    messages.map(async (message) => ({
      ...message,
      content: await Promise.all(message.content.map(populatePdfDataFromDisk)),
    }))
  );
}

/** A tool call's file paths as the tool received them. */
interface ToolCallPaths {
  name: string;
  paths: readonly string[];
}

/** The file-naming tool calls a record makes, by id, and the results it holds. */
interface RecordFileTouches {
  calls: string[];
  results: Array<ToolResultFilePaths & { toolUseId: string }>;
}

interface MediaEmbed {
  filePath: string;
  /** The session the embed names as holding the file, when it names one. */
  session?: string;
}

/** One durable message record, located by byte range. */
interface IndexedRecord {
  offset: number;
  length: number;
  /**
   * The converted message with only its tool call ids left in its content,
   * for ordering, repair and naming tool calls. A queued AskUser record or
   * receipt keeps its text, which names its call. A message that names its
   * tool calls alone (`readsToolCallHistory` is false) keeps no content.
   * Its role and visibility say whether it ends a tool exchange.
   */
  stub: FactoryDroidMessage;
  touches: RecordFileTouches;
  /**
   * See {@link getRecordMediaEmbeds}. Read the first time a media read asks,
   * so building the index never parses Markdown.
   */
  mediaEmbeds?: readonly MediaEmbed[];
}

interface NormalizedHistory {
  /** Newest first, one entry per message id. */
  entries: Array<{
    record: IndexedRecord;
    parentId: string | undefined;
    seq: number | undefined;
    /** The stub's content with its tool calls named over the transcript. */
    toolIds: readonly ContentBlock[];
    /** Results that read as their call's answer in another row, and where. */
    answers: Array<{ index: number; record: IndexedRecord; at: number }>;
  }>;
  /** By message id; a compaction's notice sits under its notice key. */
  positionById: Map<string, number>;
}

/**
 * Where a message sits in a history, by any id it was served under: a
 * compaction's notice changes id once its persisted copy lands.
 */
export function positionOfMessage(
  history: NormalizedHistory,
  messageId: string
): number | undefined {
  return history.positionById.get(
    getCompactionNoticeKey(messageId) ?? messageId
  );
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
  /** Every file-naming tool call seen so far, so a later result can be paired. */
  toolCalls: Map<string, ToolCallPaths>;
  /**
   * Where the kernel sent each Read path with a `..` segment, by the call
   * and the path as handed to it. Pinned once per call in the index's
   * lifetime, near the call's time, rather than on every file link request;
   * a path the kernel could not place stays only while it is being asked.
   */
  pinnedPaths: Map<string, Promise<string | undefined>>;
  normalizedByRole: Map<string, NormalizedHistory>;
  /** Every record's media paths, gathered on the first ask after a build. */
  mediaPaths?: Promise<readonly string[]>;
}

const indexes = new BoundedExpiringMap<SessionMessageIndex>(
  MAX_INDEXED_SESSIONS
);
const refreshes = new Map<string, Promise<SessionMessageIndex>>();

/**
 * A message record that fails the persisted shape is skipped, not fatal.
 * `followsMessage` says whether a message precedes the line in the file.
 */
function parseMessageLine(
  line: Buffer,
  followsMessage: boolean
): FactoryDroidMessage | undefined {
  let event: DroidMessageEvent;
  try {
    // The shared validator checks the persisted record shape; it knows
    // nothing about the session message model, so the untyped parse result
    // is what gets converted.
    const record: DroidMessageEvent | CompactionStateEvent = JSON.parse(
      line.toString('utf8')
    );
    if (record.type === 'compaction_state') {
      const notice = getCompactionNoticeEvent(record, { followsMessage });
      return notice && convertMessageEventToFactoryDroidMessage(notice);
    }
    event = record;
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

/**
 * A terminal result's stub content: where the block sits, so a result that
 * reads as its call's earlier answer names the row to read it from.
 */
const answerLocation = (offset: number, index: number) => `${offset}:${index}`;

/**
 * `message`, read from `record`, with the tool call ids its history names.
 * A result the namer gave other content than its stub takes that content:
 * a not-queued-again verdict naming its set, or the location of the answer
 * it reads as, which `withEarlierAnswers` then reads back.
 */
function withToolIds(
  message: FactoryDroidMessage,
  record: IndexedRecord,
  toolIds: readonly ContentBlock[]
): FactoryDroidMessage {
  let content: ContentBlock[] | undefined;
  message.content.forEach((block, index) => {
    const named = toolIds[index];
    const stubbed = record.stub.content[index];
    let next = block;
    if (
      block.type === MessageContentBlockType.ToolUse &&
      named?.type === MessageContentBlockType.ToolUse &&
      (named.id !== block.id ||
        named.scriptExecution?.outerToolUseId !==
          block.scriptExecution?.outerToolUseId)
    ) {
      next = {
        ...block,
        id: named.id,
        ...(named.scriptExecution && {
          scriptExecution: named.scriptExecution,
        }),
      };
    } else if (
      block.type === MessageContentBlockType.ToolResult &&
      named?.type === MessageContentBlockType.ToolResult &&
      stubbed?.type === MessageContentBlockType.ToolResult
    ) {
      const renamed = named.content !== stubbed.content;
      if (named.toolUseId !== block.toolUseId || renamed) {
        next = {
          ...block,
          toolUseId: named.toolUseId,
          ...(renamed && { content: named.content }),
        };
      }
    }
    if (next === block) return;
    content ??= [...message.content];
    content[index] = next;
  });
  return content ? { ...message, content } : message;
}

// A queued AskUser record or receipt is short text that names its call.
const isQueuedAskUserMessage = (message: FactoryDroidMessage): boolean =>
  (parseAskUserAnswerMessageId(message.id) ??
    parseAskUserReceiptMessageId(message.id)) !== undefined;

function toStub(
  message: FactoryDroidMessage,
  offset: number
): FactoryDroidMessage {
  return {
    id: message.id,
    role: message.role,
    ...(message.visibility !== undefined && {
      visibility: message.visibility,
    }),
    content:
      isQueuedAskUserMessage(message) || readsToolCallHistory(message)
        ? toolCallNamingStub(message, (index) => answerLocation(offset, index))
            .content
        : [],
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
    ...(message.parentId !== undefined ? { parentId: message.parentId } : {}),
    ...(message.seq !== undefined ? { seq: message.seq } : {}),
  };
}

/**
 * Extracted while the record's content is in hand, on every index build,
 * since the index keeps only stubs and `readSessionFileTouches` reads
 * nothing else; a result's paths depend on the call it answers. A pending
 * marker is not a result, so its call stays unanswered. Only paths are kept,
 * never the tool inputs: an index that holds several sessions must not hold
 * their patch texts.
 */
function getRecordFileTouches(
  message: FactoryDroidMessage,
  toolCalls: Map<string, ToolCallPaths>
): RecordFileTouches {
  const touches: RecordFileTouches = { calls: [], results: [] };
  for (const block of message.content ?? []) {
    if (block.type === MessageContentBlockType.ToolUse) {
      const paths = getToolInputFilePaths(block.name, block.input);
      if (paths.length === 0) continue;
      toolCalls.set(block.id, { name: block.name, paths });
      touches.calls.push(block.id);
      continue;
    }
    if (block.type !== MessageContentBlockType.ToolResult) continue;
    if (!block.toolUseId || isPendingToolResultMarker(block)) continue;
    const call = toolCalls.get(block.toolUseId);
    if (!call) continue;
    touches.results.push({
      toolUseId: block.toolUseId,
      ...getToolResultFilePaths(call.name, call.paths, block),
    });
  }
  return touches;
}

const MEDIA_EMBED_HINT = /!\[|<video|<img/i;
const CODE_FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Whether text outside fenced code could hold an image or video embed, so
 * parsing is skipped for the rest, such as JSX in a code block. Code the
 * check misses, such as a fence inside a list, is only parsed.
 */
function mayEmbedMedia(markdown: string): boolean {
  if (!MEDIA_EMBED_HINT.test(markdown)) return false;
  let fence: string | undefined;
  for (const line of markdown.split('\n')) {
    const [, marker = '', info = ''] = CODE_FENCE_PATTERN.exec(line) ?? [];
    if (fence !== undefined) {
      const closes =
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        info.trim() === '';
      if (closes) fence = undefined;
      continue;
    }
    // A backtick fence's info string cannot hold a backtick.
    if (marker !== '' && !(marker[0] === '`' && info.includes('`'))) {
      fence = marker;
      continue;
    }
    if (MEDIA_EMBED_HINT.test(line)) return true;
  }
  return false;
}

/** The Markdown an agent tool call posts to a person or another agent. */
function getAgentMessageMarkdown(
  name: string,
  input: unknown
): string | undefined {
  const field =
    name === TOOL_LLM_ID_MESSAGE_USER
      ? 'text'
      : name === TOOL_LLM_ID_SEND_MESSAGE
        ? 'message'
        : undefined;
  if (field === undefined || !isRecord(input)) return undefined;
  const value = input[field];
  return typeof value === 'string' ? value : undefined;
}

/**
 * The file paths of the images and videos an agent message embeds, in its
 * text or in the Markdown of a MessageUser or SendMessage call. A user
 * message never counts, so nobody makes a path embedded by typing it.
 */
function getRecordMediaEmbeds(message: FactoryDroidMessage): MediaEmbed[] {
  if (message.role !== MessageRole.Assistant) return [];
  const embeds: MediaEmbed[] = [];
  for (const block of message.content ?? []) {
    const markdown =
      block.type === MessageContentBlockType.Text
        ? block.text
        : block.type === MessageContentBlockType.ToolUse
          ? getAgentMessageMarkdown(block.name, block.input)
          : undefined;
    if (markdown === undefined || !mayEmbedMedia(markdown)) continue;
    for (const { src, session } of getMarkdownMediaSources(markdown)) {
      const filePath = getMarkdownMediaFilePath(src);
      if (filePath === undefined) continue;
      embeds.push(session === undefined ? { filePath } : { filePath, session });
    }
  }
  return embeds;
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
        toolCalls: new Map(previous.toolCalls),
        pinnedPaths: previous.pinnedPaths,
        normalizedByRole: new Map(),
        mediaPaths: undefined,
      }
    : {
        ino: stats.ino,
        size: 0,
        mtimeMs: 0,
        ctimeMs: 0,
        completeBytes: 0,
        records: [],
        tailRecords: [],
        toolCalls: new Map(),
        pinnedPaths: new Map(),
        normalizedByRole: new Map(),
      };
  await visitTranscriptRecordBuffers(
    sessionPath,
    (line, { offset, terminated }) => {
      // The first indexed record is always a message, since a notice needs one
      // before it.
      const message = parseMessageLine(
        line,
        next.records.length > 0 || next.tailRecords.length > 0
      );
      const record = message
        ? {
            offset,
            length: line.length,
            stub: toStub(message, offset),
            touches: getRecordFileTouches(message, next.toolCalls),
          }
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
 * Order, dedupe, seq backfill and tool call names computed over record stubs,
 * so the result matches normalizing the fully parsed file: seq order, latest
 * payload, first-record parent and seq, and the ids every other reader gives
 * each tool call. The role filter runs after normalization so a filtered page
 * keeps the absolute seqs and tool call ids of the whole transcript.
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
  const recordAt = new Map(records.map((record) => [record.offset, record]));
  const entries = normalizeClientHistoryMessages(
    records.map((record) => record.stub)
  )
    .filter((stub) => !role || String(stub.role) === String(role))
    .toReversed()
    .flatMap((stub) => {
      const record = latestById.get(stub.id);
      if (!record) return [];
      const answers = stub.content.flatMap((block, blockIndex) => {
        if (
          block.type !== MessageContentBlockType.ToolResult ||
          typeof block.content !== 'string' ||
          !answersToolCall(block)
        ) {
          return [];
        }
        const [offset, at] = block.content.split(':').map(Number);
        const source = recordAt.get(offset!);
        return source &&
          block.content !== answerLocation(record.offset, blockIndex)
          ? [{ index: blockIndex, record: source, at: at! }]
          : [];
      });
      return [
        {
          record,
          parentId: stub.parentId,
          seq: stub.seq,
          toolIds: stub.content,
          answers,
        },
      ];
    });
  const history: NormalizedHistory = {
    entries,
    positionById: new Map(
      entries.map(({ record: { stub } }, position) => [
        getCompactionNoticeKey(stub.id) ?? stub.id,
        position,
      ])
    ),
  };
  index.normalizedByRole.set(key, history);
  return history;
}

/** `message`'s content with each of `answers` read from the row holding it. */
async function withEarlierAnswers(
  handle: fs.promises.FileHandle,
  message: FactoryDroidMessage,
  answers: NormalizedHistory['entries'][number]['answers']
): Promise<ContentBlock[]> {
  const content = [...message.content];
  for (const { index, record, at } of answers) {
    const earlier = parseMessageLine(
      await readRange(handle, record.offset, record.length),
      true
    )?.content[at];
    const current = content[index];
    if (
      earlier?.type === MessageContentBlockType.ToolResult &&
      current?.type === MessageContentBlockType.ToolResult
    ) {
      content[index] = { ...earlier, toolUseId: current.toolUseId };
    }
  }
  return content;
}

async function readIndexedMessage(
  handle: fs.promises.FileHandle,
  entry: NormalizedHistory['entries'][number]
): Promise<FactoryDroidMessage | undefined> {
  const { record, parentId, seq, toolIds, answers } = entry;
  // Only a record that projected a notice at index time was indexed.
  const parsed = parseMessageLine(
    await readRange(handle, record.offset, record.length),
    true
  );
  if (!parsed || parsed.id !== record.stub.id) return undefined;
  const named = isQueuedAskUserMessage(parsed)
    ? { ...parsed, content: [...toolIds] }
    : withToolIds(parsed, record, toolIds);
  const message =
    answers.length === 0
      ? named
      : { ...named, content: await withEarlierAnswers(handle, named, answers) };
  if (message.parentId === parentId && message.seq === seq) return message;
  return {
    ...message,
    parentId,
    ...(seq !== undefined ? { seq } : {}),
  };
}

/**
 * Undefined when no transcript exists yet; any other failure rejects. Opened
 * the way the index scan opens it, so a transcript the scan would refuse is
 * refused here.
 */
async function openSessionFile(
  sessionId: string,
  sessionPath: string
): Promise<fs.promises.FileHandle | undefined> {
  try {
    return await openTranscriptForRead(sessionPath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw new MetaError('Session file not found', { sessionId, cause: error });
  }
}

/**
 * The transcript a history read answers from, open, or undefined when history
 * reads the session as missing: no transcript, or an empty one (for example a
 * deleted side-chat fork). Any other failure rejects. Admitting a session for
 * listing or observing asks the same question, so it calls this too.
 */
export async function openHistoryTranscript(
  sessionId: string,
  sessionPath: string
): Promise<fs.promises.FileHandle | undefined> {
  const handle = await openSessionFile(sessionId, sessionPath);
  if (handle === undefined) return undefined;
  try {
    if ((await handle.stat()).size > 0) return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
  return undefined;
}

/**
 * The per-session index and the normalized history of every role, as of
 * the transcript on disk; undefined when no transcript exists yet. A caller
 * reads records through `readSessionMessagesPage`; this is for decisions
 * made from the index alone.
 */
export async function readSessionIndex(params: {
  sessionId: string;
  sessionPath: string;
}): Promise<
  { index: SessionMessageIndex; history: NormalizedHistory } | undefined
> {
  const { sessionId, sessionPath } = params;
  const handle = await openSessionFile(sessionId, sessionPath);
  if (handle === undefined) return undefined;
  let index: SessionMessageIndex;
  try {
    index = await getIndex(sessionPath, handle);
  } finally {
    await handle.close();
  }
  return { index, history: getNormalizedHistory(index, undefined) };
}

async function collectSessionMediaPaths(
  params: { sessionId: string; sessionPath: string },
  index: SessionMessageIndex
): Promise<readonly string[]> {
  const history = getNormalizedHistory(index, undefined);
  // Newest first, so the entries before the marker came after it.
  const marker = history.entries.findIndex((entry) =>
    isSharedCopyMarkerMessageId(entry.record.stub.id)
  );
  const own =
    marker === -1 ? history.entries : history.entries.slice(0, marker);
  const handle = await openSessionFile(params.sessionId, params.sessionPath);
  if (handle === undefined) return [];
  try {
    const paths: string[] = [];
    for (const { record } of own) {
      if (record.stub.role !== MessageRole.Assistant) continue;
      if (record.mediaEmbeds === undefined) {
        // Records persist across appends, so each is read and parsed once.
        const message = parseMessageLine(
          await readRange(handle, record.offset, record.length),
          true
        );
        record.mediaEmbeds =
          message?.id === record.stub.id ? getRecordMediaEmbeds(message) : [];
      }
      for (const { filePath, session } of record.mediaEmbeds) {
        if (session === undefined || session === params.sessionId) {
          paths.push(filePath);
        }
      }
    }
    return paths;
  } finally {
    await handle.close();
  }
}

/**
 * The file paths of the images and videos the session's agent messages
 * embed (see {@link getRecordMediaEmbeds}), each message as last written;
 * undefined when no transcript exists yet. An embed naming another session
 * names a file on that session's machine, so it does not count here. A shared copy's history, up to
 * its marker, was written elsewhere and names no file here, so only
 * messages after the newest marker count. Only this read parses an agent
 * record's Markdown, once per record, so page reads never pay for it.
 */
export async function readSessionMediaPaths(params: {
  sessionId: string;
  sessionPath: string;
}): Promise<readonly string[] | undefined> {
  const { sessionId, sessionPath } = params;
  const handle = await openSessionFile(sessionId, sessionPath);
  if (handle === undefined) return undefined;
  let index: SessionMessageIndex;
  try {
    index = await getIndex(sessionPath, handle);
  } finally {
    await handle.close();
  }
  // Concurrent reads of one index share a single pass over its records.
  index.mediaPaths ??= collectSessionMediaPaths(params, index);
  const collecting = index.mediaPaths;
  try {
    return await collecting;
  } catch (error) {
    if (index.mediaPaths === collecting) index.mediaPaths = undefined;
    throw error;
  }
}

/**
 * Runs `read` against an open, indexed transcript. A session
 * {@link openHistoryTranscript} reads as missing is one clients read as
 * "session gone".
 */
async function readIndexedTranscript<T>(
  sessionId: string,
  sessionPath: string,
  read: (
    handle: fs.promises.FileHandle,
    index: SessionMessageIndex
  ) => Promise<T>
): Promise<T> {
  const handle = await openHistoryTranscript(sessionId, sessionPath);
  if (handle === undefined) {
    throw new SessionNotFoundError(sessionId);
  }
  try {
    const index = await getIndex(sessionPath, handle);
    return await read(handle, index);
  } finally {
    await handle.close();
  }
}

/**
 * Reads once, then once more after re-indexing if the file was rewritten
 * between indexing and reading (`read` answers undefined).
 */
async function readStableTranscript<T>(
  sessionId: string,
  sessionPath: string,
  read: (
    handle: fs.promises.FileHandle,
    index: SessionMessageIndex
  ) => Promise<T | undefined>
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const result = await readIndexedTranscript(sessionId, sessionPath, read);
    if (result !== undefined) return result;
    indexes.delete(sessionPath);
    if (attempt > 0) {
      throw new MetaError('Session file changed while reading', {
        sessionId,
      });
    }
  }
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
  display?: boolean;
  maxBytes?: number;
}): Promise<DaemonGetSessionMessagesResult> {
  const { sessionId, sessionPath, limit, cursor, role, display, maxBytes } =
    params;
  return await readStableTranscript(
    sessionId,
    sessionPath,
    async (handle, index) => {
      const history = getNormalizedHistory(index, role);
      const { entries } = history;
      const cursorIndex = cursor
        ? (positionOfMessage(history, cursor) ?? -1)
        : -1;
      if (cursor && cursorIndex === -1) {
        // An unknown cursor must not restart from the newest page: a client
        // paging backwards would loop over history it already has.
        logWarn('[Daemon] Session messages page cursor is not in transcript', {
          sessionId,
          // Which read missed, with no id or content: the kind of id asked
          // for, the role filter, the projection, and the rows searched.
          type:
            getCompactionNoticeKey(cursor) === undefined
              ? 'message_id'
              : 'compaction_notice_id',
          role,
          source: display ? 'display_read' : 'full_read',
          totalCount: entries.length,
        });
        return { messages: [], hasMore: false, cursorUnplaced: true };
      }
      const startIndex = cursorIndex + 1;
      const pageEntries = entries.slice(startIndex, startIndex + limit);
      const messages = await Promise.all(
        pageEntries.map((entry) => readIndexedMessage(handle, entry))
      );
      const readMessages = messages.filter(
        (message): message is FactoryDroidMessage => message !== undefined
      );
      if (readMessages.length !== pageEntries.length) return undefined;
      const pageMessages = await populateMessagesWithPdfContent(readMessages);
      // A page can start on tool results whose tool use is the next older
      // message.
      const olderEntry = display
        ? entries[startIndex + pageEntries.length]
        : undefined;
      const olderMessage = olderEntry
        ? await readIndexedMessage(handle, olderEntry)
        : undefined;
      const projected = (
        display
          ? projectMessagesForDisplay(
              pageMessages,
              olderMessage ? [...pageMessages, olderMessage] : pageMessages
            )
          : pageMessages
      ).map(projectProgressUpdatesAsText);
      const window =
        maxBytes === undefined
          ? projected
          : takeNewestWithinBytes(
              projected.toReversed(),
              maxBytes
            ).toReversed();
      const hasMore = startIndex + window.length < entries.length;
      return {
        messages: window,
        hasMore,
        nextCursor:
          hasMore && window.length > 0 ? window.at(-1)?.id : undefined,
      };
    }
  );
}

/** Reads original durable blocks without starting or consulting a worker. */
export async function readSessionMessageBlocks(
  params: DaemonGetMessageBlocksRequestParams & { sessionPath: string }
): Promise<DaemonGetMessageBlocksResult> {
  const { sessionId, sessionPath, refs } = params;
  return await readStableTranscript(
    sessionId,
    sessionPath,
    async (handle, index) => {
      const history = getNormalizedHistory(index, undefined);
      const { entries } = history;
      const messages = new Map<string, FactoryDroidMessage>();
      for (const { messageId } of refs) {
        if (messages.has(messageId)) continue;
        const position = positionOfMessage(history, messageId);
        if (position === undefined) continue;
        const message = await readIndexedMessage(handle, entries[position]!);
        if (!message) return undefined;
        messages.set(messageId, message);
      }
      return {
        blocks: await Promise.all(
          refs.flatMap(({ messageId, blockIndex }) => {
            const block = messages.get(messageId)?.content[blockIndex];
            return block
              ? [
                  populatePdfDataFromDisk(block).then((full) => ({
                    messageId,
                    blockIndex,
                    block: full,
                  })),
                ]
              : [];
          })
        ),
      };
    }
  );
}
