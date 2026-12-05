import { CACHE_PIN_BLOCK_ID } from '@factory/droid-core/llms/client/constants';
import {
  ContentBlock,
  FactoryDroidMessage,
  formatUserMessageAttributionHeader,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { parseAskUserAnswerMessageId } from '@factory/droid-sdk-core/protocol/tools';
import {
  isChatMessageId,
  isChatThreadHumanMessage,
  sanitizeChatReplyTo,
} from '@factory/utils/session';

import {
  catalogLedgerOf,
  isToolCatalogReminder,
  isUnifiedToolsDeltaReminder,
  isUnifiedToolsReminder,
} from '@/agent/deferredTools';
import { isTodoWriteReminder } from '@/core/todoReminders';
import {
  attachExistingSummary,
  isInjectedSummaryMessage,
  resolveSummarySuffixStart,
} from '@/hooks/compaction/CompactionManager';
import type { LastSummaryMeta } from '@/hooks/compaction/types';
import { getEffectiveToolExecutionMode } from '@/repl/settings';
import { isSessionMembersNoteText } from '@/services/agentMessageMentions';
import { isMessageReactionNoteText } from '@/services/messageReactionNote';
import { isAvailableSkillsReminder } from '@/skills/availableSkillsReminder';
import { isAvailableSubagentsReminder } from '@/tools/descriptions/taskToolDescription';
import { isUnifiedToolGatewayActive } from '@/tools/executors/client/connectors/connector-gateway';
import { isConnectorInstructionsReminder } from '@/tools/executors/client/connectors/format';
import { stripLegacyDynamicGuidelinesFromToolResults } from '@/utils/dynamicContextReminderSanitizer';
import { isPromptContextRow } from '@/utils/messageUtils';
import { applyOutputTransforms } from '@/utils/outputTransform';
import { isVisibleUserMessage } from '@/utils/sessionTitleSource';
import { isStandaloneWorkspaceStateReminder } from '@/utils/systemInfo';
import {
  getOpenFileReminderRowText,
  isCurrentDateReminderForDate,
  isCurrentDateReminderText,
  isIdeContextReminderText,
  isTrustedReminderMessage,
  reminderTextsMatching,
} from '@/utils/systemReminderUtils';
import { isTodoWriteEnabledForSession } from '@/utils/toolAvailability';
import { generateUUID } from '@/utils/uuid';

export function messageTextMatches(
  message: FactoryDroidMessage,
  predicate: (text: string) => boolean
): boolean {
  return reminderTextsMatching([message], predicate).length > 0;
}

export function messageContainsText(
  message: FactoryDroidMessage,
  text: string
): boolean {
  return messageTextMatches(message, (value) => value.includes(text));
}

export function historyContainsReminderAfterSummary(
  messages: FactoryDroidMessage[],
  reminder: string,
  lastSummary: LastSummaryMeta | null | undefined
): boolean {
  const retainedMessages = messages.slice(
    resolveSummarySuffixStart(messages, lastSummary)
  );
  return retainedMessages.some((msg) => messageContainsText(msg, reminder));
}

/**
 * Whether the history after the summary boundary ends with an LLM-only
 * message whose only content is `text`.
 */
export function historyEndsWithLlmOnlyText(
  messages: FactoryDroidMessage[],
  text: string,
  lastSummary: LastSummaryMeta | null | undefined
): boolean {
  const last = messages
    .slice(resolveSummarySuffixStart(messages, lastSummary))
    .at(-1);
  if (
    last?.role !== MessageRole.User ||
    last.visibility !== MessageVisibility.LLMOnly
  ) {
    return false;
  }
  const [block, ...rest] = last.content;
  return (
    rest.length === 0 &&
    block?.type === MessageContentBlockType.Text &&
    block.text === text
  );
}

/**
 * The latest open-file reminder (IDE or Factory app) the CLI persisted in the
 * history retained after the latest summary, or null. A new open-file
 * reminder is emitted only when its text differs from this one, so an
 * unchanged file is announced once per transcript, not once per AgentLoop.
 */
export function findLatestOpenFileReminderAfterSummary(
  messages: FactoryDroidMessage[],
  lastSummary: LastSummaryMeta | null | undefined
): string | null {
  const retained = messages.slice(
    resolveSummarySuffixStart(messages, lastSummary)
  );
  for (let index = retained.length - 1; index >= 0; index--) {
    const reminder = getOpenFileReminderRowText(retained[index]);
    if (reminder !== null) return reminder;
  }
  return null;
}

export function historyContainsCurrentDateReminderAfterSummary(
  messages: FactoryDroidMessage[],
  lastSummary: LastSummaryMeta | null | undefined,
  date: Date
): boolean {
  const retainedMessages = messages.slice(
    resolveSummarySuffixStart(messages, lastSummary)
  );
  return retainedMessages.some((msg) =>
    messageTextMatches(msg, (text) => isCurrentDateReminderForDate(text, date))
  );
}

function createReminderContextMessage(
  reminders: readonly string[]
): FactoryDroidMessage {
  return {
    id: `per-turn-reminders-${generateUUID()}`,
    role: MessageRole.User,
    // One text block per reminder (not one merged block): the stale-reminder
    // prune drops whole blocks by sentinel prefix, so merging would discard
    // still-current reminders alongside the stale one.
    content: reminders.map((reminder) => ({
      type: MessageContentBlockType.Text,
      text: reminder,
    })),
    visibility: MessageVisibility.LLMOnly,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function removeReminderBlocksMatching(
  messages: FactoryDroidMessage[],
  matches: (text: string) => boolean
): FactoryDroidMessage[] {
  return messages.flatMap((message) => {
    if (!isTrustedReminderMessage(message) || !Array.isArray(message.content)) {
      return [message];
    }
    const hasMatch = message.content.some(
      (block) =>
        block.type === MessageContentBlockType.Text && matches(block.text)
    );
    if (!hasMatch) {
      return [message];
    }
    const content = message.content.filter(
      (block) =>
        block.type !== MessageContentBlockType.Text || !matches(block.text)
    );
    return content.length > 0 ? [{ ...message, content }] : [];
  });
}

/**
 * The retained suffix as a request shows it behind the summary's reminder
 * slot: copies of slot reminders are dropped and, when the slot lists skills,
 * so is every retained full skills listing. The slot's listing is the
 * compaction checkpoint's consolidated baseline; later changes reach the model
 * only as deltas.
 */
function projectSuffixBehindReminderSlot(
  suffix: FactoryDroidMessage[],
  slotReminders: readonly string[]
): FactoryDroidMessage[] {
  const slotReminderSet = new Set(slotReminders);
  const slotListsSkills = slotReminders.some(isAvailableSkillsReminder);
  return removeReminderBlocksMatching(
    suffix,
    (text) =>
      slotReminderSet.has(text) ||
      (slotListsSkills && isAvailableSkillsReminder(text))
  );
}

/**
 * The retained history as a request built on `lastSummary` shows its skills
 * reminders: the listing saved with the summary, which leads the reminder
 * slot, then the suffix projected behind it. The live listing the slot can
 * also carry is left out; it is what a caller decides whether to announce.
 */
export function projectRetainedSkillsReminders(
  history: FactoryDroidMessage[],
  lastSummary: LastSummaryMeta | undefined
): FactoryDroidMessage[] {
  const retained = history.slice(
    resolveSummarySuffixStart(history, lastSummary)
  );
  const savedListing = lastSummary?.skillsListingText;
  return savedListing
    ? [
        createReminderContextMessage([savedListing]),
        ...projectSuffixBehindReminderSlot(retained, [savedListing]),
      ]
    : retained;
}

/**
 * Whether the history already shows the model a full skills listing. The
 * listing drifts with session tags mid-session, so any copy counts: a live
 * listing re-attached beside one would rewrite the prefix that deltas extend.
 */
function carriesSkillsListing(messages: FactoryDroidMessage[]): boolean {
  return messages.some((msg) =>
    messageTextMatches(msg, isAvailableSkillsReminder)
  );
}

function ensureRemindersVisible(
  messages: FactoryDroidMessage[],
  reminders: readonly string[],
  keepHistoryReminders: boolean,
  savedSkillsListing: string | undefined
): FactoryDroidMessage[] {
  const hasInjectedSummary =
    messages.length > 0 && isInjectedSummaryMessage(messages[0]);

  if (hasInjectedSummary) {
    // Keep every stable reminder in one canonical slot after the summary.
    // Otherwise a reminder retained near the transcript tail can appear after
    // the suffix on the next turn and rewrite the provider's cached prefix.
    // Dynamic catalogs keep their first announced baseline, not today's
    // larger listing, so catalog growth remains append-only.
    const suffix = messages.slice(1);
    const slotReminders = reminders.flatMap((reminder) => {
      if (!reminder) return [];
      if (isUnifiedToolsReminder(reminder)) {
        return [
          reminderTextsMatching(messages, isUnifiedToolsReminder)[0] ??
            reminder,
        ];
      }
      if (isAvailableSubagentsReminder(reminder)) {
        return [
          reminderTextsMatching(messages, isAvailableSubagentsReminder)[0] ??
            reminder,
        ];
      }
      // Without a saved listing, the live one fills the slot only while the
      // retained history shows none, as without a summary: once a prompt turn
      // persists the listing, the slot empties and growth is a delta. A
      // replayed prefix never gains a live listing.
      if (
        isAvailableSkillsReminder(reminder) &&
        (savedSkillsListing ||
          keepHistoryReminders ||
          carriesSkillsListing(suffix))
      ) {
        return [];
      }
      return [reminder];
    });
    // The listing saved with the summary is part of the summary, so it leads
    // the slot whatever the live or pinned reminders carry: a pin captured
    // when main had no listing cannot hide it.
    const canonicalReminders = savedSkillsListing
      ? [savedSkillsListing, ...slotReminders]
      : slotReminders;
    if (canonicalReminders.length === 0) {
      return messages;
    }
    return [
      messages[0],
      createReminderContextMessage(canonicalReminders),
      ...projectSuffixBehindReminderSlot(suffix, canonicalReminders),
    ];
  }

  if (keepHistoryReminders) {
    return messages;
  }
  const missing = reminders.filter((reminder) => {
    if (!reminder) return false;
    // Once the append-only catalog has grown, the current full text no longer
    // byte-matches any persisted copy, so any persisted copy satisfies
    // visibility; only re-attach when compaction dropped every copy.
    if (isUnifiedToolsReminder(reminder)) {
      return !messages.some((msg) =>
        messageTextMatches(msg, isUnifiedToolsReminder)
      );
    }
    // Any copy satisfies visibility; changed listings go out as deltas.
    if (isAvailableSkillsReminder(reminder)) {
      return !carriesSkillsListing(messages);
    }
    // The subagent catalog drifts with custom-droid changes and mission state;
    // any persisted copy satisfies visibility, so only re-attach when
    // compaction dropped every copy (append-only refreshes go out at the
    // first-message/resume/refresh trigger points instead).
    if (isAvailableSubagentsReminder(reminder)) {
      return !messages.some((msg) =>
        messageTextMatches(msg, isAvailableSubagentsReminder)
      );
    }
    return !messages.some((msg) => messageContainsText(msg, reminder));
  });
  if (missing.length === 0) {
    return messages;
  }
  return [createReminderContextMessage(missing), ...messages];
}

/**
 * The volatile tail of the first-turn context message: per-session bytes the
 * assembler appends AFTER the pinned block, a reaction note included. It also recognizes legacy IDE
 * reminders persisted in context messages before those reminders moved onto
 * the associated user turn. Otherwise a resumed session's inferred pin can
 * drift onto a volatile block and fork the shared cache prefix.
 */
const isVolatileContextBlockText = (text: string): boolean =>
  isCurrentDateReminderText(text) ||
  isStandaloneWorkspaceStateReminder(text) ||
  isMessageReactionNoteText(text) ||
  isIdeContextReminderText(text);

/**
 * Final content of a turn's context message: the stable blocks followed by
 * volatile current-date and workspace-state reminders, whose bytes change on
 * their own clock. With `pinCachePrefix`
 * (first turn) the last stable block is tagged with CACHE_PIN_BLOCK_ID — the context message anchors the
 * pinned prompt-cache prefix shared across sessions, and droid-core places
 * the breakpoint on the tagged block, leaving the volatile suffix outside
 * the cached prefix. Stable context blocks are constructed id-less, so the
 * tag never overwrites a meaningful id.
 */
export function assembleContextMessageContent(
  stableBlocks: ContentBlock[],
  volatileBlocks: ContentBlock[],
  options: { pinCachePrefix: boolean }
): ContentBlock[] {
  if (volatileBlocks.length === 0) {
    return stableBlocks;
  }
  if (!options.pinCachePrefix || stableBlocks.length === 0) {
    return [...stableBlocks, ...volatileBlocks];
  }
  const lastStableIndex = stableBlocks.length - 1;
  return [
    ...stableBlocks.slice(0, lastStableIndex),
    { ...stableBlocks[lastStableIndex], id: CACHE_PIN_BLOCK_ID },
    ...volatileBlocks,
  ];
}

/**
 * The block of a context message that anchors the pinned prompt-cache
 * prefix: its tagged block, else its last stable block (the last one before
 * the volatile tail). -1 when every block is volatile.
 */
function cachePinBlockIndex(blocks: readonly ContentBlock[]): number {
  const tagged = blocks.findIndex((block) => block.id === CACHE_PIN_BLOCK_ID);
  if (tagged >= 0) return tagged;
  const isVolatile = (block: ContentBlock): boolean =>
    block.type === MessageContentBlockType.Text &&
    isVolatileContextBlockText(block.text);
  let index = blocks.length - 1;
  while (index >= 0 && isVolatile(blocks[index])) index--;
  return index >= 0 && blocks[index].type === MessageContentBlockType.Text
    ? index
    : -1;
}

/**
 * Re-derive the prompt-cache pin for histories rebuilt from disk. The
 * CACHE_PIN_BLOCK_ID tag is in-memory only — persistence deliberately drops
 * block ids — so a resumed, reloaded, or rewind-forked session arrives
 * untagged and droid-core would fall back to pinning the first message's
 * last block, dragging the frozen volatile tail into the shared prefix.
 * The pin belongs to the last session-start context message that has a
 * stable block: a first prompt retried after an interruption delivers its
 * environment under a later context row while the earlier, all-volatile one
 * stays in view ahead of it. Ids never reach the provider wire, so tagging a
 * rebuilt history changes no request bytes.
 */
function ensureCachePinTag<Messages extends readonly FactoryDroidMessage[]>(
  messages: Messages
): Messages | FactoryDroidMessage[] {
  let pin:
    | {
        messageIndex: number;
        blocks: readonly ContentBlock[];
        blockIndex: number;
      }
    | undefined;
  for (const [messageIndex, message] of messages.entries()) {
    if (
      message.role === MessageRole.Assistant ||
      isVisibleUserMessage(message)
    ) {
      break;
    }
    const blocks = message.content;
    if (!isPromptContextRow(message) || !Array.isArray(blocks)) continue;
    const blockIndex = cachePinBlockIndex(blocks);
    if (blockIndex >= 0) pin = { messageIndex, blocks, blockIndex };
  }
  if (
    pin === undefined ||
    pin.blocks[pin.blockIndex].id === CACHE_PIN_BLOCK_ID
  ) {
    return messages;
  }
  const { messageIndex, blocks, blockIndex } = pin;

  return messages.map((message, index) =>
    index === messageIndex
      ? {
          ...message,
          content: blocks.map((block, candidate) =>
            candidate === blockIndex
              ? { ...block, id: CACHE_PIN_BLOCK_ID }
              : block
          ),
        }
      : message
  );
}

/**
 * Whether `text` is a catalog block outside the ledger of the tool execution
 * mode the request runs in. The transcript keeps one ledger per mode, each
 * listing tools as its mode calls them, so a request carries only the ledger
 * of the mode it runs in, in its history and in the reminders re-attached to
 * it.
 */
function listsToolsForAnotherMode(text: string): boolean {
  return (
    isToolCatalogReminder(text) &&
    catalogLedgerOf(text) !== getEffectiveToolExecutionMode()
  );
}

/**
 * Strip reminders orphaned by the active tool gateway mode: outside airgap the
 * legacy connector instructions reminder (from older transcripts) is stale;
 * in airgap mode persisted unified catalog copies are stale. A catalog block
 * of another tool execution mode's ledger is orphaned the same way. This is
 * the only reminder pruning left: everything else is superseded append-only,
 * keeping cached prefix bytes untouched. Copies rather than mutates; emptied
 * messages are dropped.
 */
function pruneStalePerTurnReminders(
  messages: FactoryDroidMessage[],
  mentionsMembers: boolean
): FactoryDroidMessage[] {
  const unifiedGatewayActive = isUnifiedToolGatewayActive();
  // TodoWrite reminders are orphaned the same way when the tool is disabled
  // for this session: they instruct the model to call a tool that no longer
  // exists here.
  const pruneTodoWriteReminders = !isTodoWriteEnabledForSession();
  const isStaleReminder = (text: string): boolean =>
    listsToolsForAnotherMode(text) ||
    (!mentionsMembers && isSessionMembersNoteText(text)) ||
    (pruneTodoWriteReminders &&
      (isTodoWriteReminder(text) ||
        // Catalogs from older CLIs name TodoWrite among the core tools.
        (isToolCatalogReminder(text) &&
          text.includes(
            'Do NOT call ToolSearch for tools that are already present in the current tool list'
          ) &&
          text.includes('TodoWrite')))) ||
    (unifiedGatewayActive
      ? isConnectorInstructionsReminder(text)
      : isUnifiedToolsReminder(text) || isUnifiedToolsDeltaReminder(text));

  // Only strip stale reminders the CLI authored; assistant, tool, and
  // visible user text that merely looks like one is preserved verbatim.
  return removeReminderBlocksMatching(messages, isStaleReminder);
}

/** The thread a chat message or call is in, by its id; undefined when not placed. */
type ChatThreadLookup = (id: string) => string | undefined;

/** What a request's user-message headers show beside the attribution. */
interface UserMessageHeaderOptions {
  /** Open each human message with its id, for sessions that reply with MessageUser. */
  includeUserMessageIds?: boolean;
  /**
   * With `includeUserMessageIds`, also name each message's thread, so the
   * model posts by thread id. A message's thread must not change between
   * requests, or the cached prefix breaks.
   */
  chatThreadOf?: ChatThreadLookup;
}

/** ` thread=<id>` for a header, or nothing when `id` is in no known thread. */
function formatThreadField(
  id: string,
  chatThreadOf: ChatThreadLookup | undefined
): string {
  const thread = chatThreadOf?.(id);
  return thread && isChatMessageId(thread) ? `thread=${thread}` : '';
}

function formatUserMessageIdHeader(
  message: FactoryDroidMessage,
  chatThreadOf: ChatThreadLookup | undefined
): string | undefined {
  if (!isChatMessageId(message.id)) return undefined;
  const replyTo = sanitizeChatReplyTo(message.replyTo);
  return `[${[
    `id=${message.id}`,
    formatThreadField(message.id, chatThreadOf),
    replyTo ? `reply-to=${replyTo.join(',')}` : '',
  ]
    .filter(Boolean)
    .join(' ')}]`;
}

/**
 * The header of a queued AskUser answer, which is no chat message but
 * follows its question: the question's thread, where what follows from the
 * answer is posted.
 */
function formatAskUserAnswerThreadHeader(
  message: FactoryDroidMessage,
  chatThreadOf: ChatThreadLookup | undefined
): string | undefined {
  const callId = parseAskUserAnswerMessageId(message.id);
  const thread =
    callId === undefined ? '' : formatThreadField(callId, chatThreadOf);
  return thread ? `[${thread}]` : undefined;
}

/**
 * The request-only header a user-role message opens with: its attribution
 * (mission sender or shared-session member) and, with `includeUserMessageIds`,
 * a human message's id, its thread and the message it replies to above it,
 * so the model can name the thread in a MessageUser post.
 */
function formatRequestUserMessageHeader(
  message: FactoryDroidMessage,
  { includeUserMessageIds = false, chatThreadOf }: UserMessageHeaderOptions
): string | undefined {
  const attribution = formatUserMessageAttributionHeader(message);
  const id = !includeUserMessageIds
    ? undefined
    : isChatThreadHumanMessage(message)
      ? formatUserMessageIdHeader(message, chatThreadOf)
      : formatAskUserAnswerThreadHeader(message, chatThreadOf);
  if (!id) return attribution;
  return attribution ? `${id}\n${attribution}` : id;
}

function projectMessageAttribution(
  message: FactoryDroidMessage,
  options: UserMessageHeaderOptions
): FactoryDroidMessage {
  if (message.role !== MessageRole.User) return message;
  const header = formatRequestUserMessageHeader(message, options);
  if (!header) return message;

  const firstTextIndex = message.content.findIndex(
    (block) => block.type === MessageContentBlockType.Text
  );
  const firstTextBlock = message.content[firstTextIndex];
  if (firstTextBlock?.type !== MessageContentBlockType.Text) {
    return {
      ...message,
      content: [
        { type: MessageContentBlockType.Text, text: header },
        ...message.content,
      ],
    };
  }
  if (firstTextBlock.text.startsWith(header)) return message;

  return {
    ...message,
    content: message.content.map((block, index) =>
      index === firstTextIndex && block.type === MessageContentBlockType.Text
        ? { ...block, text: `${header}\n\n${block.text}` }
        : block
    ),
  };
}

/**
 * Remove request-only attribution headers (mission sender, shared-session
 * author, and with `includeUserMessageIds` a human message's id and thread)
 * before signature-recovery serialization, whose transcript formatter renders
 * the attribution from metadata itself. `options` are the ones the request
 * was assembled with, so each header is the one the request carried.
 */
export function stripMessageAttributionHeaders(
  messages: readonly FactoryDroidMessage[],
  options: UserMessageHeaderOptions = {}
): FactoryDroidMessage[] {
  return messages.map((message) => {
    if (message.role !== MessageRole.User) return message;
    const header = formatRequestUserMessageHeader(message, options);
    if (!header) return message;

    const firstTextIndex = message.content.findIndex(
      (block) => block.type === MessageContentBlockType.Text
    );
    const firstTextBlock = message.content[firstTextIndex];
    if (
      firstTextBlock?.type !== MessageContentBlockType.Text ||
      !firstTextBlock.text.startsWith(header)
    ) {
      return message;
    }
    return {
      ...message,
      content:
        firstTextBlock.text === header
          ? message.content.filter((_, index) => index !== firstTextIndex)
          : message.content.map((block, index) =>
              index === firstTextIndex &&
              block.type === MessageContentBlockType.Text
                ? {
                    ...block,
                    text: block.text.slice(header.length).replace(/^\n\n/, ''),
                  }
                : block
            ),
    };
  });
}

/**
 * Build the message list for an LLM request from the live transcript. Every
 * send must assemble through here rather than from a locally held array: a
 * summary install collapses env blocks on the transcript, so a stale snapshot
 * would send blocks the next request no longer has and break the cached
 * prefix. Caching and request-only suffixes deliberately stay with the caller.
 */
export function assembleRequestHistory(params: {
  rawHistory: readonly FactoryDroidMessage[];
  lastSummary?: LastSummaryMeta;
  reminders: readonly string[];
  /**
   * Send the stable reminders history already holds, without re-attaching or
   * replacing any, for a request that replays another session's prefix and
   * must keep its history bytes.
   */
  keepHistoryReminders?: boolean;
  /**
   * Keep a trailing assistant reply, for measuring the window between turns:
   * the next request carries it once the user's next prompt follows.
   */
  preserveTrailingAssistantMessages?: boolean;
  /** Open each human message with its id, for sessions that reply with MessageUser. */
  includeUserMessageIds?: boolean;
  /** With `includeUserMessageIds`, the thread each header names. */
  chatThreadOf?: ChatThreadLookup;
  /**
   * False for a request whose reply mentions nobody, a side chat's or a
   * subagent's, which drops the members note its history inherited.
   */
  mentionsMembers?: boolean;
}): FactoryDroidMessage[] {
  const {
    rawHistory,
    lastSummary,
    reminders,
    includeUserMessageIds = false,
    chatThreadOf,
    mentionsMembers = true,
  } = params;
  const history = ensureCachePinTag(
    ensureRemindersVisible(
      pruneStalePerTurnReminders(
        attachExistingSummary({
          messages: stripLegacyDynamicGuidelinesFromToolResults(
            applyOutputTransforms(rawHistory, {
              preserveTrailingAssistantMessages:
                params.preserveTrailingAssistantMessages,
            })
          ),
          lastSummary: lastSummary && {
            text: lastSummary.text,
            anchorId: lastSummary.anchorId,
            anchorIndex: lastSummary.anchorIndex,
            systemInfo: lastSummary.systemInfo,
            systemInfoText: lastSummary.systemInfoText,
            summaryKind: lastSummary.summaryKind,
            retainedSkills: lastSummary.retainedSkills,
            retainedImages: lastSummary.retainedImages,
            retainedSpec: lastSummary.retainedSpec,
          },
        }),
        mentionsMembers
      ),
      reminders.filter((reminder) => !listsToolsForAnotherMode(reminder)),
      params.keepHistoryReminders ?? false,
      lastSummary?.skillsListingText
    )
  );
  // The summary attached above leads the history and is rebuilt each request
  // under a time-based id, so an id header on it would break the cached
  // prefix. Retained messages keep theirs, whatever their id looks like.
  return history.map((message, index) =>
    projectMessageAttribution(message, {
      includeUserMessageIds:
        includeUserMessageIds && !(lastSummary && index === 0),
      chatThreadOf,
    })
  );
}
