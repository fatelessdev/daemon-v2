import {
  MessageRole,
  MessageVisibility,
  isSystemNotice,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import {
  isImportedMessageId,
  isSessionTurnUserMessage,
} from '@factory/utils/session';

import { ForkMessageEventSchema } from './schemas';

import type {
  ForkCopiedMessage,
  ForkCopiedTurnCompletion,
  ForkCopyBoundary,
  ForkMessage,
  ForkTranscript,
} from './types';

/**
 * An assistant message whose persisted content still contains a tool_use block
 * is awaiting a tool result, so it is mid-turn rather than the end of a
 * completed turn. String content (plain text) never awaits a tool result.
 */
function assistantMessageAwaitsToolResult(message: ForkMessage): boolean {
  if (message.role !== MessageRole.Assistant) return false;
  const { content } = message;
  return (
    Array.isArray(content) && content.some((block) => block.type === 'tool_use')
  );
}

function getForkToolIds(message: ForkMessage): {
  toolUseIds: string[];
  toolResultIds: string[];
  scriptCallIds: string[];
} {
  const toolUseIds: string[] = [];
  const toolResultIds: string[] = [];
  const scriptCallIds: string[] = [];
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block.type === 'tool_use' && typeof block.id === 'string') {
        toolUseIds.push(block.id);
        if (block.script_execution) scriptCallIds.push(block.id);
      } else if (
        block.type === 'tool_result' &&
        typeof block.tool_use_id === 'string'
      ) {
        toolResultIds.push(block.tool_use_id);
      }
    }
  }
  return { toolUseIds, toolResultIds, scriptCallIds };
}

/** {@link ForkTranscript.openScriptCallIds} of message `rows`. */
function openScriptCallIdsAmong(
  rows: readonly Pick<ForkCopiedMessage, 'toolResultIds' | 'scriptCallIds'>[]
): string[] {
  const answered = new Set(rows.flatMap((row) => row.toolResultIds ?? []));
  return rows
    .flatMap((row) => row.scriptCallIds ?? [])
    .filter((id) => !answered.has(id));
}

/** {@link ForkTranscript.openScriptCallIds} of message rows read whole. */
export function openScriptCallIds(
  rows: readonly { message: ForkMessage }[]
): string[] {
  return openScriptCallIdsAmong(
    rows.map(({ message }) => getForkToolIds(message))
  );
}

/**
 * Event index of the last message after which every tool_use in the copied
 * transcript has its tool_result, so the history can end there without a
 * dangling call. Only an assistant message or a tool_result message can end
 * the retained history; a trailing plain user prompt is unanswered and is
 * dropped. A durable turn-completion marker also settles everything before it,
 * so a completed turn keeps its trailing reminders. Returns -1 when no such
 * point exists.
 */
function findLastSettledEventIndex(params: {
  messages: readonly ForkCopiedMessage[];
  turnCompletions: readonly ForkCopiedTurnCompletion[];
  copiedMessageIds: ReadonlySet<string>;
}): number {
  const { messages, copiedMessageIds } = params;
  const turnCompletions = params.turnCompletions.filter((completion) =>
    copiedMessageIds.has(completion.turnId)
  );
  const pendingToolUseIds = new Set<string>();
  let lastSettledEventIndex = -1;
  let nextCompletion = 0;
  const settleCompletionsBefore = (eventIndex: number) => {
    for (
      let completion = turnCompletions[nextCompletion];
      completion !== undefined && completion.index < eventIndex;
      completion = turnCompletions[++nextCompletion]
    ) {
      // A completed turn has no live tool calls. Calls still unanswered here
      // are orphans from a crash or non-resumable interrupt (their placeholder
      // results are never persisted); request-time pairing repair fills them,
      // so they must not pin the settled point for the rest of the session.
      pendingToolUseIds.clear();
      lastSettledEventIndex = completion.index;
    }
  };
  for (const message of messages) {
    settleCompletionsBefore(message.index);
    if (message.isSideband) continue;
    const toolResultIds = message.toolResultIds ?? [];
    for (const id of message.toolUseIds ?? []) pendingToolUseIds.add(id);
    for (const id of toolResultIds) pendingToolUseIds.delete(id);
    const canEndHistory =
      message.role === MessageRole.Assistant || toolResultIds.length > 0;
    if (canEndHistory && pendingToolUseIds.size === 0) {
      lastSettledEventIndex = message.index;
    }
  }
  settleCompletionsBefore(Number.POSITIVE_INFINITY);
  return lastSettledEventIndex;
}

export function isForkSidebandMessage(message: ForkMessage): boolean {
  return (
    message.hookEventName !== undefined ||
    (message.visibility === MessageVisibility.UserOnly &&
      (!Array.isArray(message.content) ||
        !message.content.some((block) => block.type === 'tool_result')))
  );
}

/**
 * A prompt from the user, not a tool result or a transcript-only record, and
 * a prompt by the session turn rule. The fork's row schema drops block text,
 * so the rule knows an LLM-only harness row with block content by its id.
 */
function startsForkTurn(message: ForkMessage & { id: string }): boolean {
  return (
    message.role === MessageRole.User &&
    !isSystemNotice(message) &&
    !isForkSidebandMessage(message) &&
    !(
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === 'tool_result')
    ) &&
    isSessionTurnUserMessage(message)
  );
}

/**
 * The prompt a UserPromptSubmit receipt belongs to. The hook runs before its
 * prompt is stored, so the receipt is written ahead of the prompt's rows.
 */
function receiptPrompt(message: ForkMessage): string | undefined {
  return message.hookEventName === 'UserPromptSubmit'
    ? message.hookParentId
    : undefined;
}

/**
 * Pure transcript transformation for a fork: given the already-copied event
 * lines plus their message metadata, apply the copy boundary and return the
 * retained lines and the id of the last retained message. Keeps forkSession
 * itself on I/O and orchestration.
 *
 * The `beforeMessage` and `throughTurn` cutoffs are applied while reading (the
 * caller stops copying at the cut), so here only `lastCompletedTurn` and
 * `lastSettledPoint` trim the tail. Index 0 (session_start) is always retained.
 * `trimmedEvents` holds the lines left out, in transcript order.
 */
export function computeForkedTranscript(params: {
  events: readonly string[];
  messages: readonly ForkCopiedMessage[];
  copiedMessageIds: ReadonlySet<string>;
  turnCompletions?: readonly ForkCopiedTurnCompletion[];
  boundary: ForkCopyBoundary;
}): {
  events: string[];
  lastMessageId: string | null;
  trimmedEvents: string[];
  openScriptCallIds?: string[];
} {
  const { events, messages, turnCompletions = [], boundary } = params;
  let retainedMessages: readonly ForkCopiedMessage[] = messages;
  let end = events.length;
  /** Lines ahead of `end` that are trimmed with a prompt behind it. */
  const receiptsOfTrimmedPrompts = new Set<number>();

  if (boundary.kind === 'lastSettledPoint') {
    const lastSettledEventIndex = findLastSettledEventIndex({
      messages,
      turnCompletions,
      copiedMessageIds: params.copiedMessageIds,
    });
    let firstTrailingMessagePos = messages.findIndex(
      (message) => message.index > lastSettledEventIndex
    );
    // The context sent ahead of the unanswered prompt was part of that
    // request, so it stays: the fork's history remains a prefix of the
    // source's request, and only the prompt and what followed it are dropped.
    if (firstTrailingMessagePos !== -1) {
      for (
        let pos = firstTrailingMessagePos, message = messages[pos];
        message?.role === MessageRole.User;
        message = messages[++pos]
      ) {
        if (message.sentAheadOfPrompt) {
          firstTrailingMessagePos = pos + 1;
        } else if (!message.isSideband) {
          break;
        }
      }
    }
    const firstTrailingMessage = messages[firstTrailingMessagePos];
    if (firstTrailingMessage) {
      end = Math.max(firstTrailingMessage.index, 1);
      retainedMessages = messages.slice(0, firstTrailingMessagePos);
      // The receipt of the unanswered prompt sits ahead of the context kept
      // above. It was not part of the request, so it goes with the prompt.
      const trimmedIds = new Set(
        messages.slice(firstTrailingMessagePos).map((message) => message.id)
      );
      for (const message of retainedMessages) {
        if (
          message.receiptOf !== undefined &&
          trimmedIds.has(message.receiptOf)
        ) {
          receiptsOfTrimmedPrompts.add(message.index);
        }
      }
    }
  }

  if (boundary.kind === 'lastCompletedTurn') {
    // A completed turn ends at its durable completion marker. Historical
    // transcripts fall back to an assistant message that is not awaiting a
    // tool result. Any message after the boundary (a trailing user prompt, or
    // an in-flight assistant tool_use plus its tool_result) is unanswered:
    // dropping only trailing user messages would leave a dangling tool_use that
    // providers reject, so trim from the first message of that in-flight turn.
    let lastCompletedEventIndex =
      messages.findLast(
        (message) =>
          message.role === MessageRole.Assistant && !message.awaitingToolResult
      )?.index ?? -1;
    for (const completion of turnCompletions) {
      if (
        params.copiedMessageIds.has(completion.turnId) &&
        completion.index > lastCompletedEventIndex
      ) {
        lastCompletedEventIndex = completion.index;
      }
    }
    const firstTrailingMessagePos = messages.findIndex(
      (message) => message.index > lastCompletedEventIndex
    );
    const firstTrailingMessage = messages[firstTrailingMessagePos];
    if (firstTrailingMessage) {
      end = Math.max(firstTrailingMessage.index, 1);
      retainedMessages = messages.slice(0, firstTrailingMessagePos);
    }
  }

  const lastMessageId =
    retainedMessages.findLast((message) => !message.isSideband)?.id ?? null;
  const isRetained = (index: number) =>
    index < end && !receiptsOfTrimmedPrompts.has(index);
  const open = openScriptCallIdsAmong(retainedMessages);

  return {
    events: events.filter((_, index) => isRetained(index)),
    lastMessageId,
    trimmedEvents: events.filter((_, index) => !isRetained(index)),
    ...(open.length > 0 && { openScriptCallIds: open }),
  };
}

function parseEventLine(line: string): {
  type?: unknown;
  id?: unknown;
  turnId?: unknown;
  message?: unknown;
} | null {
  try {
    const event: unknown = JSON.parse(line);
    return typeof event === 'object' && event !== null ? event : null;
  } catch (error) {
    logWarn('[Session] Skipping malformed line during fork', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return null;
  }
}

/**
 * Copy a transcript's lines up to a fork boundary. The first parseable line
 * is kept verbatim as the header; every later event line is copied with the
 * metadata the boundary needs, so the tail trim never re-parses a line. The
 * `beforeMessage` and `throughTurn` cutoffs stop reading at the cut, so a
 * turn that completes in the source while it is read is not copied.
 *
 * `ownedByTarget` names rows that precede a `beforeMessage` target but belong
 * to it, so the fork leaves them behind with the target. `sentAheadOfPrompt`
 * names rows a prompt's request carried ahead of it, so a `lastSettledPoint`
 * trim keeps them ahead of an unanswered prompt. The caller owns both
 * vocabularies: row ids the transcript format does not define.
 *
 * A UserPromptSubmit receipt belongs to its prompt: a `beforeMessage` copy
 * leaves the target's receipt behind, a `throughTurn` copy that stops at the
 * next prompt's rows stops ahead of the receipts written just before them,
 * and a `lastSettledPoint` trim drops the receipt of a prompt it drops.
 */
export async function readForkTranscriptEvents(
  lines: AsyncIterable<string> | Iterable<string>,
  boundary: ForkCopyBoundary,
  {
    ownedByTarget,
    sentAheadOfPrompt,
  }: {
    ownedByTarget?: (row: ForkMessage & { id: string }) => boolean;
    sentAheadOfPrompt?: (row: ForkMessage & { id: string }) => boolean;
  } = {}
): Promise<ForkTranscript> {
  const targetMessageId =
    boundary.kind === 'beforeMessage' ? boundary.messageId : null;
  const turnMessageId =
    boundary.kind === 'throughTurn' ? boundary.messageId : null;
  const events: string[] = [];
  const messages: ForkCopiedMessage[] = [];
  const copiedMessageIds = new Set<string>();
  const turnCompletions: ForkCopiedTurnCompletion[] = [];
  let foundTarget = false;
  let foundTurnMessage = false;
  /**
   * The last conversation-visible prompt read up to the fork point, until its
   * receipt, or any receipt after the fork point, is read.
   */
  let openTurnId: string | null = null;
  /**
   * The first LLM-only input read after the fork point while `openTurnId` is
   * set, as lengths of `events` and `messages`. The copy stops there unless
   * the next receipt is `openTurnId`'s.
   */
  let stopUnlessTurnEnds: { events: number; messages: number } | null = null;
  /** Where the receipts written just ahead of the next line begin, if any. */
  let receiptsAhead: { events: number; messages: number } | null = null;
  let stoppedAtNextTurn = false;
  let invalidTarget: ForkTranscript['invalidTarget'];
  let hasConversationMessage = false;

  for await (const line of lines) {
    const position: { events: number; messages: number } = receiptsAhead ?? {
      events: events.length,
      messages: messages.length,
    };
    receiptsAhead = null;
    if (!line.trim()) continue;
    const parsed = parseEventLine(line);
    if (parsed === null) continue;
    if (events.length === 0) {
      events.push(line);
      continue;
    }
    if (parsed.type === 'message') {
      const row = ForkMessageEventSchema.safeParse(parsed);
      if (!row.success) {
        logWarn('[Session] Skipping malformed message during fork');
        continue;
      }
      const event = row.data;
      if (turnMessageId !== null) {
        if (startsForkTurn({ ...event.message, id: event.id })) {
          const isLLMOnly =
            event.message.visibility === MessageVisibility.LLMOnly;
          if (!foundTurnMessage) {
            if (!isLLMOnly) openTurnId = event.id;
          } else if (isLLMOnly && openTurnId !== null) {
            stopUnlessTurnEnds ??= position;
          } else {
            stoppedAtNextTurn = true;
            events.splice(position.events);
            messages.splice(position.messages);
            break;
          }
        }
        if (event.id === turnMessageId) foundTurnMessage = true;
      }
      if (targetMessageId !== null && event.id === targetMessageId) {
        foundTarget = true;
        if (isForkSidebandMessage(event.message)) invalidTarget = 'sideband';
        break;
      }
      const forkMessage = { ...event.message, id: event.id };
      const receiptOf = receiptPrompt(event.message);
      if (
        targetMessageId !== null &&
        (ownedByTarget?.(forkMessage) || receiptOf === targetMessageId)
      ) {
        continue;
      }
      if (receiptOf !== undefined && !copiedMessageIds.has(receiptOf)) {
        receiptsAhead = position;
      }
      const isSideband = isForkSidebandMessage(event.message);
      if (
        !isSideband &&
        event.message.visibility !== MessageVisibility.LLMOnly
      ) {
        hasConversationMessage = true;
      }
      messages.push({
        index: events.length,
        id: event.id,
        role: event.message.role,
        isSideband,
        sentAheadOfPrompt: sentAheadOfPrompt?.(forkMessage) ?? false,
        receiptOf,
        awaitingToolResult: assistantMessageAwaitsToolResult(event.message),
        ...getForkToolIds(event.message),
      });
      copiedMessageIds.add(event.id);
    } else if (
      parsed.type === 'agent_turn_outcome' &&
      typeof parsed.turnId === 'string'
    ) {
      turnCompletions.push({ index: events.length, turnId: parsed.turnId });
      if (parsed.turnId === openTurnId) {
        openTurnId = null;
        stopUnlessTurnEnds = null;
      } else if (foundTurnMessage) {
        // Another run ended first. A receipt it writes later for the open
        // prompt, re-sent into that run, does not make its rows the turn's.
        openTurnId = null;
        // Only the open prompt's receipt lifts a held stop, so the cut is final.
        if (stopUnlessTurnEnds !== null) break;
      }
    }
    events.push(line);
  }

  // `copiedMessageIds` and `turnCompletions` keep what was read past the cut.
  // Only the tail trims read them, and a copy stopped here gets neither.
  if (stopUnlessTurnEnds !== null) {
    stoppedAtNextTurn = true;
    events.splice(stopUnlessTurnEnds.events);
    messages.splice(stopUnlessTurnEnds.messages);
  }

  if (
    invalidTarget === undefined &&
    ((targetMessageId !== null && !foundTarget) ||
      (turnMessageId !== null && !foundTurnMessage))
  ) {
    invalidTarget = 'notFound';
  }
  // An import's record of the conversation is its last line, so a cut at an
  // imported row would hand the model the copied rows themselves.
  if (
    invalidTarget === undefined &&
    isImportedMessageId(targetMessageId ?? turnMessageId)
  ) {
    invalidTarget = 'imported';
  }

  const { trimmedEvents, ...transcript } = computeForkedTranscript({
    events,
    messages,
    copiedMessageIds,
    turnCompletions,
    // With no later prompt, the copied turn can still be in flight.
    boundary:
      boundary.kind === 'throughTurn' && !stoppedAtNextTurn
        ? { kind: 'lastSettledPoint' }
        : boundary,
  });
  return {
    ...transcript,
    ...(trimmedEvents.length > 0 ? { trimmedEvents } : {}),
    ...(invalidTarget === undefined ? {} : { invalidTarget }),
    ...(hasConversationMessage ? {} : { noConversation: true as const }),
  };
}

export type {
  ForkCopiedMessage,
  ForkCopiedTurnCompletion,
  ForkCopyBoundary,
  ForkTranscript,
} from './types';
