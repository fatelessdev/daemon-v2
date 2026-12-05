import crypto from 'node:crypto';
import fs from 'node:fs';

import {
  PersistedDocumentPathBlockSchema,
  PersistedMessageBlocksRowSchema,
} from '@factory/common/session';
import { ImportableMessageEventSchema } from '@factory/common/session/jsonl';
import { SessionNotFoundError } from '@factory/droid-sdk';
import { DaemonSessionTransferRefusalReason } from '@factory/droid-sdk-core/protocol/daemon';
import {
  MessageRole,
  MessageVisibility,
  withEffectiveSeq,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  JsonRpcErrorCode,
  escapeJsonLineSeparators,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  SHARED_COPY_SUMMARY_MESSAGE_ID_PREFIX,
  SharedCopyMarkerKind,
  getSharedCopyMarkerMessageId,
  isSharedCopyMarkerMessageId,
} from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import { findSessionFilePath } from '@factory/runtime/session-paths';
import { readForkTranscriptEvents } from '@factory/runtime/session-paths/fork';
import { getFactoryDirName } from '@factory/utils/environment';
import {
  HARNESS_AUTHORED_REMINDER_MESSAGE_ID_PREFIX,
  SYSTEM_REMINDER_MESSAGE_ID_PREFIX,
} from '@factory/utils/session';

import {
  SESSION_HISTORY_CHUNK_UNITS,
  SESSION_HISTORY_MAX_BYTES,
} from '../constants/constants';
import { CopyableHistory } from './enums';
import { SessionTransferRefusalError } from './errors';
import { ImportableHistoryEventSchema, JsonObjectSchema } from './schemas';

import type { CompactionStateEvent } from '@factory/common/session';

function parseHistoryLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    // The parse message quotes the line, which is user content.
    logWarn('[Daemon] Session history line is not JSON', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return undefined;
  }
}

/**
 * Reads a PDF the transcript stored on disk, the way a session load restores
 * it. A missing file leaves the document empty, as it loads.
 */
async function readStoredDocument(documentPath: string): Promise<string> {
  try {
    return (await fs.promises.readFile(documentPath)).toString('base64');
  } catch (error) {
    logWarn('[Daemon] Session history document is unreadable', {
      cause: error,
    });
    return '';
  }
}

/**
 * A transcript line with each document's path dropped and a stored PDF's
 * content read into the document instead: the path names a file only this
 * machine has.
 */
async function withStoredDocumentsInlined(line: string): Promise<string> {
  const row = PersistedMessageBlocksRowSchema.safeParse(parseHistoryLine(line));
  if (
    !row.success ||
    !row.data.message.content.some(
      (block) => PersistedDocumentPathBlockSchema.safeParse(block).success
    )
  ) {
    return line;
  }
  const content = await Promise.all(
    row.data.message.content.map(async (block) => {
      const document = PersistedDocumentPathBlockSchema.safeParse(block);
      if (!document.success) return block;
      const { path: documentPath, ...source } = document.data.source;
      const isStoredPdf =
        source.media_type === 'application/pdf' && !source.data;
      return {
        ...document.data,
        source: isStoredPdf
          ? { ...source, data: await readStoredDocument(documentPath) }
          : source,
      };
    })
  );
  return escapeJsonLineSeparators(
    JSON.stringify({ ...row.data, message: { ...row.data.message, content } })
  );
}

/**
 * Fields of an imported row's `message` no member may supply: the ones that
 * attribute it, or a response it holds, to a person, which a member may not
 * set on a message it sends either, and copies of the envelope's own fields.
 * Loading a session spreads the message over its envelope, so a nested `id`
 * would replace the row's id and slip past the reminder rename.
 */
const UNIMPORTABLE_MESSAGE_FIELDS: ReadonlySet<string> = new Set([
  'author',
  'sender',
  'responded_by',
  'id',
  'parentId',
  'seq',
  'createdAt',
  'updatedAt',
]);

/** A message row without its {@link UNIMPORTABLE_MESSAGE_FIELDS}. */
function withoutUnimportableFields(line: string, event: unknown): string {
  const row = JsonObjectSchema.safeParse(event);
  if (!row.success || row.data.type !== 'message') return line;
  const message = JsonObjectSchema.safeParse(row.data.message);
  if (
    !message.success ||
    !Object.keys(message.data).some((key) =>
      UNIMPORTABLE_MESSAGE_FIELDS.has(key)
    )
  ) {
    return line;
  }
  const rest = Object.fromEntries(
    Object.entries(message.data).filter(
      ([key]) => !UNIMPORTABLE_MESSAGE_FIELDS.has(key)
    )
  );
  return escapeJsonLineSeparators(
    JSON.stringify({ ...row.data, message: rest })
  );
}

/**
 * Where an imported row filed as harness-authored moves: inside the reminder
 * prefix, so it stays a reminder, but outside the namespace providers with a
 * developer role send in that role. The harness the copy starts in did not
 * write it, and a member may not send a row under the reminder prefix either.
 */
const IMPORTED_REMINDER_MESSAGE_ID_PREFIX = `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}imported__`;

/**
 * Each of `harnessIds` with the id it moves to: under
 * {@link IMPORTED_REMINDER_MESSAGE_ID_PREFIX}, with a numeric suffix when that
 * id is in `occupiedIds`, the ids of the copy's rows. Each destination joins
 * `occupiedIds`, so no two rows end up sharing one.
 */
function importedReminderIds(
  harnessIds: readonly string[],
  occupiedIds: Set<string>
): Map<string, string> {
  const renamed = new Map<string, string>();
  for (const id of harnessIds) {
    if (renamed.has(id)) continue;
    const base = `${IMPORTED_REMINDER_MESSAGE_ID_PREFIX}${id.slice(HARNESS_AUTHORED_REMINDER_MESSAGE_ID_PREFIX.length)}`;
    let next = base;
    for (let suffix = 2; occupiedIds.has(next); suffix++) {
      next = `${base}-${suffix}`;
    }
    occupiedIds.add(next);
    renamed.set(id, next);
  }
  return renamed;
}

/**
 * `event` with each renamed id replaced in the fields that name a message: a
 * message row's id and parent id, and a compaction's anchor and render
 * cutoff. Message content and events this build does not know stay as
 * written. The same value when none of those fields names a renamed row.
 */
function withReminderIdsRenamed(
  event: unknown,
  renamed: ReadonlyMap<string, string>
): unknown {
  const row = JsonObjectSchema.safeParse(event);
  if (!row.success) return event;
  const rename = (value: unknown): string | undefined =>
    typeof value === 'string' ? renamed.get(value) : undefined;
  const fields: Record<string, unknown> = {};
  if (row.data.type === 'message') {
    const id = rename(row.data.id);
    const parentId = rename(row.data.parentId);
    if (id !== undefined) fields.id = id;
    if (parentId !== undefined) fields.parentId = parentId;
  } else if (row.data.type === 'compaction_state') {
    const cutoff = rename(row.data.uiRenderCutoffMessageId);
    if (cutoff !== undefined) fields.uiRenderCutoffMessageId = cutoff;
    const anchor = JsonObjectSchema.safeParse(row.data.anchorMessage);
    const anchorId = anchor.success ? rename(anchor.data.id) : undefined;
    if (anchor.success && anchorId !== undefined) {
      fields.anchorMessage = { ...anchor.data, id: anchorId };
    }
  }
  return Object.keys(fields).length > 0 ? { ...row.data, ...fields } : event;
}

/**
 * The lines of an imported history, without authorship, harness-authored
 * reminder ids or any shared copy marker, the seq one past every one of their
 * messages, and the kind of marker that ends it.
 */
type ImportableHistory = {
  lines: string[];
  nextSeq: number;
  kind: SharedCopyMarkerKind;
};

/**
 * Whether `events` is exactly the history `buildSummaryHistory` writes: the
 * handoff summary, then the members' user-only summary note. A transcript
 * that only contains such a note, from a personal fork of a summary copy,
 * holds more than the summary and stays a history copy.
 */
function isSummaryHistory(events: unknown[]): boolean {
  if (events.length !== 2) return false;
  const [compaction, note] = events;
  const compactionRow = JsonObjectSchema.safeParse(compaction);
  const noteRow = ImportableMessageEventSchema.safeParse(note);
  return (
    compactionRow.success &&
    compactionRow.data.type === 'compaction_state' &&
    noteRow.success &&
    noteRow.data.id.startsWith(SHARED_COPY_SUMMARY_MESSAGE_ID_PREFIX) &&
    noteRow.data.message.role === MessageRole.Assistant &&
    noteRow.data.message.visibility === MessageVisibility.UserOnly
  );
}

/**
 * The history `events` holds as one or more newline-terminated importable
 * events, or undefined when any line is not an importable event. A marker an
 * earlier copy ended with is left out: its sharer is not this copy's. Older
 * sending daemons export such a marker, for example from a personal fork of a
 * shared session.
 */
function parseImportableHistory(events: string): ImportableHistory | undefined {
  if (!events.endsWith('\n')) return undefined;
  const parsed: { line: string; event: unknown }[] = [];
  const messages: { seq?: number }[] = [];
  const occupiedIds = new Set<string>();
  const harnessIds: string[] = [];
  for (const line of events.slice(0, -1).split('\n')) {
    const event = parseHistoryLine(line);
    const message = ImportableMessageEventSchema.safeParse(event);
    if (message.success) {
      if (isSharedCopyMarkerMessageId(message.data.id)) continue;
      messages.push({ seq: message.data.seq });
      occupiedIds.add(message.data.id);
      if (
        message.data.id.startsWith(HARNESS_AUTHORED_REMINDER_MESSAGE_ID_PREFIX)
      ) {
        harnessIds.push(message.data.id);
      }
    } else if (!ImportableHistoryEventSchema.safeParse(event).success) {
      return undefined;
    }
    parsed.push({ line, event });
  }
  const kept = parsed.map(({ event }) => event);
  const renamed = importedReminderIds(harnessIds, occupiedIds);
  const lines = parsed.map(({ line, event }) => {
    const imported =
      renamed.size > 0 ? withReminderIdsRenamed(event, renamed) : event;
    return withoutUnimportableFields(
      imported === event
        ? line
        : escapeJsonLineSeparators(JSON.stringify(imported)),
      imported
    );
  });
  const lastSeq = withEffectiveSeq(messages).reduce(
    (max, { seq }) => Math.max(max, seq ?? max),
    -1
  );
  return {
    lines,
    nextSeq: lastSeq + 1,
    kind: isSummaryHistory(kept)
      ? SharedCopyMarkerKind.Summary
      : SharedCopyMarkerKind.History,
  };
}

/**
 * What a client that does not know the shared copy marker shows in its place,
 * by the copy's kind. Clients that know it render their own translated text
 * instead.
 */
const SHARED_COPY_MARKER_FALLBACK_TEXT: Record<SharedCopyMarkerKind, string> = {
  [SharedCopyMarkerKind.History]:
    'Messages above were copied from a personal session.',
  [SharedCopyMarkerKind.Summary]:
    'The summary above covers earlier work from a personal session.',
};

/**
 * The user-only row that ends a shared copy's history, marking where the
 * copied messages stop. The model never reads it. It is an assistant message
 * because session files keep only user and assistant messages; a system row
 * would be skipped when read back. It carries `seq`, one past the imported
 * rows' effective seqs, because the session stamps its next message from the
 * stamped seqs and the row count: a seq-less marker after a gap in those
 * seqs would share its seq with that message.
 */
function sharedCopyMarkerLine(kind: SharedCopyMarkerKind, seq: number): string {
  return escapeJsonLineSeparators(
    JSON.stringify({
      type: 'message',
      id: getSharedCopyMarkerMessageId(kind, crypto.randomUUID()),
      seq,
      timestamp: new Date().toISOString(),
      message: {
        role: MessageRole.Assistant,
        visibility: MessageVisibility.UserOnly,
        content: [
          { type: 'text', text: SHARED_COPY_MARKER_FALLBACK_TEXT[kind] },
        ],
      },
    })
  );
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

/**
 * Split JSONL text into chunks of at most SESSION_HISTORY_CHUNK_UNITS UTF-16
 * code units whose concatenation is the original text. A chunk ends after a
 * whole line when one fits; a single longer line is split mid-line, but never
 * between the two halves of a surrogate pair.
 */
function chunkHistory(text: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + SESSION_HISTORY_CHUNK_UNITS, text.length);
    if (end < text.length) {
      const lineEnd = text.lastIndexOf('\n', end - 1);
      if (lineEnd >= start) {
        end = lineEnd + 1;
      } else if (isHighSurrogate(text.charCodeAt(end - 1))) {
        end -= 1;
      }
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

function isSharedCopyMarkerRow(event: unknown): boolean {
  const row = JsonObjectSchema.safeParse(event);
  return (
    row.success &&
    row.data.type === 'message' &&
    typeof row.data.id === 'string' &&
    isSharedCopyMarkerMessageId(row.data.id)
  );
}

/**
 * The session's transcript lines after its header through its last completed
 * turn, and whether the session is empty: it starts with its header, and no
 * one has sent or been shown a message in it, answered or not. Hook receipts,
 * shared copy markers and rows only the model reads, such as setup
 * instructions, do not count. A transcript read without its header, as while
 * it is rewritten, is not empty, so it is never copied blank. Refuses a
 * transcript file over `maxBytes`.
 */
async function readCompletedTurns(
  sessionId: string,
  { maxBytes }: { maxBytes?: number } = {}
): Promise<{ events: string[]; isEmpty: boolean }> {
  const transcriptPath = findSessionFilePath({
    factoryHome: getFactoryHome(),
    factoryDirName: getFactoryDirName(),
    sessionId,
  });
  if (!transcriptPath) {
    throw new SessionNotFoundError(sessionId);
  }
  if (maxBytes !== undefined) {
    const { size } = await fs.promises.stat(transcriptPath);
    if (size > maxBytes) {
      throw new SessionTransferRefusalError(
        'Session history is too large to copy',
        {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          reason: DaemonSessionTransferRefusalReason.TooLarge,
          sessionId,
        }
      );
    }
  }
  const text = await fs.promises.readFile(transcriptPath, 'utf8');
  const { events, noConversation } = await readForkTranscriptEvents(
    text.split('\n').map((line) => line.replace(/\r$/, '')),
    { kind: 'lastCompletedTurn' }
  );
  const [header] = events;
  const startsWithHeader =
    header !== undefined &&
    JsonObjectSchema.safeParse(parseHistoryLine(header)).data?.type ===
      'session_start';
  return {
    events: events.slice(1),
    isEmpty: startsWithHeader && noConversation === true,
  };
}

/**
 * What of a session a copy can carry: its completed turns, nothing because
 * no one has sent a message yet, or nothing yet because its first turn is
 * still unanswered.
 */
export async function readCopyableHistory(
  sessionId: string
): Promise<CopyableHistory> {
  const { events, isEmpty } = await readCompletedTurns(sessionId);
  if (isEmpty) return CopyableHistory.Empty;
  return events.length > 0 ? CopyableHistory.Turns : CopyableHistory.Unanswered;
}

/**
 * The history pieces of a copy of a session no one has sent a message in:
 * one empty piece, since an import counts at least one history piece.
 */
export function emptySessionHistory(): string[] {
  return [''];
}

/**
 * The session's transcript through its last completed turn, as frame-sized
 * JSONL pieces with stored documents inlined, or the empty history of a
 * session no one has sent a message in. Refuses a transcript too large to
 * copy, or one whose first turn is still unanswered. A shared copy marker the
 * session inherited, for example as a personal fork of a shared copy, is left
 * out: a receiving daemon that does not drop it would keep it partway through
 * the new copy, naming that copy's creator as the sharer of earlier messages.
 */
export async function readSessionHistory(sessionId: string): Promise<string[]> {
  const { events, isEmpty } = await readCompletedTurns(sessionId, {
    maxBytes: SESSION_HISTORY_MAX_BYTES,
  });
  // Rows a completed turn would keep, such as setup instructions ahead of an
  // inherited marker, describe this machine and are not copied either.
  if (isEmpty) return emptySessionHistory();
  const lines: string[] = [];
  let bytes = 0;
  const append = (exported: string) => {
    bytes += Buffer.byteLength(exported, 'utf8');
    if (bytes > SESSION_HISTORY_MAX_BYTES) {
      throw new SessionTransferRefusalError(
        'Session history is too large to copy',
        {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          reason: DaemonSessionTransferRefusalReason.TooLarge,
          sessionId,
        }
      );
    }
    lines.push(exported);
  };
  for (const line of events) {
    if (isSharedCopyMarkerRow(parseHistoryLine(line))) continue;
    append(`${await withStoredDocumentsInlined(line)}\n`);
  }
  if (lines.length === 0) {
    throw new SessionTransferRefusalError('Session has no history to copy', {
      code: JsonRpcErrorCode.INVALID_PARAMS,
      reason: DaemonSessionTransferRefusalReason.InvalidHistory,
      sessionId,
    });
  }
  return chunkHistory(lines.join(''));
}

/**
 * The history a copy made from a summary starts with, as frame-sized JSONL
 * pieces: the handoff summary its Droid continues from, then the user-only
 * summary of the earlier work its members read. The model never reads that
 * row, so the copy's Droid sees the earlier work once, through the handoff
 * summary. The row is an assistant message because session files keep only
 * user and assistant messages; a system row would be skipped when read back.
 */
export function buildSummaryHistory(
  compactionState: CompactionStateEvent,
  membersSummary: string
): string[] {
  const events: unknown[] = [
    compactionState,
    {
      type: 'message',
      id: `${SHARED_COPY_SUMMARY_MESSAGE_ID_PREFIX}${crypto.randomUUID()}`,
      timestamp: new Date().toISOString(),
      message: {
        role: MessageRole.Assistant,
        visibility: MessageVisibility.UserOnly,
        content: [{ type: 'text', text: membersSummary }],
      },
    },
  ];
  const lines = events.map((event) => {
    if (!ImportableHistoryEventSchema.safeParse(event).success) {
      throw new MetaError('A summary history event is not importable');
    }
    return `${escapeJsonLineSeparators(JSON.stringify(event))}\n`;
  });
  return chunkHistory(lines.join(''));
}

/**
 * Another session's transcript pieces as the history the new session starts
 * with as `importedHistory`, every line validated first, without authorship
 * or harness-authored reminder ids, and ending with the shared copy marker: a
 * summary marker after the history `buildSummaryHistory` writes, a history
 * marker after any other. The empty history of a session no one has sent a
 * message in starts the new session empty, with no marker, as nothing above
 * it was copied.
 */
export function assembleSessionHistory(
  pieces: string[],
  sessionId: string
): string {
  const events = pieces.join('');
  if (events === '') return '';
  const history = parseImportableHistory(events);
  if (history === undefined) {
    throw new SessionTransferRefusalError(
      'Session history holds a line that is not a transcript event',
      {
        code: JsonRpcErrorCode.INVALID_PARAMS,
        reason: DaemonSessionTransferRefusalReason.InvalidHistory,
        sessionId,
      }
    );
  }
  if (history.lines.length === 0) {
    throw new SessionTransferRefusalError('Session has no history to import', {
      code: JsonRpcErrorCode.INVALID_PARAMS,
      reason: DaemonSessionTransferRefusalReason.InvalidHistory,
      sessionId,
    });
  }
  return `${[...history.lines, sharedCopyMarkerLine(history.kind, history.nextSeq)].join('\n')}\n`;
}
