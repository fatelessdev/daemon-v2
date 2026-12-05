import { MessageContentBlockType } from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  isQueuedAskUserResult,
  parseAskUserAnswerMessageId,
  parseAskUserReceiptMessageId,
  parseQueuedAskUserAlreadyPending,
  parseQueuedAskUserRecords,
  QueuedAskUserResolution,
  TOOL_LLM_ID_ASK_USER,
  type QueuedAskUserRecord,
} from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';

import {
  isPendingToolResultMarker,
  toolResultText,
} from '../messages/contentBlocks';
import { parseAskUserToolInput } from './questions';

import type {
  QueuedAskUserCallInput,
  QueuedAskUserCallInputs,
  QueuedAskUserCalls,
  QueuedAskUserMessage,
  QueuedAskUserSet,
  QueuedAskUserTranscriptEntry,
} from './types';
import type { AskUserQuestion } from '@factory/droid-sdk-core/protocol/droid';

function parseQueuedQuestions(
  input: Record<string, unknown>
): AskUserQuestion[] | undefined {
  try {
    return parseAskUserToolInput(input).questions;
  } catch (error: unknown) {
    logWarn('Skipped an unparseable queued AskUser input', {
      cause: error,
    });
    return undefined;
  }
}

/**
 * Whether a record quotes anything: one only settling a call quotes nothing,
 * and a superseded set never does.
 */
function carriesAnswers(record: QueuedAskUserRecord): boolean {
  switch (record.resolution) {
    case QueuedAskUserResolution.Answered:
      return record.answers.length > 0;
    case QueuedAskUserResolution.Dismissed:
      return record.questions.length > 0;
    case QueuedAskUserResolution.Superseded:
      return false;
    default:
      return record satisfies never;
  }
}

/**
 * Queued AskUser state is two transcript facts: an AskUser call with
 * parseable questions whose result says the session queued it
 * (`isQueuedAskUserResult`) asks a set, and the answer record naming that
 * set resolves it. The record's receipt
 * resolves the set too; until the record follows, the record is undelivered.
 * Entries come named (`createToolCallIdNamer`), so a set's id, and the id
 * its records, receipts and verdicts name, is its call's one name.
 *
 * A call whose result carries the executor's not-queued-again verdict asks
 * nothing and resolves with the set the verdict names, shown or not (a
 * windowed history that starts after the set). The verdict is the one record
 * of a repeat: the executor judged it when the call ran, and the set's
 * receipt or record can land between then and the call's result. Every other
 * queued call asks a set of its own, even one with a pending set's questions:
 * older writers queued those.
 *
 * A newer call asking a pending set's questions with a new explanation
 * supersedes it: the set's superseded receipt lands while the newer call
 * runs, ahead of its result, so the newer call asks a set of its own.
 *
 * A record resolves the set it names and every call repeating it, or, naming
 * a repeat, that repeat's set. A record quoting nothing only settles its
 * call (`createToolCallIdNamer` adds one per set an older answer settles),
 * so its receipt leaves nothing to deliver. A record naming a call these entries do not
 * show yet (a record ahead of its call's result, or of a window) resolves
 * that id.
 */
export function deriveQueuedAskUserCalls(
  entries: Iterable<QueuedAskUserTranscriptEntry>
): QueuedAskUserCalls {
  const pending = new Map<string, QueuedAskUserSet>();
  const repeatsBySet = new Map<string, string[]>();
  const setByRepeat = new Map<string, string>();
  const resolutions = new Map<string, QueuedAskUserResolution>();
  const recorded = new Set<string>();
  const undelivered = new Map<string, QueuedAskUserRecord>();
  for (const entry of entries) {
    if (entry.kind === 'message') {
      const isRecord = parseAskUserAnswerMessageId(entry.id) !== undefined;
      if (!isRecord && parseAskUserReceiptMessageId(entry.id) === undefined) {
        continue;
      }
      for (const record of parseQueuedAskUserRecords(entry.text)) {
        const { toolCallId, resolution } = record;
        if (isRecord) {
          recorded.add(toolCallId);
          undelivered.delete(toolCallId);
        } else if (!recorded.has(toolCallId) && carriesAnswers(record)) {
          undelivered.set(toolCallId, record);
        }
        const setId = setByRepeat.get(toolCallId) ?? toolCallId;
        pending.delete(setId);
        for (const id of [setId, ...(repeatsBySet.get(setId) ?? [])]) {
          resolutions.set(id, resolution);
        }
      }
      continue;
    }
    if (entry.isError || !isQueuedAskUserResult(entry.result)) continue;
    const repeated = parseQueuedAskUserAlreadyPending(entry.result);
    if (repeated !== undefined) {
      // A call repeating a repeat repeats that repeat's set.
      const setId = setByRepeat.get(repeated) ?? repeated;
      repeatsBySet.set(setId, [
        ...(repeatsBySet.get(setId) ?? []),
        entry.toolCallId,
      ]);
      setByRepeat.set(entry.toolCallId, setId);
      const resolution = resolutions.get(setId);
      if (resolution) resolutions.set(entry.toolCallId, resolution);
      continue;
    }
    const questions = parseQueuedQuestions(entry.input);
    if (!questions) continue;
    const set: QueuedAskUserSet = {
      toolCallId: entry.toolCallId,
      questions,
      ...(entry.askedAt !== undefined ? { askedAt: entry.askedAt } : {}),
    };
    // A set answered while its batch still ran has its receipt ahead of its
    // result.
    if (!resolutions.has(entry.toolCallId)) {
      pending.set(entry.toolCallId, set);
    }
  }
  return {
    pending: [...pending.values()],
    resolutions,
    undelivered: [...undelivered.values()],
  };
}

/**
 * The queued AskUser entries one message adds, each call at its result, after
 * registering the message's AskUser calls in `callInputs`. A result still
 * pending is not one yet. {@link deriveQueuedAskUserCalls} owns eligibility.
 */
export function collectQueuedAskUserEntries(
  message: QueuedAskUserMessage,
  callInputs: QueuedAskUserCallInputs
): QueuedAskUserTranscriptEntry[] {
  const isRecordOrReceipt =
    parseAskUserAnswerMessageId(message.id) !== undefined ||
    parseAskUserReceiptMessageId(message.id) !== undefined;
  const entries: QueuedAskUserTranscriptEntry[] = [];
  let text = '';
  for (const block of message.content) {
    if (block.type === MessageContentBlockType.Text) {
      if (isRecordOrReceipt) text += block.text;
    } else if (
      block.type === MessageContentBlockType.ToolUse &&
      block.name === TOOL_LLM_ID_ASK_USER
    ) {
      callInputs.set(block.id, {
        input: block.input,
        askedAt: message.createdAt,
      });
    } else if (block.type === MessageContentBlockType.ToolResult) {
      const call = callInputs.get(block.toolUseId);
      if (call && !isPendingToolResultMarker(block)) {
        entries.push({
          kind: 'call',
          toolCallId: block.toolUseId,
          input: call.input,
          isError: block.isError === true,
          result: toolResultText(block.content),
          ...(call.askedAt !== undefined ? { askedAt: call.askedAt } : {}),
        });
      }
    }
  }
  if (isRecordOrReceipt)
    entries.push({ kind: 'message', id: message.id, text });
  return entries;
}

/** The queued AskUser entries of session messages; see {@link collectQueuedAskUserEntries}. */
export function* getQueuedAskUserTranscriptEntries(
  messages: Iterable<QueuedAskUserMessage>
): Generator<QueuedAskUserTranscriptEntry> {
  const callInputs = new Map<string, QueuedAskUserCallInput>();
  for (const message of messages) {
    yield* collectQueuedAskUserEntries(message, callInputs);
  }
}
