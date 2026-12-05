import { blake2b } from '@noble/hashes/blake2b';
import { bytesToHex } from '@noble/hashes/utils';

import { TOOL_LLM_ID_ASK_USER } from '../../tools/constants';
import {
  emptyQueuedAskUserRecord,
  formatQueuedAskUserAlreadyPending,
  formatQueuedAskUserRecord,
  parseAskUserAnswerMessageId,
  parseAskUserReceiptMessageId,
  parseQueuedAskUserAlreadyPending,
  parseQueuedAskUserRecords,
} from '../../tools/queuedAskUser';
import { isSharedCopyMarkerMessageId } from '../../tools/utils';
import { TOOL_RESULT_PENDING_MARKER } from '../constants';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from './enums';

import type {
  ContentBlock,
  FactoryDroidMessage,
  TextBlock,
  ToolAnswer,
  ToolResultBlock,
  ToolUseBlock,
} from './types';

/** The part of a message this reads; display rows carry other blocks too. */
interface ToolCallCarrier {
  id: string;
  role: MessageRole;
  visibility?: MessageVisibility;
  content: readonly { type: string }[];
}

const isToolUse = (block: { type: string }): block is ToolUseBlock =>
  block.type === MessageContentBlockType.ToolUse;

const isToolResult = (block: { type: string }): block is ToolResultBlock =>
  block.type === MessageContentBlockType.ToolResult;

const isText = (block: { type: string }): block is TextBlock =>
  block.type === MessageContentBlockType.Text;

// Older transcripts name the call in snake case.
const answeredId = (block: ToolResultBlock): string | undefined =>
  block.toolUseId ??
  ('tool_use_id' in block && typeof block.tool_use_id === 'string'
    ? block.tool_use_id
    : undefined);

/** Whether `block` answers its call: a pending marker only reserves it. */
export function answersToolCall(block: ToolResultBlock): boolean {
  return (
    block.content !== undefined &&
    block.content !== null &&
    block.content !== TOOL_RESULT_PENDING_MARKER
  );
}

const TOOL_CALL_ID_PATTERN = /^call_[0-9a-f]{16}_\d+$/;

/**
 * The id of the tool call at `slot` of assistant message `messageId`: the
 * only id a call gets, whatever id its provider sent, so it names one call in
 * every session and depends on no history a process holds. The `call_` shape
 * keeps OpenAI models on structured tool calls, and the length fits every
 * provider's limit.
 */
export function toolCallId(messageId: string, slot: number): string {
  // Not Node crypto: the desktop renderer derives the same ids as the CLI.
  return `call_${bytesToHex(blake2b(messageId, { dkLen: 8 }))}_${slot}`;
}

/** Whether `id` has the shape of a {@link toolCallId}. */
function isToolCallId(id: string): boolean {
  return TOOL_CALL_ID_PATTERN.test(id);
}

/** A call {@link createToolCallIdNamer} has named. */
interface NamedCall {
  id: string;
  queued: boolean;
  /** The provider id its block carried. */
  provider: string;
  /**
   * Where its message sits among the messages that named a call of its
   * provider id; later is higher. A revision naming an id its message had
   * not named sits where the revision came.
   */
  row: number;
}

/** A result {@link createToolCallIdNamer} has named. */
interface NamedResult {
  id: string;
  /** The provider id its block carried. */
  provider: string;
  /** The call it answers or reserves. */
  call: NamedCall | undefined;
}

const isNamedCall = (named: NamedCall | NamedResult): named is NamedCall =>
  'queued' in named;

/**
 * What one message's rows named, in block order, for the revision rows of
 * the message to read back.
 */
type MessageNames = Array<NamedCall | NamedResult>;

/** The n-th named call (or result) of provider id `provider` in `names`. */
function namedOccurrence<T extends NamedCall | NamedResult>(
  names: MessageNames,
  isKind: (named: NamedCall | NamedResult) => named is T,
  provider: string,
  occurrence: number
): T | undefined {
  let seen = 0;
  for (const named of names) {
    if (isKind(named) && named.provider === provider && seen++ === occurrence) {
      return named;
    }
  }
  return undefined;
}

const isNamedResult = (named: NamedCall | NamedResult): named is NamedResult =>
  !isNamedCall(named);

// Only a call that kept its provider id is named here, and the worker named
// every call with a {@link toolCallId} well before the session took over
// deciding which calls queue. Such a call is named before its result exists,
// so it is read by the `blocking: false` the model set on each queued call
// back then.
const isQueuedAskUserCall = (block: ToolUseBlock): boolean =>
  block.name === TOOL_LLM_ID_ASK_USER && block.input.blocking === false;

/** A result's text, whose first line a not-queued-again verdict would be. */
const resultText = ({ content }: ToolResultBlock): string | undefined =>
  typeof content === 'string' ? content : content?.find(isText)?.text;

/** `block`, whose `text` opens with a verdict, with the verdict naming `setId`. */
function withQueuedAskUserVerdictNaming(
  block: ToolResultBlock,
  text: string,
  setId: string
): ToolResultBlock {
  const named = [
    formatQueuedAskUserAlreadyPending(setId),
    ...text.split('\n').slice(1),
  ].join('\n');
  return {
    ...block,
    content:
      typeof block.content === 'string'
        ? named
        : block.content?.map((part) =>
            isText(part) && part.text === text ? { ...part, text: named } : part
          ),
  };
}

/** The call a queued AskUser record or receipt names by its message id. */
const queuedAskUserRecordCallId = (messageId: string): string | undefined =>
  parseAskUserAnswerMessageId(messageId) ??
  parseAskUserReceiptMessageId(messageId);

/**
 * The run of rows an assistant's tool calls and their results share, up to
 * the next row outside it.
 */
interface ToolExchange {
  /** Per provider id, the latest call named in it. */
  calls: Map<string, NamedCall>;
  /**
   * Per provider id, the names of its results that came before any call of
   * the id, oldest first, for its next calls to take.
   */
  waiting: Map<string, string[]>;
}

const newToolExchange = (): ToolExchange => ({
  calls: new Map(),
  waiting: new Map(),
});

/**
 * Whether `message` is a row of a tool exchange: an assistant row, a row only
 * the user sees (a notice, a hook record, an AskUser receipt), a row holding
 * results, or a queued AskUser record, which display renders as assistant
 * content. A shared copy's marker is none: it ends the history before it.
 */
const isToolExchangeRow = (message: ToolCallCarrier): boolean =>
  !isSharedCopyMarkerMessageId(message.id) &&
  (message.role === MessageRole.Assistant ||
    message.visibility === MessageVisibility.UserOnly ||
    message.content.some(isToolResult) ||
    queuedAskUserRecordCallId(message.id) !== undefined);

/**
 * A queued AskUser record or receipt that also settles each of `callIds`:
 * an empty record per call, after its own, resolved as its own, so readers
 * resolve every call and render and deliver its answers once.
 */
function withQueuedAskUserCallsSettled<T extends ToolCallCarrier>(
  message: T,
  callIds: readonly string[]
): T {
  const texts = message.content.filter(isText);
  const last = texts.at(-1);
  if (!last) return message;
  const settled = parseQueuedAskUserRecords(
    texts.map(({ text }) => text).join('')
  ).flatMap(({ resolution }) =>
    callIds.map((callId) =>
      formatQueuedAskUserRecord(emptyQueuedAskUserRecord(callId, resolution))
    )
  );
  if (settled.length === 0) return message;
  return {
    ...message,
    content: message.content.map((block) =>
      block === last
        ? { ...last, text: [last.text, ...settled].join('\n') }
        : block
    ),
  };
}

/**
 * Where {@link createToolCallIdNamer} makes every change to what it has
 * read. A reader that rolls its fold back passes its undo journal, and
 * rolling that back leaves the namer as it was before the messages undone.
 */
interface ToolCallNamerJournal {
  assign<T extends object, K extends keyof T>(
    target: T,
    key: K,
    value: T[K]
  ): void;
  mapSet<K, V>(map: Map<K, V>, key: K, value: V): void;
  mapDelete<K, V>(map: Map<K, V>, key: K): void;
  setAdd<T>(set: Set<T>, value: T): void;
  push<T>(array: T[], value: T): void;
  shift<T>(array: T[]): T | undefined;
  removeAt<T>(array: T[], index: number): T | undefined;
}

/** Makes each change and keeps no way back. */
const UNJOURNALED: ToolCallNamerJournal = {
  assign: (target, key, value) => {
    target[key] = value;
  },
  mapSet: (map, key, value) => map.set(key, value),
  mapDelete: (map, key) => map.delete(key),
  setAdd: (set, value) => set.add(value),
  push: (array, value) => array.push(value),
  shift: (array) => array.shift(),
  removeAt: (array, index) => array.splice(index, 1)[0],
};

/**
 * Names each tool call of a persisted history once, for every reader, over
 * the whole transcript in order and before any window, page or projection.
 * Pass every message, oldest first; each call returns the message with its
 * ids named. A reader that rolls its fold back passes `journal`.
 *
 * A {@link toolCallId} is kept as it is. Transcripts written before calls got
 * one can repeat a provider id, so each id is named by where it sits:
 * - A call takes the name of the oldest result still waiting for its id.
 *   With none, it keeps its id unless an earlier call or result holds it;
 *   then it takes the `toolCallId` of its own block.
 * - A queued AskUser call always takes the `toolCallId` of its own block. That
 *   name is its set's one identity: the records, receipts and verdicts written
 *   for the set name it, and a provider id cannot tell the set from a later
 *   call of the id. It takes no waiting result's name.
 * - A result answers the nearest earlier message with an unanswered call of
 *   its id, and the first such call there that no other result of its own
 *   message reserves (parallel calls are answered in order). A pending
 *   marker reserves that call without answering it.
 * - A result with no such call names the latest call of its id in its tool
 *   exchange, and reads as that call's answer: a late duplicate.
 * - A result with no call of its id in its tool exchange waits for the next
 *   one, which takes its name, as `findToolAnswers` pairs it wherever it
 *   sits (a window or racing hydration can deliver an answer before its
 *   call). It keeps its id when no call or earlier result holds it, and
 *   otherwise takes the `toolCallId` of its own block.
 * - A tool exchange ends at the first row outside it (a prompt, a reminder
 *   only the model reads, a system row, a shared copy's marker), and with it
 *   every wait:
 *   a result left over from an earlier exchange answers no call of a later
 *   one, as display pairs results only within one.
 * - A queued AskUser call's not-queued-again verdict naming a provider id
 *   names the latest earlier queued call of that id, which the older reader
 *   held as the set, so an answer written under the set's name now resolves
 *   the repeat too.
 * - A queued AskUser record or receipt naming a provider id was written
 *   before sets were named so, by a writer that kept one set per provider
 *   id. It settles every queued AskUser call of that id before it, as the
 *   older reader read it: its text keeps the id, which the older writer's
 *   not-queued-again verdicts name too, and adds an empty record naming
 *   each such call.
 * - A Script's inner call names its Script by the latest call of that id.
 * - A later row of a message id is a revision of that message, as the
 *   readers that collapse revisions treat it: it sits where the message
 *   first sat, so it ends no tool exchange, and each block keeps the name
 *   the same block of the earlier row got, so a revision adds no call and
 *   answers no other one.
 *
 * A call's answer is the first result of its name that answers it, as
 * `findToolAnswers` takes it, whatever the shape of the id and whichever
 * message holds it. Every later result of that name, in any message or
 * revision, reads as that answer (the same block object), so collapsing
 * revisions or windowing the history cannot surface another one.
 *
 * Unique ids stay as written, so links stored outside the transcript (a
 * subagent session's `callingToolUseId`) still find their call.
 */
export function createToolCallIdNamer(
  journal: ToolCallNamerJournal = UNJOURNALED
): <T extends ToolCallCarrier>(message: T) => T {
  // Per provider id, the call of its latest message (the last one there), or
  // null while only results have carried it: a later call or result of the
  // id takes a name of its own, and a Script's inner call names its Script
  // by this.
  const latestById = new Map<string, NamedCall | null>();

  // Per provider id, its calls that no result has answered, oldest first,
  // and every open call by its name (two revisions of a message can name a
  // call each at one block): a result answers every open call of its name,
  // and an answered call leaves both.
  const openById = new Map<string, NamedCall[]>();
  const openByName = new Map<string, NamedCall[]>();

  // Per provider id, every queued AskUser call named with it, oldest first,
  // kept for the session: a not-queued-again verdict names its set among
  // them, and a record or receipt written under the provider id settles them
  // all, answered or not.
  const queuedById = new Map<string, NamedCall[]>();

  // The first call of the latest message that passes `open`, among `calls`
  // in the order named: a revision's calls come after later messages'.
  const callAmong = (
    calls: readonly NamedCall[] | undefined,
    open: (call: NamedCall) => boolean
  ) => {
    let found: NamedCall | undefined;
    for (const call of calls ?? []) {
      if (open(call) && (!found || call.row > found.row)) found = call;
    }
    return found;
  };

  // The tool exchange the latest row sits in, and the id of every message so
  // far: a revision sits where its message first sat, so it ends none.
  const latest = { exchange: newToolExchange() };
  const messageIds = new Set<string>();
  // Rows given so far; only their order matters, so a rollback keeps it.
  let rows = 0;

  // Per message id, what its rows named so far: a later row of an id is a
  // revision of that message, so each of its blocks keeps the name the same
  // block of an earlier row got (the n-th call or result of a provider id).
  // Once a call is answered and a later call of its provider id has come,
  // only this and, for a queued AskUser call, `queuedById` still hold it.
  const namesByMessage = new Map<string, MessageNames>();

  // Each call's answer, by its name.
  const answers = new Map<string, { type: string }>();

  const answer = (name: string, block: { type: string }) => {
    journal.mapSet(answers, name, block);
    const calls = openByName.get(name);
    if (!calls) return;
    journal.mapDelete(openByName, name);
    for (const call of calls) {
      const open = openById.get(call.provider);
      if (!open) continue;
      const index = open.indexOf(call);
      if (index >= 0) journal.removeAt(open, index);
      if (open.length === 0) journal.mapDelete(openById, call.provider);
    }
  };

  return (message) => {
    if (!Array.isArray(message.content)) return message;
    const revision = messageIds.has(message.id);
    if (!revision) {
      journal.setAdd(messageIds, message.id);
      if (!isToolExchangeRow(message)) {
        journal.assign(latest, 'exchange', newToolExchange());
      }
    }
    const { exchange } = latest;
    let named = namesByMessage.get(message.id);
    const nameHere = (entry: NamedCall | NamedResult) => {
      if (!named) {
        named = [];
        journal.mapSet(namesByMessage, message.id, named);
      }
      journal.push(named, entry);
    };
    const callsSeen = new Map<string, number>();
    const resultsSeen = new Map<string, number>();
    const nextOccurrence = (seen: Map<string, number>, id: string) => {
      const occurrence = seen.get(id) ?? 0;
      seen.set(id, occurrence + 1);
      return occurrence;
    };
    let content: { type: string }[] | undefined;
    message.content.forEach((block, blockIndex) => {
      let next = block;
      if (isToolUse(block)) {
        const script = block.scriptExecution;
        const outerCallId = script && latestById.get(script.outerToolUseId)?.id;
        if (outerCallId && outerCallId !== script.outerToolUseId) {
          next = {
            ...block,
            scriptExecution: { ...script, outerToolUseId: outerCallId },
          };
        }
        if (!isToolCallId(block.id)) {
          const occurrence = nextOccurrence(callsSeen, block.id);
          let call =
            revision && named
              ? namedOccurrence(named, isNamedCall, block.id, occurrence)
              : undefined;
          if (!call) {
            const queued = isQueuedAskUserCall(block);
            const waiting = exchange.waiting.get(block.id);
            const id = queued
              ? toolCallId(message.id, blockIndex)
              : ((waiting && journal.shift(waiting)) ??
                (latestById.has(block.id)
                  ? toolCallId(message.id, blockIndex)
                  : block.id));
            const row =
              named?.find(
                (entry): entry is NamedCall =>
                  isNamedCall(entry) && entry.provider === block.id
              )?.row ?? rows++;
            call = { id, queued, provider: block.id, row };
            journal.mapSet(exchange.calls, block.id, call);
            const latestCall = latestById.get(block.id);
            if (!latestCall || latestCall.row <= row) {
              journal.mapSet(latestById, block.id, call);
            }
            if (!answers.has(id)) {
              const open = openById.get(block.id);
              if (open) journal.push(open, call);
              else journal.mapSet(openById, block.id, [call]);
              const sameName = openByName.get(id);
              if (sameName) journal.push(sameName, call);
              else journal.mapSet(openByName, id, [call]);
            }
            if (queued) {
              const group = queuedById.get(block.id);
              if (group) journal.push(group, call);
              else journal.mapSet(queuedById, block.id, [call]);
            }
            nameHere(call);
          }
          if (call.id !== block.id) next = { ...next, id: call.id };
        }
      } else if (isToolResult(block)) {
        const id = answeredId(block);
        let name = id;
        if (id !== undefined && !isToolCallId(id)) {
          const occurrence = nextOccurrence(resultsSeen, id);
          let result =
            revision && named
              ? namedOccurrence(named, isNamedResult, id, occurrence)
              : undefined;
          if (!result) {
            const reserved = new Set(
              named?.flatMap((entry) =>
                isNamedResult(entry) && entry.provider === id && entry.call
                  ? [entry.call]
                  : []
              )
            );
            const call = callAmong(
              openById.get(id),
              (candidate) => !reserved.has(candidate)
            );
            let resultId = call?.id ?? exchange.calls.get(id)?.id;
            if (resultId === undefined) {
              resultId = latestById.has(id)
                ? toolCallId(message.id, blockIndex)
                : id;
              const queue = exchange.waiting.get(id);
              if (queue) journal.push(queue, resultId);
              else journal.mapSet(exchange.waiting, id, [resultId]);
            }
            if (!latestById.has(id)) journal.mapSet(latestById, id, null);
            result = { id: resultId, provider: id, call };
            nameHere(result);
          }
          name = result.id;
          if (name !== id) next = { ...block, toolUseId: name };
          const { call } = result;
          const text = call?.queued ? resultText(block) : undefined;
          const verdictId =
            text === undefined
              ? undefined
              : parseQueuedAskUserAlreadyPending(text);
          const set =
            verdictId !== undefined && !isToolCallId(verdictId)
              ? callAmong(
                  queuedById.get(verdictId),
                  (candidate) => candidate !== call
                )
              : undefined;
          if (set && text !== undefined) {
            next = {
              ...withQueuedAskUserVerdictNaming(block, text, set.id),
              toolUseId: name,
            };
          }
        }
        if (name !== undefined) {
          const first = answers.get(name);
          if (first) next = first;
          else if (answersToolCall(block)) answer(name, next);
        }
      }
      if (next === block) return;
      content ??= [...message.content];
      content[blockIndex] = next;
    });
    const result = content ? { ...message, content } : message;
    const recordCallId = queuedAskUserRecordCallId(message.id);
    if (recordCallId === undefined || isToolCallId(recordCallId)) return result;
    // In message order, as the older reader listed them: a queued call a
    // revision added sits with its message's, not where the revision came.
    return withQueuedAskUserCallsSettled(
      result,
      [...(queuedById.get(recordCallId) ?? [])]
        .sort((a, b) => a.row - b.row)
        .map(({ id }) => id)
    );
  };
}
/**
 * {@link createToolCallIdNamer} over a whole history. Returns `messages`
 * itself when no block changes.
 */
export function canonicalizeToolCallIds<M extends ToolCallCarrier>(
  messages: M[]
): M[] {
  const name = createToolCallIdNamer();
  let named: M[] | undefined;
  messages.forEach((message, index) => {
    const next = name(message);
    if (next === message) return;
    named ??= [...messages];
    named[index] = next;
  });
  return named ?? messages;
}

/**
 * Whether {@link createToolCallIdNamer} reads the messages before `message`
 * to name it. It does for any result, since an earlier answer of its call is
 * the call's answer, and for any id that is not a {@link toolCallId} (a call,
 * a Script's outer call, and the call a queued AskUser record or receipt
 * names), since naming it reads every earlier occurrence. A reader may name
 * a message alone, without the rows ahead of it, only when this is false.
 */
export function readsToolCallHistory(message: ToolCallCarrier): boolean {
  const named = (id: string | undefined) =>
    id !== undefined && !isToolCallId(id);
  if (named(queuedAskUserRecordCallId(message.id))) return true;
  return (
    Array.isArray(message.content) &&
    message.content.some((block) =>
      isToolUse(block)
        ? named(block.id) || named(block.scriptExecution?.outerToolUseId)
        : isToolResult(block) && answeredId(block) !== undefined
    )
  );
}

// Stands in for every block a naming stub drops.
const DROPPED_BLOCK: TextBlock = {
  type: MessageContentBlockType.Text,
  text: '',
};

/**
 * `message` holding only what {@link createToolCallIdNamer} reads, for a
 * reader that names a transcript without holding its tool output: its role
 * and visibility, which say whether it ends a tool exchange, each call's
 * id, name, Script and whether it is queued, and each result's call and
 * whether it answers it. An answering result's content becomes
 * `answer(blockIndex)`, which the reader maps back to the row holding the
 * result, except for a not-queued-again verdict, which keeps the text naming
 * rewrites to name its set. A queued AskUser record or receipt keeps its
 * text, which names the calls it settles.
 */
export function toolCallNamingStub(
  message: FactoryDroidMessage,
  answer: (blockIndex: number) => ToolResultBlock['content']
): FactoryDroidMessage {
  if (queuedAskUserRecordCallId(message.id) !== undefined) return message;
  return {
    ...message,
    content: message.content.map((block, blockIndex): ContentBlock => {
      if (isToolUse(block)) {
        const { type, id, name, input, scriptExecution } = block;
        return {
          type,
          id,
          name,
          input: { blocking: input.blocking },
          ...(scriptExecution && { scriptExecution }),
        };
      }
      if (!isToolResult(block)) return DROPPED_BLOCK;
      const { type, toolUseId, content } = block;
      const text = resultText(block);
      const isVerdict =
        text !== undefined &&
        parseQueuedAskUserAlreadyPending(text) !== undefined;
      return {
        type,
        toolUseId,
        content:
          answersToolCall(block) && !isVerdict ? answer(blockIndex) : content,
      };
    }),
  };
}

/**
 * The answer to each tool call, by its id, for every reader: request repair,
 * the reload rebuild and both transcripts. Each call has an id of its own
 * ({@link toolCallId}, or {@link createToolCallIdNamer} for older
 * transcripts), so the id names the call. The answer is the first tool_result
 * of the id that carries a result, wherever it sits (request repair moves it
 * behind its call): a pending marker reserves the answer without being one,
 * and settlement never overwrites a terminal result, so a later result never
 * replaces it.
 */
export function findToolAnswers(
  messages: readonly Pick<ToolCallCarrier, 'content'>[]
): Map<string, ToolAnswer> {
  const answers = new Map<string, ToolAnswer>();
  messages.forEach((message, messageIndex) => {
    if (!Array.isArray(message.content)) return;
    message.content.forEach((block, blockIndex) => {
      if (!isToolResult(block)) return;
      const toolUseId = answeredId(block);
      if (!toolUseId || answers.has(toolUseId) || !answersToolCall(block))
        return;
      answers.set(toolUseId, { messageIndex, blockIndex, block });
    });
  });
  return answers;
}

/** The part of a message {@link findUnrunToolCalls} reads. */
interface UnrunCallCarrier extends Pick<ToolCallCarrier, 'role' | 'content'> {
  endedEarly?: true;
}

/**
 * The model-owned calls (a Script-owned call stays with its run) of assistant
 * messages marked `endedEarly` that have no answer in `answers`. A reader
 * never runs or resumes such a call. Left out are a call a pending marker
 * reserves, since a snapshot of a live process whose reply's calls are still
 * reserved keeps them pending and fillable, and a call that a message without
 * the mark also makes, which two rows of one message id can hold.
 */
export function findUnrunToolCalls(
  messages: readonly UnrunCallCarrier[],
  answers: ReadonlyMap<string, ToolAnswer> = findToolAnswers(messages)
): Set<string> {
  const marked = new Set<string>();
  const kept = new Set<string>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    const endedEarly =
      message.role === MessageRole.Assistant && message.endedEarly === true;
    for (const block of message.content) {
      if (isToolUse(block)) {
        if (block.scriptExecution !== undefined || answers.has(block.id)) {
          continue;
        }
        (endedEarly ? marked : kept).add(block.id);
      } else if (
        isToolResult(block) &&
        block.content === TOOL_RESULT_PENDING_MARKER
      ) {
        const id = answeredId(block);
        if (id !== undefined) kept.add(id);
      }
    }
  }
  return new Set([...marked].filter((id) => !kept.has(id)));
}
