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
  type FactoryDroidMessage,
  withEffectiveSeq,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { LfLineDecoder } from '@factory/droid-sdk-core/protocol/shared';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { visitTranscriptRecordBuffersReverse } from '@factory/runtime/session-paths';
import { rewriteSessionSummaryLineAsync } from '@factory/runtime/session-paths/summary';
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
        continue;
      }

      if (event.type !== 'message') {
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
    messages: messageEvents.map(convertMessageEventToFactoryDroidMessage),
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

async function* sessionLines(sessionPath: string): AsyncGenerator<string> {
  const fileStream = fs.createReadStream(sessionPath);
  try {
    for await (const line of readLfDelimitedLines(fileStream)) {
      if (line.trim()) yield line;
    }
  } finally {
    fileStream.destroy();
  }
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

/**
 * Head pass: the first session_start row, skipping any preamble ahead of it,
 * as the full reader does. Normally one stream chunk.
 */
export async function readSessionStart(sessionPath: string): Promise<{
  sessionMetadata: SessionSummaryEvent;
  shouldRewriteSessionSummary: boolean;
}> {
  for await (const line of sessionLines(sessionPath)) {
    const { event } = parseSessionJsonlLine(line);
    if (event?.type !== 'session_start') continue;
    return {
      sessionMetadata: SessionSummaryEventSchema.parse(event),
      shouldRewriteSessionSummary: hasLegacySessionTitle(event),
    };
  }
  throw new MetaError('Invalid session file: missing session_start event', {
    path: sessionPath,
  });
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
 */
async function readRetainedWindow(
  sessionPath: string,
  anchorMessageId: string
): Promise<{
  events: DroidMessageEvent[];
  foundAnchor: boolean;
  wasTruncated: boolean;
}> {
  const events: DroidMessageEvent[] = [];
  let foundAnchor = false;
  let wasTruncated = false;
  let windowHasSeqlessRows = false;
  let seqlessRowsBeforeWindow = 0;
  let seqBeforeWindow = -1;

  await visitTranscriptRecordBuffersReverse(sessionPath, (record) => {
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
    if (event.type !== 'message') return;
    if (!foundAnchor) {
      events.push(event);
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
  });

  events.reverse();
  return {
    events: withEffectiveSeq(events, seqBeforeWindow + seqlessRowsBeforeWindow),
    foundAnchor,
    wasTruncated,
  };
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
 *    its record. Only the retained rows are converted into runtime messages.
 *
 * In append-ordered transcripts the I/O is the retained suffix (in whole
 * chunks) plus the head read; a record persisted far ahead of its anchor
 * widens the selection scan but never what is buffered. Held memory is the
 * retained events and their conversions plus one chunk and the longest open
 * line.
 *
 * With fewer than two LLM compactions, or when the selected anchor cannot be
 * resolved (a record without an anchor id, or an anchor message absent from
 * the file), the full transcript is read: hiding history requires the
 * previous compaction's own anchor, never an older compaction's.
 *
 * A `targetMessageId` (rewind) always reads the full transcript.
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
  const window = await readRetainedWindow(
    sessionPath,
    selection.previousLlmAnchorId
  );

  if (head.shouldRewriteSessionSummary) {
    await rewriteLegacySessionSummaryLine(sessionPath);
  }

  const retainedFromAnchorId = window.foundAnchor
    ? selection.previousLlmAnchorId
    : undefined;
  if (retainedFromAnchorId) {
    logInfo('[sessionJsonl] Loaded session history from a compaction anchor', {
      messageId: retainedFromAnchorId,
      totalMessages: window.events.length,
    });
  }

  return {
    sessionMetadata: head.sessionMetadata,
    messages: window.events.map(convertMessageEventToFactoryDroidMessage),
    latestCompaction: selection.latestCompaction,
    ...(retainedFromAnchorId ? { retainedFromAnchorId } : {}),
    wasTruncated: window.wasTruncated,
  };
}

/**
 * The history the acting model works from: the latest LLM compaction summary
 * and the messages after its anchor. One reverse pass stops at the anchor, so
 * summarized rows are never parsed. Malformed rows are skipped. A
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
  let compaction: CompactionStateEvent | undefined;
  let anchorPosition: number | undefined;

  await visitTranscriptRecordBuffersReverse(sessionPath, (record) => {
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
  });

  return {
    messages: events
      .slice(0, anchorPosition)
      .reverse()
      .map(convertMessageEventToFactoryDroidMessage),
    ...(compaction?.summaryText
      ? { compactionSummary: compaction.summaryText }
      : {}),
  };
}
