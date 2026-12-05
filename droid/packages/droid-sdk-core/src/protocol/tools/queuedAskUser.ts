/**
 * The transcript record of a queued (non-blocking) AskUser set, shared by the
 * session that writes it and every client that renders it.
 */

import {
  ASK_USER_ANSWER_MESSAGE_ID_PREFIX,
  ASK_USER_RECEIPT_MESSAGE_ID_PREFIX,
  QUEUED_ASK_USER_RESULT_LINE,
} from './constants';
import { QueuedAskUserResolution } from './enums';

import type { QueuedAskUserRecord } from './types';

const RECORD_HEADER =
  /^(Answered|Dismissed|Superseded) queued questions \(AskUser call ([^)]+)\):/;
const RECORD_RESOLUTIONS = {
  Answered: QueuedAskUserResolution.Answered,
  Dismissed: QueuedAskUserResolution.Dismissed,
  Superseded: QueuedAskUserResolution.Superseded,
} as const;
const QUESTION_PREFIX = 'Q: ';
const ANSWER_PREFIX = 'A: ';

export function getAskUserAnswerMessageId(toolCallId: string): string {
  return `${ASK_USER_ANSWER_MESSAGE_ID_PREFIX}${toolCallId}`;
}

/** The tool call id an AskUser answer record's id names, if it is one. */
export function parseAskUserAnswerMessageId(
  messageId: string
): string | undefined {
  return messageId.startsWith(ASK_USER_ANSWER_MESSAGE_ID_PREFIX)
    ? messageId.slice(ASK_USER_ANSWER_MESSAGE_ID_PREFIX.length)
    : undefined;
}

export function getAskUserReceiptMessageId(toolCallId: string): string {
  return `${ASK_USER_RECEIPT_MESSAGE_ID_PREFIX}${toolCallId}`;
}

/** The tool call id an AskUser answer receipt's id names, if it is one. */
export function parseAskUserReceiptMessageId(
  messageId: string
): string | undefined {
  return messageId.startsWith(ASK_USER_RECEIPT_MESSAGE_ID_PREFIX)
    ? messageId.slice(ASK_USER_RECEIPT_MESSAGE_ID_PREFIX.length)
    : undefined;
}

const ALREADY_PENDING_LINE =
  /^Not queued again: these questions are already pending as AskUser call (\S+)\. The user's answers will arrive later as a user message; keep working\.$/;

/**
 * The executor's verdict on a queued call repeating a pending set's
 * questions, the first line of the call's result. Transcripts keep it and
 * readers read it back, so its wording is persisted format.
 */
export function formatQueuedAskUserAlreadyPending(toolCallId: string): string {
  return `Not queued again: these questions are already pending as AskUser call ${toolCallId}. The user's answers will arrive later as a user message; keep working.`;
}

/**
 * The set a result's not-queued-again verdict names, if its first line is
 * one. Later lines list pending sets' questions, which can quote anything.
 */
export function parseQueuedAskUserAlreadyPending(
  result: string
): string | undefined {
  return ALREADY_PENDING_LINE.exec(result.split('\n', 1)[0] ?? '')?.[1];
}

const SUPERSEDES_LINE =
  /^It replaces AskUser call (\S+), which no longer waits for the user; no answer to it will arrive\.$/;

/**
 * The line after a queued call's first when the call replaced a pending set
 * that it asked again with a new explanation. Transcripts keep it and readers
 * read it back, so its wording is persisted format.
 */
export function formatQueuedAskUserSupersedes(toolCallId: string): string {
  return `It replaces AskUser call ${toolCallId}, which no longer waits for the user; no answer to it will arrive.`;
}

/**
 * The set a queued call's result says the call replaced, if it says so. Only
 * the line after the queued line can: later lines list pending sets'
 * questions, which can quote anything.
 */
export function parseQueuedAskUserSupersedes(
  result: string
): string | undefined {
  const [first, second] = result.split('\n', 2);
  return first === QUEUED_ASK_USER_RESULT_LINE
    ? SUPERSEDES_LINE.exec(second ?? '')?.[1]
    : undefined;
}

/**
 * Whether an AskUser result is a queued call's: the session queued the set,
 * or named the pending set the call repeats. This first line is the one
 * record of which calls were queued: the session decides, and the call's
 * input says nothing about it. A call that waited starts with its first
 * question, `1. [question] …`. The line is read as written because nothing
 * rewrites a result on its way to the transcript: hooks add feedback as
 * messages of their own.
 */
export function isQueuedAskUserResult(result: string): boolean {
  const line = result.split('\n', 1)[0] ?? '';
  return (
    line === QUEUED_ASK_USER_RESULT_LINE || ALREADY_PENDING_LINE.test(line)
  );
}

/**
 * A header naming the AskUser call, then a `Q: ` line per question, each
 * followed by an `A: ` line when answered. Questions and answers are JSON
 * strings, so multi-line text round-trips unchanged. A superseded set quotes
 * nothing: the call that replaced it asks its questions.
 */
export function formatQueuedAskUserRecord(record: QueuedAskUserRecord): string {
  const call = `(AskUser call ${record.toolCallId})`;
  switch (record.resolution) {
    case QueuedAskUserResolution.Answered:
      return [
        `Answered queued questions ${call}:`,
        ...record.answers.flatMap(({ question, answer }) => [
          `${QUESTION_PREFIX}${JSON.stringify(question)}`,
          `${ANSWER_PREFIX}${JSON.stringify(answer)}`,
        ]),
      ].join('\n');
    case QueuedAskUserResolution.Dismissed:
      return [
        `Dismissed queued questions ${call}: the user closed them without answering; their answers will not arrive.`,
        ...record.questions.map(
          (question) => `${QUESTION_PREFIX}${JSON.stringify(question)}`
        ),
      ].join('\n');
    case QueuedAskUserResolution.Superseded:
      return `Superseded queued questions ${call}: the agent asked them again.`;
    default:
      return record satisfies never;
  }
}

/** The record of each resolution that quotes nothing, naming `toolCallId`. */
export function emptyQueuedAskUserRecord(
  toolCallId: string,
  resolution: QueuedAskUserResolution
): QueuedAskUserRecord {
  switch (resolution) {
    case QueuedAskUserResolution.Answered:
      return { toolCallId, resolution, answers: [] };
    case QueuedAskUserResolution.Dismissed:
      return { toolCallId, resolution, questions: [] };
    case QueuedAskUserResolution.Superseded:
      return { toolCallId, resolution };
    default:
      return resolution satisfies never;
  }
}

/**
 * The text a `Q: ` or `A: ` line quotes, or `undefined` when the rest of the
 * line is not one JSON string. Record text is transcript content that other
 * writers can reach, so a malformed line is no question or answer rather than
 * an error that stops a load or a render.
 */
function parseQuotedRecordLine(
  line: string,
  prefix: string
): string | undefined {
  try {
    const value: unknown = JSON.parse(line.slice(prefix.length));
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The records in the text of one record message, or of adjacent ones joined
 * by line breaks. Lines that do not parse are skipped.
 */
export function parseQueuedAskUserRecords(text: string): QueuedAskUserRecord[] {
  const records: QueuedAskUserRecord[] = [];
  let question: string | undefined;
  for (const line of text.split('\n')) {
    const header = RECORD_HEADER.exec(line);
    const record = records.at(-1);
    if (header) {
      question = undefined;
      records.push(
        emptyQueuedAskUserRecord(
          header[2] ?? '',
          RECORD_RESOLUTIONS[header[1] as keyof typeof RECORD_RESOLUTIONS]
        )
      );
    } else if (record && line.startsWith(QUESTION_PREFIX)) {
      question = parseQuotedRecordLine(line, QUESTION_PREFIX);
      if (
        question !== undefined &&
        record.resolution === QueuedAskUserResolution.Dismissed
      ) {
        record.questions.push(question);
      }
    } else if (
      record?.resolution === QueuedAskUserResolution.Answered &&
      question !== undefined &&
      line.startsWith(ANSWER_PREFIX)
    ) {
      const answer = parseQuotedRecordLine(line, ANSWER_PREFIX);
      if (answer !== undefined) record.answers.push({ question, answer });
    }
  }
  return records;
}
