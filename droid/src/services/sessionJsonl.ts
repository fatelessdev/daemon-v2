import * as fs from 'fs';
import { StringDecoder } from 'node:string_decoder';

import {
  convertMessageEventToFactoryDroidMessage,
  type DroidMessageEvent,
} from '@factory/common/session';
import {
  SessionSummaryEventSchema,
  type SessionSummaryEvent,
} from '@factory/common/session/summary';
import {
  canonicalizeToolCallIds,
  createToolCallIdNamer,
  isWorkstreamSetupMessage,
  readsToolCallHistory,
  MessageContentBlockType,
  MessageVisibility,
  toolCallNamingStub,
  type ContentBlock,
  type FactoryDroidMessage,
  type TextBlock,
  type ToolResultBlock,
  withEffectiveSeq,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { LfLineDecoder } from '@factory/droid-sdk-core/protocol/shared';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  visitTranscriptRecordBuffers,
  visitTranscriptRecordBuffersReverse,
} from '@factory/runtime/session-paths';
import {
  readSessionStartRecord,
  rewriteSessionSummaryLineAsync,
} from '@factory/runtime/session-paths/summary';
import {
  getCompactionNoticeEvent,
  getCompactionNoticeKey,
} from '@factory/utils/messages';
import {
  MALFORMED_JSONL_LINE_WARNING,
  hasLegacySessionTitle,
  parseSessionJsonlLine,
} from '@factory/utils/session';

import { CompactionSummaryKind } from '@/hooks/compaction/enums';
import type {
  CompactionTruncatedResult,
  DroidSession,
  ModelContextWindow,
  ReadSessionJsonlOptions,
  CompactionStateEvent,
  TranscriptAtCompaction,
} from '@/services/types';
import { setSecureFilePermissionsSync } from '@/utils/filePermissions';

/**
 * Read session JSONL using LF-only framing.
 *
 * Use this instead of `readline` so valid `U+2028`/`U+2029` string content
 * remains inside its JSON record. One trailing CR is removed for CRLF files.
 */
export async function* readLfDelimitedLines(
  stream: fs.ReadStream
): AsyncGenerator<string> {
  const decoder = new LfLineDecoder();
  const stringDecoder = new StringDecoder('utf8');
  for await (const chunk of stream) {
    let text: string;
    if (typeof chunk === 'string') {
      text = chunk;
    } else if (Buffer.isBuffer(chunk)) {
      text = stringDecoder.write(chunk);
    } else {
      throw new MetaError('Unexpected session stream chunk type');
    }
    for (const line of decoder.push(text)) {
      yield line;
    }
  }
  for (const line of decoder.push(stringDecoder.end())) {
    yield line;
  }
  for (const line of decoder.finish()) {
    yield line;
  }
}

/** Drop the legacy title field from the summary line, under the append lock. */
async function rewriteLegacySessionSummaryLine(
  sessionPath: string
): Promise<void> {
  await rewriteSessionSummaryLineAsync(
    sessionPath,
    (summary, { hasLegacyTitle }) => (hasLegacyTitle ? summary : undefined),
    {
      allowPreamble: true,
      afterWrite: (_summary, stats) => {
        setSecureFilePermissionsSync(sessionPath);
        if (stats) fs.utimesSync(sessionPath, stats.atime, stats.mtime);
      },
    }
  );
}

export function buildDroidSessionFromJsonlResult(params: {
  sessionMetadata: SessionSummaryEvent;
  messages: FactoryDroidMessage[];
}): DroidSession {
  const { sessionMetadata, messages } = params;

  return {
    id: sessionMetadata.id,
    title: sessionMetadata.title,
    owner: sessionMetadata.owner,
    cwd: sessionMetadata.cwd,
    decompSessionType: sessionMetadata.decompSessionType,
    decompMissionId: sessionMetadata.decompMissionId,
    messages,
  };
}

/**
 * The notice row a load inserts at a compaction record. A record anchored
 * only by index resolves against loaded row positions, which an inserted row
 * would shift, so it gets none.
 */
function getLoadedCompactionNotice(
  compaction: CompactionStateEvent,
  followsMessage: boolean
): DroidMessageEvent | undefined {
  const { id, index } = compaction.anchorMessage ?? {};
  if (id === undefined && index !== undefined && index >= 0) return undefined;
  return getCompactionNoticeEvent(compaction, { followsMessage });
}

async function readSessionSummaryAndMessageEventsFromJsonl(
  options: ReadSessionJsonlOptions
): Promise<{
  sessionMetadata: SessionSummaryEvent;
  messageEvents: DroidMessageEvent[];
  latestCompaction: CompactionStateEvent | null;
  targetMessageIndex?: number;
}> {
  const { sessionPath, targetMessageId } = options;

  if (!fs.existsSync(sessionPath)) {
    throw new MetaError('Session file not found', { path: sessionPath });
  }

  const messageEvents: DroidMessageEvent[] = [];
  let sessionMetadata: SessionSummaryEvent | null = null;
  let latestCompaction: CompactionStateEvent | null = null;
  let targetMessageIndex: number | undefined;
  let shouldRewriteSessionSummary = false;
  // A persisted notice takes its record's place, since only it can carry the
  // compacted count.
  const projectedNoticeIndexes = new Map<string, number>();

  const fileStream = fs.createReadStream(sessionPath);

  try {
    for await (const line of readLfDelimitedLines(fileStream)) {
      if (!line.trim()) continue;

      const { event, error } = parseSessionJsonlLine(line);
      if (!event) {
        logWarn(MALFORMED_JSONL_LINE_WARNING, {
          path: sessionPath,
          errorMessage: error?.message,
        });
        continue;
      }

      if (event.type === 'session_start') {
        // The first summary row is the one the legacy rewriter edits and
        // the head pass returns, so it is the canonical one.
        if (!sessionMetadata) {
          sessionMetadata = SessionSummaryEventSchema.parse(event);
          shouldRewriteSessionSummary = hasLegacySessionTitle(event);
        }
        continue;
      }

      if (event.type === 'compaction_state') {
        latestCompaction = event as CompactionStateEvent;
        // The first entry is always a message, since a notice needs one first.
        const notice = getLoadedCompactionNotice(
          latestCompaction,
          messageEvents.length > 0
        );
        if (notice) {
          projectedNoticeIndexes.set(notice.id, messageEvents.length);
          messageEvents.push(notice);
        }
        continue;
      }

      if (event.type !== 'message') continue;

      const noticeKey = getCompactionNoticeKey(event.id);
      const projectedIndex =
        noticeKey === undefined
          ? undefined
          : projectedNoticeIndexes.get(noticeKey);
      if (projectedIndex !== undefined) {
        messageEvents[projectedIndex] = event;
        continue;
      }

      if (targetMessageId && event.id === targetMessageId) {
        messageEvents.push(event);
        targetMessageIndex = messageEvents.length;
        break;
      }

      messageEvents.push(event);
    }
  } finally {
    fileStream.destroy();
  }

  if (!sessionMetadata) {
    throw new MetaError('Invalid session file: missing session_start event', {
      path: sessionPath,
    });
  }

  if (shouldRewriteSessionSummary) {
    await rewriteLegacySessionSummaryLine(sessionPath);
  }

  return {
    sessionMetadata,
    messageEvents: withEffectiveSeq(messageEvents),
    latestCompaction,
    targetMessageIndex,
  };
}

export async function readSessionSummaryAndMessagesFromJsonl(
  options: ReadSessionJsonlOptions
): Promise<{
  sessionMetadata: SessionSummaryEvent;
  messages: FactoryDroidMessage[];
  latestCompaction: CompactionStateEvent | null;
  targetMessageIndex?: number;
}> {
  const {
    sessionMetadata,
    messageEvents,
    latestCompaction,
    targetMessageIndex,
  } = await readSessionSummaryAndMessageEventsFromJsonl(options);

  return {
    sessionMetadata,
    messages: canonicalizeToolCallIds(
      messageEvents.map(convertMessageEventToFactoryDroidMessage)
    ),
    latestCompaction,
    targetMessageIndex,
  };
}

function isLlmCompaction(compaction: CompactionStateEvent): boolean {
  return (
    (compaction.summaryKind ?? CompactionSummaryKind.LlmSummary) ===
    CompactionSummaryKind.LlmSummary
  );
}

/**
 * Selection pass: walk compaction records from the end of the file. The
 * latest record of any kind is what request assembly resumes from; the
 * second LLM record from the end is the previous compaction, whose anchor
 * starts the retained window. Stops at that record, so with records
 * appended after their anchors this stays within the retained suffix; a
 * record persisted far ahead of its anchor extends the scan accordingly.
 * Nothing is buffered: lines without the record token are skipped unparsed,
 * and the parsed type check keeps matching text inside a message from
 * acting as a record.
 */
async function selectRetainedWindow(sessionPath: string): Promise<{
  latestCompaction: CompactionStateEvent | null;
  /** Anchor of the previous LLM compaction; undefined means read in full. */
  previousLlmAnchorId: string | undefined;
}> {
  let latestCompaction: CompactionStateEvent | null = null;
  let llmRecordsSeen = 0;
  let previousLlmAnchorId: string | undefined;

  await visitTranscriptRecordBuffersReverse(sessionPath, (record) => {
    if (!record.includes('"compaction_state"')) return;
    const { event } = parseSessionJsonlLine(record.toString('utf8').trim());
    if (event?.type !== 'compaction_state') return;

    const compaction = event as CompactionStateEvent;
    latestCompaction ??= compaction;
    if (!isLlmCompaction(compaction)) return;
    if (++llmRecordsSeen === 2) {
      previousLlmAnchorId = compaction.anchorMessage?.id;
      return false;
    }
  });

  return { latestCompaction, previousLlmAnchorId };
}

/** Where a prefix row holds a result the namer took as its call's answer. */
interface AnswerSource {
  offset: number;
  blockIndex: number;
}

/** The result `source` locates, from the row that holds it. */
async function readAnswer(
  sessionPath: string,
  { offset, blockIndex }: AnswerSource
): Promise<ToolResultBlock> {
  let answer: ContentBlock | undefined;
  await visitTranscriptRecordBuffers(
    sessionPath,
    (row) => {
      const { event } = parseSessionJsonlLine(row.toString('utf8').trim());
      if (event?.type === 'message') {
        answer =
          convertMessageEventToFactoryDroidMessage(event).content[blockIndex];
      }
      return false;
    },
    { startByte: offset }
  );
  if (answer?.type !== MessageContentBlockType.ToolResult) {
    throw new MetaError('Session transcript changed while it was read', {
      path: sessionPath,
    });
  }
  return answer;
}

/**
 * Names messages as a read of the whole transcript names them. The namer
 * reads each row from every row before it, so every message row ahead of the
 * kept ones goes through it, in file order; none is skipped by the ids it
 * holds, as a row can name a call it holds no id of. A row that is not kept
 * passes with only what the namer reads, each answer's content a token for
 * where it sits, so the pass holds no tool output; a kept result that reads
 * as such an answer is read back from its row.
 */
function createTranscriptNamer(sessionPath: string) {
  const name = createToolCallIdNamer();
  const sources = new Map<object, AnswerSource>();
  // A token object, not text: a kept row's own result can hold any text.
  const stub = (message: FactoryDroidMessage, offset: number) =>
    toolCallNamingStub(message, (blockIndex) => {
      const token: TextBlock = { type: MessageContentBlockType.Text, text: '' };
      sources.set(token, { offset, blockIndex });
      return [token];
    });
  return {
    /** Names a row that is not kept. */
    pass(row: Buffer, { offset }: { offset: number }): void {
      const { event } = parseSessionJsonlLine(row.toString('utf8').trim());
      if (event?.type === 'message') {
        name(stub(convertMessageEventToFactoryDroidMessage(event), offset));
      }
    },
    keep: (message: FactoryDroidMessage) => name(message),
    /** `named` with each answer a passed row holds read back from that row. */
    async withAnswers(
      named: FactoryDroidMessage[]
    ): Promise<FactoryDroidMessage[]> {
      return await Promise.all(
        named.map(async (message) => {
          let content: ContentBlock[] | undefined;
          for (const [index, block] of message.content.entries()) {
            if (
              block.type !== MessageContentBlockType.ToolResult ||
              !Array.isArray(block.content)
            ) {
              continue;
            }
            const source = sources.get(block.content[0] ?? {});
            if (!source) continue;
            content ??= [...message.content];
            content[index] = {
              ...(await readAnswer(sessionPath, source)),
              toolUseId: block.toolUseId,
            };
          }
          return content ? { ...message, content } : message;
        })
      );
    },
  };
}

/**
 * `window`, the message rows from byte `startByte` to the end of the file,
 * as a read of the whole transcript gives them. A window none of whose
 * messages `readsToolCallHistory` reads alone; any other replays the rows
 * ahead of it.
 */
async function nameWindowToolCalls(
  sessionPath: string,
  window: FactoryDroidMessage[],
  startByte: number
): Promise<FactoryDroidMessage[]> {
  if (!window.some(readsToolCallHistory)) {
    return window;
  }
  const namer = createTranscriptNamer(sessionPath);
  await visitTranscriptRecordBuffers(sessionPath, namer.pass, {
    endByte: startByte,
  });
  return await namer.withAnswers(window.map(namer.keep));
}

/**
 * The messages a picker takes from the transcript, in file order, as a read
 * of the whole transcript gives them. A picker sees every row in order and
 * returns the message of each row it takes; each pass gets a new one. When a
 * picked message `readsToolCallHistory`, a second pass names the picked
 * rows among all the others.
 */
export async function readPickedMessages(
  sessionPath: string,
  createPicker: () => (row: Buffer) => FactoryDroidMessage | undefined
): Promise<FactoryDroidMessage[]> {
  const picked: FactoryDroidMessage[] = [];
  const pick = createPicker();
  await visitTranscriptRecordBuffers(sessionPath, (row) => {
    const message = pick(row);
    if (message) picked.push(message);
  });
  if (!picked.some(readsToolCallHistory)) {
    return picked;
  }
  const namer = createTranscriptNamer(sessionPath);
  const named: FactoryDroidMessage[] = [];
  const pickAgain = createPicker();
  await visitTranscriptRecordBuffers(sessionPath, (row, location) => {
    const message = pickAgain(row);
    if (message) named.push(namer.keep(message));
    else namer.pass(row, location);
  });
  return await namer.withAnswers(named);
}

/**
 * Head pass: the first session_start row, skipping any preamble ahead of it,
 * as the full reader does. Normally one read.
 */
export async function readSessionStart(sessionPath: string): Promise<{
  sessionMetadata: SessionSummaryEvent;
  shouldRewriteSessionSummary: boolean;
}> {
  const found = await readSessionStartRecord(sessionPath);
  if (!found) {
    throw new MetaError('Invalid session file: missing session_start event', {
      path: sessionPath,
    });
  }
  return {
    sessionMetadata: SessionSummaryEventSchema.parse(found.record),
    shouldRewriteSessionSummary: hasLegacySessionTitle(found.record),
  };
}

/**
 * Retention pass: message events from the end of the file back to
 * `anchorMessageId` inclusive, each with its effective seq, then on to the
 * nearest earlier message (or the head) to learn whether anything precedes
 * the anchor on disk. A window holding rows persisted before `seq` existed
 * instead walks on to the nearest earlier stamped message (or the head),
 * counting the seq-less rows in between, so its rows get the same effective
 * seq a full read yields; only that transitional window pays for the prefix.
 * Rows between a record and an anchor persisted after it are excluded, as
 * they sit ahead of the anchor line. Reaching the head without meeting the
 * anchor means the anchor is not in the file; the events collected by then
 * are the whole transcript, which is the fail-open result. Held memory is
 * the retained events plus the iterator's chunk and open line.
 *
 * With `through`, the window ends where that compaction was persisted: rows
 * after both its record and its anchor are skipped. `holdsThrough` says
 * whether the file held the record and, when the record names one, the
 * anchor; `previous` is the compaction record persisted before it.
 */
async function readRetainedWindow(
  sessionPath: string,
  anchorMessageId: string | undefined,
  through?: { recordId: string; anchorId?: string }
): Promise<{
  events: DroidMessageEvent[];
  /** Where the oldest retained row starts. */
  startByte: number;
  foundAnchor: boolean;
  holdsThrough: boolean;
  previous?: CompactionStateEvent;
  wasTruncated: boolean;
}> {
  const events: DroidMessageEvent[] = [];
  let startByte = 0;
  let foundAnchor = false;
  let wasTruncated = false;
  let windowHasSeqlessRows = false;
  let seqlessRowsBeforeWindow = 0;
  let seqBeforeWindow = -1;
  let heldRecord = false;
  let heldThroughAnchor = false;
  let previous: CompactionStateEvent | undefined;

  await visitTranscriptRecordBuffersReverse(
    sessionPath,
    (record, { offset }) => {
      const line = record.toString('utf8').trim();
      if (!line) return;
      const { event, error } = parseSessionJsonlLine(line);
      if (!event) {
        logWarn(MALFORMED_JSONL_LINE_WARNING, {
          path: sessionPath,
          errorMessage: error?.message,
        });
        return;
      }
      if (through) {
        if (event.type === 'compaction_state') {
          if (event.id === through.recordId) heldRecord = true;
          else if (heldRecord) previous ??= event as CompactionStateEvent;
        }
        heldThroughAnchor ||=
          event.type === 'message' && event.id === through.anchorId;
        if (!heldRecord && !heldThroughAnchor) return;
      }
      if (event.type === 'compaction_state') {
        // A compaction's own transcript is what the model saw, so it gets no
        // display notices.
        if (foundAnchor || through) return;
        // Read newest first, a record before the anchor sits after the anchor
        // message in the file.
        const notice = getLoadedCompactionNotice(
          event as CompactionStateEvent,
          true
        );
        // A newer persisted copy of the notice was collected first.
        if (
          notice &&
          !events.some((row) => getCompactionNoticeKey(row.id) === notice.id)
        ) {
          events.push(notice);
        }
        return;
      }
      if (event.type !== 'message') return;
      if (!foundAnchor) {
        events.push(event);
        startByte = offset;
        foundAnchor = event.id === anchorMessageId;
        windowHasSeqlessRows ||= event.seq === undefined;
        return;
      }
      wasTruncated = true;
      if (!windowHasSeqlessRows) return false;
      if (event.seq === undefined) {
        seqlessRowsBeforeWindow += 1;
        return;
      }
      seqBeforeWindow = event.seq;
      return false;
    }
  );

  events.reverse();
  return {
    events: withEffectiveSeq(events, seqBeforeWindow + seqlessRowsBeforeWindow),
    startByte,
    foundAnchor,
    holdsThrough:
      heldRecord && (through?.anchorId === undefined || heldThroughAnchor),
    previous,
    wasTruncated,
  };
}

/**
 * The transcript as compaction `through` found it: the message rows the
 * session held when it was persisted, and the compaction record before it,
 * whose summary those rows were last folded by. Unlike the resume reader,
 * this never writes to the session file. A file that lacks the compaction's
 * record or the anchor it names, a missing file included, does not hold the
 * window, and that is an error: only a window the file does hold may be
 * empty.
 */
export async function readTranscriptAtCompaction(
  sessionPath: string,
  through: { recordId: string; anchorId?: string }
): Promise<TranscriptAtCompaction> {
  const { events, holdsThrough, previous } = await readRetainedWindow(
    sessionPath,
    undefined,
    through
  );
  if (!holdsThrough) {
    throw new MetaError('Session file does not hold the compaction', {
      path: sessionPath,
      anchorMessageId: through.anchorId,
    });
  }
  return {
    messages: canonicalizeToolCallIds(
      events.map(convertMessageEventToFactoryDroidMessage)
    ),
    previous,
  };
}

/**
 * A workstream's setup row from the rows ahead of `endByte`. A launch writes
 * it before the first prompt, so the scan ends at the first row the model
 * sees. User-only rows, such as a worktree checkout's, can precede it, and a
 * fork keeps the row its source wrote, under the source's id.
 */
async function readLeadingWorkstreamSetupRow(
  sessionPath: string,
  endByte: number
): Promise<FactoryDroidMessage | undefined> {
  let found: FactoryDroidMessage | undefined;
  await visitTranscriptRecordBuffers(
    sessionPath,
    (record) => {
      const { event } = parseSessionJsonlLine(record.toString('utf8').trim());
      if (event?.type !== 'message') return;
      const { role, visibility } = event.message;
      if (isWorkstreamSetupMessage({ id: event.id, role, visibility })) {
        found = convertMessageEventToFactoryDroidMessage(event);
        return false;
      }
      if (visibility === undefined || visibility === MessageVisibility.Both) {
        return false;
      }
    },
    { endByte }
  );
  return found;
}

/**
 * Compaction-aware session reader for resume.
 *
 * The retained transcript is a suffix of the file: everything from the
 * anchor (last summarized message) of the second-to-last LLM compaction
 * onward, which is what the previous compaction kept in context plus the
 * whole segment the latest one summarized. Two reverse passes select and
 * then materialize that suffix, plus a head read for session_start:
 *
 * 1. {@link selectRetainedWindow} walks records back from the end and stops
 *    at the previous LLM compaction. Provider-switch serializations never
 *    own the window, though the latest record of any kind is still reported
 *    as `latestCompaction` so request assembly resumes from it.
 * 2. {@link readRetainedWindow} walks message rows back from the end and
 *    stops just past that anchor, wherever the anchor line sits relative to
 *    its record.
 * 3. {@link nameWindowToolCalls} replays the rows ahead of the window through
 *    the namer, so the window's ids and answers are the ones the full read
 *    gives.
 *
 * A record persisted far ahead of its anchor widens the selection scan but
 * never what is buffered. Held memory is the retained events and their
 * conversions plus one chunk and the longest open line, and while naming,
 * the prefix's tool call names without their output.
 *
 * With fewer than two LLM compactions, or when the selected anchor cannot be
 * resolved (a record without an anchor id, or an anchor message absent from
 * the file), the full transcript is read: hiding history requires the
 * previous compaction's own anchor, never an older compaction's.
 *
 * A `targetMessageId` (rewind) always reads the full transcript.
 *
 * A workstream's setup row ahead of the window leads the retained messages,
 * so a client showing the thread from its start keeps the setup.
 */
export async function readSessionWithCompactionTruncation(
  options: ReadSessionJsonlOptions
): Promise<CompactionTruncatedResult> {
  const { sessionPath, targetMessageId } = options;

  if (!fs.existsSync(sessionPath)) {
    throw new MetaError('Session file not found', { path: sessionPath });
  }

  const selection = targetMessageId
    ? undefined
    : await selectRetainedWindow(sessionPath);
  if (!selection?.previousLlmAnchorId) {
    const full = await readSessionSummaryAndMessagesFromJsonl(options);
    return {
      sessionMetadata: full.sessionMetadata,
      messages: full.messages,
      latestCompaction: full.latestCompaction,
      wasTruncated: false,
    };
  }

  const head = await readSessionStart(sessionPath);
  // Before any offset is taken: the migration rewrites the head line, which
  // moves every later row.
  if (head.shouldRewriteSessionSummary) {
    await rewriteLegacySessionSummaryLine(sessionPath);
  }
  const window = await readRetainedWindow(
    sessionPath,
    selection.previousLlmAnchorId
  );

  const retainedFromAnchorId = window.foundAnchor
    ? selection.previousLlmAnchorId
    : undefined;
  if (retainedFromAnchorId) {
    logInfo('[sessionJsonl] Loaded session history from a compaction anchor', {
      messageId: retainedFromAnchorId,
      totalMessages: window.events.length,
    });
  }

  const setupRow = window.wasTruncated
    ? await readLeadingWorkstreamSetupRow(sessionPath, window.startByte)
    : undefined;
  const messages = await nameWindowToolCalls(
    sessionPath,
    window.events.map(convertMessageEventToFactoryDroidMessage),
    window.startByte
  );

  return {
    sessionMetadata: head.sessionMetadata,
    messages: setupRow ? [setupRow, ...messages] : messages,
    latestCompaction: selection.latestCompaction,
    ...(retainedFromAnchorId ? { retainedFromAnchorId } : {}),
    wasTruncated: window.wasTruncated,
  };
}

/**
 * The history the acting model works from: the latest LLM compaction summary
 * and the messages after its anchor. One reverse pass stops at the anchor and
 * holds only the window; the rows ahead of it are replayed through the namer
 * ({@link nameWindowToolCalls}). Malformed rows are skipped. A
 * provider-switch record serializes messages that remain on disk, so it never
 * bounds the window. Without an LLM compaction, or when its anchor is not in
 * the file, every message is returned. Unlike the resume reader, this never
 * writes to the session file.
 */
export async function readModelContextWindow(
  sessionPath: string
): Promise<ModelContextWindow> {
  // Newest first until the window is complete.
  const events: DroidMessageEvent[] = [];
  const offsets: number[] = [];
  let compaction: CompactionStateEvent | undefined;
  let anchorPosition: number | undefined;

  await visitTranscriptRecordBuffersReverse(
    sessionPath,
    (record, { offset }) => {
      const line = record.toString('utf8').trim();
      if (!line) return;
      const { event } = parseSessionJsonlLine(line);
      if (!event) return;
      if (event.type === 'compaction_state') {
        const candidate = event as CompactionStateEvent;
        if (compaction || !isLlmCompaction(candidate)) return;
        compaction = candidate;
        // The anchor row can sit after its record on disk.
        const seen = events.findIndex(
          (message) => message.id === candidate.anchorMessage?.id
        );
        if (seen < 0) return;
        anchorPosition = seen;
        return false;
      }
      if (event.type !== 'message') return;
      if (compaction && event.id === compaction.anchorMessage?.id) {
        anchorPosition = events.length;
        return false;
      }
      events.push(event);
      offsets.push(offset);
    }
  );

  const window = events.slice(0, anchorPosition);
  return {
    messages: await nameWindowToolCalls(
      sessionPath,
      window.reverse().map(convertMessageEventToFactoryDroidMessage),
      offsets[window.length - 1] ?? 0
    ),
    ...(compaction?.summaryText
      ? { compactionSummary: compaction.summaryText }
      : {}),
  };
}
