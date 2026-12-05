import {
  LocallyPersistedContentBlockSchema,
  convertMessageEventToFactoryDroidMessage,
  type DroidMessageEvent,
} from '@factory/common/session';
import {
  getSessionTurnFinalOutput,
  isSessionTurnUserMessage,
} from '@factory/utils/session';

import { readTurnMessagesAndOutcomeFromTail } from '../transcript.ts';

import type {
  AgentTurnOutcomeRecord,
  TranscriptMessageRecord,
  TranscriptScanOptions,
} from '../types.ts';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * Whether a transcript message record carries a payload the message model can
 * read.
 *
 * The transcript reader validates the record envelope and deliberately leaves
 * the nested payload alone, because its shape belongs to the message model.
 * Content blocks are therefore checked here, so a record carrying a block type
 * this version does not know, or a damaged block, is skipped instead of being
 * read as a message whose content cannot be interpreted. Unknown fields on a
 * known block type do not skip the record.
 */
function isPersistedMessageRecord(
  record: TranscriptMessageRecord
): record is TranscriptMessageRecord & DroidMessageEvent {
  const { content } = record.message;
  return (
    typeof content === 'string' ||
    content.every(
      (block) => LocallyPersistedContentBlockSchema.safeParse(block).success
    )
  );
}

/**
 * Project a transcript message record into the message model, or null when
 * its payload cannot be read.
 */
export function projectTranscriptMessageRecord(
  record: TranscriptMessageRecord
): FactoryDroidMessage | null {
  return isPersistedMessageRecord(record)
    ? convertMessageEventToFactoryDroidMessage(record)
    : null;
}

/**
 * Whether a persisted message opens a turn. A mid-turn harness reminder does
 * not, and neither does a message whose payload cannot be read, since it
 * cannot be classified.
 */
export function isTranscriptTurnAnchor(
  record: TranscriptMessageRecord
): boolean {
  const message = projectTranscriptMessageRecord(record);
  return message !== null && isSessionTurnUserMessage(message);
}

/**
 * Whether every message between the turn's prompt and the next real prompt
 * was projected. An unprojectable user message cannot be classified as a
 * mid-turn reminder or the next prompt, and an unprojectable assistant
 * message may be the turn's final text, so dropping either could attribute
 * another turn's answer, or an earlier interim message, to this turn.
 */
function isTurnSpanFullyProjected(
  projected: (FactoryDroidMessage | null)[],
  turnMessageId: string,
  coalescedTurnIds: ReadonlySet<string>
): boolean {
  const anchorIndex = projected.findIndex(
    (message) => message?.id === turnMessageId
  );
  if (anchorIndex === -1) return true;
  for (const message of projected.slice(anchorIndex + 1)) {
    if (message === null) return false;
    if (
      isSessionTurnUserMessage(message) &&
      !coalescedTurnIds.has(message.id)
    ) {
      return true;
    }
  }
  return true;
}

/**
 * One exact turn's durable receipt and final assistant text, read in a single
 * reverse pass over the transcript tail.
 *
 * `finalOutput` is null when the transcript cannot attribute an answer to the
 * turn: its prompt is not in the transcript, or a message inside the turn
 * could not be read, so its boundary or final text is unknown. An empty
 * string is a turn that genuinely answered with nothing. The turn ends at the
 * next real prompt, other than a message folded into the turn while it ran,
 * whose receipt was written alongside the turn's own, so a later resume of the same session cannot supply this
 * turn's report.
 *
 * Throws {@link SessionPathReadError} for malformed or conflicting receipts,
 * and the scan-bound errors when `signal` or `deadlineAtMs` stop the scan.
 */
export async function readSessionTurnFromTail(
  params: {
    sessionPath: string;
    turnMessageId: string;
  } & TranscriptScanOptions
): Promise<{
  outcome: AgentTurnOutcomeRecord | null;
  finalOutput: string | null;
}> {
  const { messages, outcome, coalescedTurnIds } =
    await readTurnMessagesAndOutcomeFromTail({
      ...params,
      isTurnAnchor: isTranscriptTurnAnchor,
    });
  // An unreadable line projects like an unprojectable message: it must not be
  // dropped from the span, or the next answer could be read as this one.
  const projected = messages.map((record) =>
    record === null ? null : projectTranscriptMessageRecord(record)
  );
  const { anchored, text } = getSessionTurnFinalOutput(
    projected.filter(
      (message): message is FactoryDroidMessage => message !== null
    ),
    params.turnMessageId,
    { coalescedTurnIds }
  );
  const verified =
    anchored &&
    isTurnSpanFullyProjected(projected, params.turnMessageId, coalescedTurnIds);
  return { outcome, finalOutput: verified ? text : null };
}
