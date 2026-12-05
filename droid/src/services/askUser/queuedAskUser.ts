import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { convertMessageEventToFactoryDroidMessage } from '@factory/common/session';
import {
  MessageContentBlockType,
  type FactoryDroidMessage,
  type MessageAuthor,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  ASK_USER_ANSWER_MESSAGE_ID_PREFIX,
  ASK_USER_RECEIPT_MESSAGE_ID_PREFIX,
  formatQueuedAskUserAlreadyPending,
  formatQueuedAskUserRecord,
  formatQueuedAskUserSupersedes,
  getAskUserAnswerMessageId,
  getAskUserReceiptMessageId,
  isQueuedAskUserResult,
  parseAskUserAnswerMessageId,
  parseAskUserReceiptMessageId,
  parseQueuedAskUserRecords,
  QUEUED_ASK_USER_RESULT_LINE,
  QueuedAskUserResolution,
  TOOL_LLM_ID_ASK_USER,
} from '@factory/droid-sdk-core/protocol/tools';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  collectQueuedAskUserEntries,
  deriveQueuedAskUserCalls,
  getQueuedAskUserTranscriptEntries,
  PENDING_QUEUED_ASK_USER_HEADING,
  splitRecommendedLabel,
  type QueuedAskUserCallInputs,
  type QueuedAskUserCalls,
  type QueuedAskUserSet,
} from '@factory/utils/askUser';
import { hasMissionV2SessionTag } from '@factory/utils/session';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { QUEUED_ASK_USER_COMPACTION_REMINDER_MESSAGE_ID_PREFIX } from '@/services/askUser/constants';
import {
  emitQueuedAskUserRequest,
  getPendingQueuedAskUserSets,
  getQueuedAskUserSetsAwaitingUser,
} from '@/services/AskUserAnswerStore';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { getActiveMigrationRecord } from '@/services/migration/store';
import { readPickedMessages } from '@/services/sessionJsonl';
import { getSessionService } from '@/services/SessionService';
import {
  parsePersistedMessageRecord,
  someTranscriptToolResultId,
} from '@/services/sessionTranscriptEvents';
import { QueuedAskUserPendingPhase } from '@/telemetry/enums';
import { recordQueuedAskUserPending } from '@/telemetry/queuedAskUserMetrics';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';

import type {
  AskUserQuestion,
  ClientCapabilities,
} from '@factory/droid-sdk-core/protocol/droid';

/**
 * Per session, whether every client that created or loaded it through this
 * agent declared `clientCapabilities.nonBlockingAskUser`. A session with no
 * entry was never opened by a client here. Without the `false` entries a
 * declaring client's reload would offer non-blocking (async) AskUser again
 * while a client that cannot hold a set is still attached. Agents hosted in
 * one process keep their own, so a latch ends with the agent that recorded it.
 */
const nonBlockingAskUserDeclarationsDescriptor = createAgentServiceDescriptor({
  name: 'NonBlockingAskUserDeclarations',
  lifecycle: 'agent',
  create: () => new Map<string, boolean>(),
});

const processNonBlockingAskUserDeclarations = new Map<string, boolean>();

function getNonBlockingAskUserDeclarations(): Map<string, boolean> {
  return (
    getAgentScopedService(nonBlockingAskUserDeclarationsDescriptor) ??
    processNonBlockingAskUserDeclarations
  );
}

/**
 * Records what the client of one `initialize_session` or `load_session`
 * request declared for `sessionId`. Loads the worker makes for itself are no
 * client's and record nothing.
 */
export function recordNonBlockingAskUserDeclaration(
  sessionId: string,
  clientCapabilities: ClientCapabilities | undefined
): void {
  const declarations = getNonBlockingAskUserDeclarations();
  declarations.set(
    sessionId,
    (declarations.get(sessionId) ?? true) &&
      clientCapabilities?.nonBlockingAskUser === true
  );
}

export function resetNonBlockingAskUserDeclarationsForTests(): void {
  getNonBlockingAskUserDeclarations().clear();
  processNonBlockingAskUserDeclarations.clear();
}

/**
 * Whether every client that has created or loaded the session through this
 * agent holds a non-blocking (async) AskUser set. Independent of the flag and
 * the session kind.
 */
export function isQueuedAskUserClientEligible(
  sessionId: string | null | undefined
): boolean {
  if (!sessionId) return false;
  return getNonBlockingAskUserDeclarations().get(sessionId) === true;
}

/**
 * What an agent declares on a session it creates or loads for the clients of
 * `sessionId`, its own orchestrator's session: a question asked there reaches
 * them, so it is non-blocking (async) exactly when they hold such sets.
 * Always an object: an absent one would fall back to what this process's own
 * client declares.
 */
export function relayClientCapabilities(
  sessionId: string | null | undefined
): ClientCapabilities {
  return isQueuedAskUserClientEligible(sessionId)
    ? { nonBlockingAskUser: true }
    : {};
}

/**
 * Whether the session offers non-blocking (async) AskUser questions: the
 * `queued_ask_user` flag is on, it is the current session and runs in
 * JSON-RPC mode for clients that hold a set (see
 * `isQueuedAskUserClientEligible`), and it has /migrate active or is a
 * Missions 2.0 session.
 */
export function isQueuedAskUserOffered(
  sessionId: string | null | undefined
): boolean {
  const sessionService = getSessionService();
  if (
    !sessionId ||
    !getFlag(FactoryFeatureFlags.QueuedAskUser) ||
    !getDroidRuntimeService().isJsonRpcMode() ||
    sessionService.getCurrentSessionId() !== sessionId ||
    !isQueuedAskUserClientEligible(sessionId)
  ) {
    return false;
  }
  return (
    Boolean(getActiveMigrationRecord(sessionId)) ||
    hasMissionV2SessionTag(sessionService.getCurrentSessionTags())
  );
}

/**
 * Whether a queued user message is the record of the user's answers to (or
 * dismissal of) a queued AskUser set. A record is the reply to a tool call,
 * as a blocking AskUser answer is, so it passes no hook or command
 * processing meant for prompts the user types.
 */
export function isAskUserAnswerRecord({
  messageId,
}: {
  messageId?: string;
}): boolean {
  return (
    messageId !== undefined &&
    parseAskUserAnswerMessageId(messageId) !== undefined
  );
}

/**
 * Whether a message id is one the worker reserves for its queued AskUser
 * records and receipts. The JSON-RPC methods that write a client's messages
 * (`add_user_message`, `append_messages`) refuse these ids.
 */
export function isQueuedAskUserMessageId(messageId: string): boolean {
  return (
    parseAskUserAnswerMessageId(messageId) !== undefined ||
    parseAskUserReceiptMessageId(messageId) !== undefined
  );
}

/**
 * Whether a loaded history shows a queued AskUser set: a call whose result
 * says it was queued, a record or receipt of one, or the roster of
 * still-pending sets a compaction re-announced. A loaded history starts at
 * the previous LLM compaction's anchor (it is the whole transcript before a
 * second one), and every later compaction re-announces a set asked before
 * that point. The roster is written at the first request after its
 * compaction, so a set is missed only when two compactions in a row each
 * ended without a request before the session unloaded.
 */
export function historyShowsQueuedAskUserSets(
  messages: Iterable<FactoryDroidMessage>
): boolean {
  const callInputs: QueuedAskUserCallInputs = new Map();
  for (const message of messages) {
    if (
      message.id.startsWith(
        QUEUED_ASK_USER_COMPACTION_REMINDER_MESSAGE_ID_PREFIX
      )
    ) {
      return true;
    }
    for (const entry of collectQueuedAskUserEntries(message, callInputs)) {
      if (entry.kind === 'message' || isQueuedAskUserResult(entry.result)) {
        return true;
      }
    }
  }
  return false;
}

/** Takes the AskUser calls, their results, and queued records and receipts. */
function createAskUserRowPicker(): (
  row: Buffer
) => FactoryDroidMessage | undefined {
  // Byte markers skip records that cannot matter. A tool result names only
  // its tool call id, so a row without a marker is taken when a result in it
  // names an AskUser call seen so far. Ids are held as rows spell them: one
  // lookup per result keeps the scan linear in the transcript's size.
  const markers = [
    Buffer.from(`"${TOOL_LLM_ID_ASK_USER}"`),
    Buffer.from(ASK_USER_ANSWER_MESSAGE_ID_PREFIX),
    Buffer.from(ASK_USER_RECEIPT_MESSAGE_ID_PREFIX),
  ];
  const askUserCallIds = new Set<string>();
  return (row) => {
    if (
      !markers.some((marker) => row.includes(marker)) &&
      !someTranscriptToolResultId(row, (id) => askUserCallIds.has(id))
    ) {
      return undefined;
    }
    const event = parsePersistedMessageRecord(row);
    if (!event) return undefined;
    const message = convertMessageEventToFactoryDroidMessage(event);
    for (const block of message.content) {
      if (
        block.type === MessageContentBlockType.ToolUse &&
        block.name === TOOL_LLM_ID_ASK_USER
      ) {
        askUserCallIds.add(JSON.stringify(block.id).slice(1, -1));
      }
    }
    return message;
  };
}

/**
 * Whether the session's transcript resolves the set this call asked: its
 * receipt or its record is written. Nothing asks a resolved set again.
 */
export function isQueuedAskUserSetResolved(
  toolCallId: string,
  sessionId?: string
): boolean {
  const sessionService = getSessionService();
  return (
    sessionService.hasPersistedMessage(
      getAskUserReceiptMessageId(toolCallId),
      sessionId
    ) ||
    sessionService.hasPersistedMessage(
      getAskUserAnswerMessageId(toolCallId),
      sessionId
    )
  );
}

/**
 * The queued sets a transcript leaves pending, the records its receipts
 * save that never followed, and who answered each receipt that names
 * someone, by tool call id. Reads the whole transcript, not only the suffix
 * after the latest compaction: a set asked before a compaction is still
 * pending after it. Calls and records are named as every other reader names
 * them, so a set's id is the one its call is loaded with.
 */
export async function readQueuedAskUserCalls(
  transcriptPath: string
): Promise<
  QueuedAskUserCalls & { receiptAuthors: ReadonlyMap<string, MessageAuthor> }
> {
  const messages = await readPickedMessages(
    transcriptPath,
    createAskUserRowPicker
  );
  const receiptAuthors = new Map<string, MessageAuthor>();
  for (const message of messages) {
    if (
      !message.author ||
      parseAskUserReceiptMessageId(message.id) === undefined
    ) {
      continue;
    }
    // A receipt keeps its message id as written; its text names the call as
    // the undelivered records it saved do.
    const text = message.content
      .flatMap((block) =>
        block.type === MessageContentBlockType.Text ? [block.text] : []
      )
      .join('');
    for (const { toolCallId } of parseQueuedAskUserRecords(text)) {
      receiptAuthors.set(toolCallId, message.author);
    }
  }
  return {
    ...deriveQueuedAskUserCalls(getQueuedAskUserTranscriptEntries(messages)),
    receiptAuthors,
  };
}

function getQuestionsKey(questions: readonly AskUserQuestion[]): string {
  return JSON.stringify(
    questions.map(({ question, options }) => ({
      question,
      names: options
        .map((option) => splitRecommendedLabel(option).label)
        .sort(),
    }))
  );
}

/**
 * The pending set a call asks again: the one with the call's question texts,
 * in order, and for each the same option names in any order, an option's
 * name being its label without the recommended marker. These are what the
 * user chooses among. Everything else a question carries explains it: its
 * context, option descriptions, topic, multiSelect, and which option it
 * recommends and lists first.
 */
export function findQueuedAskUserSetWithQuestions<
  T extends Pick<QueuedAskUserSet, 'questions'>,
>(sets: Iterable<T>, questions: readonly AskUserQuestion[]): T | undefined {
  const key = getQuestionsKey(questions);
  for (const set of sets) {
    if (getQuestionsKey(set.questions) === key) return set;
  }
  return undefined;
}

function describeSet(set: QueuedAskUserSet): string {
  return `AskUser call ${set.toolCallId}: ${set.questions
    .map(({ question }) => question)
    .join(' / ')}`;
}

/** One line per pending set, or an empty string when none are pending. */
export function formatPendingQueuedAskUserSets(
  sets: readonly QueuedAskUserSet[],
  heading = PENDING_QUEUED_ASK_USER_HEADING
): string {
  if (sets.length === 0) return '';
  return [heading, ...sets.map((set) => `- ${describeSet(set)}`)].join('\n');
}

/**
 * The still-pending sets re-announced after a compaction summarized away the
 * calls that asked them, or `undefined` when none is pending.
 */
function formatPendingQueuedAskUserCompactionReminder(
  sets: readonly QueuedAskUserSet[]
): string | undefined {
  if (sets.length === 0) return undefined;
  return wrapInSystemReminder(
    [
      formatPendingQueuedAskUserSets(
        sets,
        'Queued questions still waiting for the user when this conversation was compacted:'
      ),
      '',
      'Their answers will arrive later as a user message; keep working and take them into account when they do.',
    ].join('\n')
  );
}

/**
 * Records how many of the session's queued sets still wait on the user.
 * Sessions that neither offer queued sets nor have one pending record
 * nothing.
 */
export function recordPendingQueuedAskUserSets(
  sessionId: string,
  phase: QueuedAskUserPendingPhase
): void {
  const count = getQueuedAskUserSetsAwaitingUser(sessionId).length;
  if (count === 0 && !isQueuedAskUserOffered(sessionId)) return;
  recordQueuedAskUserPending({ sessionId, phase, count });
}

/**
 * The reminder re-announcing the session's pending sets after a compaction,
 * recording how many still wait on the user.
 */
export function takeQueuedAskUserCompactionReminder(
  sessionId: string
): string | undefined {
  recordPendingQueuedAskUserSets(
    sessionId,
    QueuedAskUserPendingPhase.Compaction
  );
  return formatPendingQueuedAskUserCompactionReminder(
    getPendingQueuedAskUserSets(sessionId)
  );
}

/**
 * The line of an AskUser result that names the thread its questions wait
 * in, so the model can post what follows from the answer there, as a
 * MessageUser result's `threadId` lets it.
 */
export function formatAskUserThreadLine(threadId: string): string {
  return `Asked in thread ${threadId}.`;
}

/**
 * The result of a queued call: the line readers tell a queued call by, the
 * set it superseded if any, the thread it was asked in if any, then the
 * sets still waiting for the user. The superseded line stays second, where
 * its readers look for it.
 */
export function formatQueuedAskUserResult(
  pending: readonly QueuedAskUserSet[],
  superseded?: QueuedAskUserSet,
  threadId?: string
): string {
  return [
    QUEUED_ASK_USER_RESULT_LINE,
    ...(superseded
      ? [formatQueuedAskUserSupersedes(superseded.toolCallId)]
      : []),
    ...(threadId ? [formatAskUserThreadLine(threadId)] : []),
    formatPendingQueuedAskUserSets(pending),
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Retires a pending set that a newer call asks again with a new explanation,
 * and asks the newer set in its place. The older set's superseded receipt
 * closes it and withdraws its request from every client, as an answer's
 * receipt does, and the newer set is asked in the synchronous block that
 * publishes the receipt: no answer to the older set lands between the
 * decision and the close, and no other call finds neither set pending.
 * Returns whether the receipt was written; when it was not, the older set
 * stays pending and nothing is asked.
 */
export async function supersedeQueuedAskUserSet(
  sessionId: string,
  older: QueuedAskUserSet,
  newer: QueuedAskUserSet
): Promise<boolean> {
  const { appended } = await getSessionService().appendUserOnlySystemMessage(
    formatQueuedAskUserRecord({
      toolCallId: older.toolCallId,
      resolution: QueuedAskUserResolution.Superseded,
    }),
    {
      sessionId,
      id: getAskUserReceiptMessageId(older.toolCallId),
      onAppended: () => emitQueuedAskUserRequest(sessionId, newer),
    }
  );
  return appended;
}
export function formatQueuedAskUserAlreadyPendingResult(
  set: QueuedAskUserSet,
  pending: readonly QueuedAskUserSet[]
): string {
  return [
    formatQueuedAskUserAlreadyPending(set.toolCallId),
    formatPendingQueuedAskUserSets(pending),
  ].join('\n');
}
