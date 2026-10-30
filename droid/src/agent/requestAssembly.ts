import { CACHE_PIN_BLOCK_ID } from '@factory/droid-core/llms/client/constants';
import {
  ContentBlock,
  FactoryDroidMessage,
  formatUserMessageAttributionHeader,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import {
  isUnifiedToolsDeltaReminder,
  isUnifiedToolsReminder,
} from '@/agent/deferredTools';
import { CONTEXT_MESSAGE_ID_PREFIX } from '@/constants/constants';
import {
  attachExistingSummary,
  isInjectedSummaryMessage,
  resolveSummarySuffixStart,
} from '@/hooks/compaction/CompactionManager';
import type { LastSummaryMeta } from '@/hooks/compaction/types';
import { TODO_WRITE_NOT_CALLED_REMINDER_LEAD } from '@/hooks/constants';
import { isAvailableSkillsReminder } from '@/skills/availableSkillsReminder';
import { isAvailableSubagentsReminder } from '@/tools/descriptions/taskToolDescription';
import { isUnifiedToolGatewayActive } from '@/tools/executors/client/connectors/connector-gateway';
import { isConnectorInstructionsReminder } from '@/tools/executors/client/connectors/format';
import { stripLegacyDynamicGuidelinesFromToolResults } from '@/utils/dynamicContextReminderSanitizer';
import { applyOutputTransforms } from '@/utils/outputTransform';
import { isStandaloneWorkspaceStateReminder } from '@/utils/systemInfo';
import {
  isCurrentDateReminderForDate,
  isCurrentDateReminderText,
  isIdeContextReminderText,
  isReminderScopedMessage,
  reminderTextsMatching,
} from '@/utils/systemReminderUtils';
import { isTodoWriteEnabledForSession } from '@/utils/toolAvailability';
import { generateUUID } from '@/utils/uuid';

// Every caller is a reminder scan, so this primitive only considers
// user/system messages: assistant- or tool-authored text byte-shaped like a
// reminder must not satisfy, suppress, or resurrect one.
function messageTextMatches(
  message: FactoryDroidMessage,
  predicate: (text: string) => boolean
): boolean {
  if (!isReminderScopedMessage(message)) {
    return false;
  }
  const content: unknown = message.content;
  if (typeof content === 'string') {
    return predicate(content);
  }

  return (
    Array.isArray(content) &&
    content.some((block) => {
      const contentBlock = block as ContentBlock;
      return (
        contentBlock.type === MessageContentBlockType.Text &&
        predicate(contentBlock.text)
      );
    })
  );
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
  reminders: string[]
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
    if (!isReminderScopedMessage(message) || !Array.isArray(message.content)) {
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

function ensureRemindersVisible(
  messages: FactoryDroidMessage[],
  reminders: string[]
): FactoryDroidMessage[] {
  const currentSkillsReminder = reminders.find(isAvailableSkillsReminder);
  const visibleMessages = currentSkillsReminder
    ? messages.flatMap((message) => {
        if (
          !isReminderScopedMessage(message) ||
          !Array.isArray(message.content)
        ) {
          return [message];
        }
        const content = message.content.filter(
          (block) =>
            !(
              block.type === MessageContentBlockType.Text &&
              isAvailableSkillsReminder(block.text) &&
              block.text !== currentSkillsReminder
            )
        );
        return content.length > 0 ? [{ ...message, content }] : [];
      })
    : messages;
  const hasInjectedSummary =
    visibleMessages.length > 0 && isInjectedSummaryMessage(visibleMessages[0]);

  if (hasInjectedSummary) {
    // Keep every stable reminder in one canonical slot after the summary.
    // Otherwise a reminder retained near the transcript tail can appear after
    // the suffix on the next turn and rewrite the provider's cached prefix.
    // Dynamic catalogs keep their first announced baseline, not today's
    // larger listing, so catalog growth remains append-only.
    const canonicalReminders = reminders.flatMap((reminder) => {
      if (!reminder) return [];
      if (isUnifiedToolsReminder(reminder)) {
        return [
          reminderTextsMatching(visibleMessages, isUnifiedToolsReminder)[0] ??
            reminder,
        ];
      }
      if (isAvailableSubagentsReminder(reminder)) {
        return [
          reminderTextsMatching(
            visibleMessages,
            isAvailableSubagentsReminder
          )[0] ?? reminder,
        ];
      }
      return [reminder];
    });
    if (canonicalReminders.length === 0) {
      return visibleMessages;
    }
    const canonicalReminderSet = new Set(canonicalReminders);
    const suffixWithoutCanonicalCopies = removeReminderBlocksMatching(
      visibleMessages.slice(1),
      (text) => canonicalReminderSet.has(text)
    );
    return [
      visibleMessages[0],
      createReminderContextMessage(canonicalReminders),
      ...suffixWithoutCanonicalCopies,
    ];
  }

  const missing = reminders.filter((reminder) => {
    if (!reminder) return false;
    // Once the append-only catalog has grown, the current full text no longer
    // byte-matches any persisted copy, so any persisted copy satisfies
    // visibility; only re-attach when compaction dropped every copy.
    if (isUnifiedToolsReminder(reminder)) {
      return !visibleMessages.some((msg) =>
        messageTextMatches(msg, isUnifiedToolsReminder)
      );
    }
    // The skills listing drifts with session tags mid-session; any persisted
    // copy satisfies visibility, otherwise a byte-mismatch would force a
    // prefix-breaking re-insert. Changed listings are announced append-only
    // at the first-message/resume/refresh trigger points instead.
    if (isAvailableSkillsReminder(reminder)) {
      return !visibleMessages.some((msg) =>
        messageTextMatches(msg, isAvailableSkillsReminder)
      );
    }
    // The subagent catalog drifts with custom-droid changes and mission state;
    // any persisted copy satisfies visibility, so only re-attach when
    // compaction dropped every copy (append-only refreshes go out at the
    // first-message/resume/refresh trigger points instead).
    if (isAvailableSubagentsReminder(reminder)) {
      return !visibleMessages.some((msg) =>
        messageTextMatches(msg, isAvailableSubagentsReminder)
      );
    }
    return !visibleMessages.some((msg) => messageContainsText(msg, reminder));
  });
  if (missing.length === 0) {
    return visibleMessages;
  }
  return [createReminderContextMessage(missing), ...visibleMessages];
}

/**
 * The volatile tail of the first-turn context message: per-session bytes the
 * assembler appends AFTER the pinned block. It also recognizes legacy IDE
 * reminders persisted in context messages before those reminders moved onto
 * the associated user turn. Otherwise a resumed session's inferred pin can
 * drift onto a volatile block and fork the shared cache prefix.
 */
const isVolatileContextBlockText = (text: string): boolean =>
  isCurrentDateReminderText(text) ||
  isStandaloneWorkspaceStateReminder(text) ||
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
 * Re-derive the prompt-cache pin for histories rebuilt from disk. The
 * CACHE_PIN_BLOCK_ID tag is in-memory only — persistence deliberately drops
 * block ids — so a resumed, reloaded, or rewind-forked session arrives
 * untagged and droid-core would fall back to pinning the first message's
 * last block, dragging the frozen volatile tail into the shared prefix.
 * When no tag exists in the leading pre-assistant run, find the session-start
 * context message by its structural id prefix and tag its last stable block
 * (the last block before the volatile tail). Ids never reach the provider
 * wire, so tagging a rebuilt history changes no request bytes.
 */
function ensureCachePinTag(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  let contextIndex = -1;
  let blocks: ContentBlock[] | undefined;
  for (
    let index = 0;
    index < messages.length && messages[index].role !== MessageRole.Assistant;
    index++
  ) {
    const message = messages[index];
    const { content } = message;
    if (!Array.isArray(content)) {
      continue;
    }
    if (content.some((block) => block.id === CACHE_PIN_BLOCK_ID)) {
      return messages;
    }
    if (contextIndex < 0 && message.id.startsWith(CONTEXT_MESSAGE_ID_PREFIX)) {
      contextIndex = index;
      blocks = content;
    }
  }
  if (contextIndex < 0 || blocks === undefined) {
    return messages;
  }
  const contextBlocks = blocks;

  let pinIndex = contextBlocks.length - 1;
  while (pinIndex >= 0) {
    const block = contextBlocks[pinIndex];
    if (
      block.type !== MessageContentBlockType.Text ||
      !isVolatileContextBlockText(block.text)
    ) {
      break;
    }
    pinIndex--;
  }
  if (
    pinIndex < 0 ||
    contextBlocks[pinIndex].type !== MessageContentBlockType.Text
  ) {
    return messages;
  }

  return messages.map((message, index) =>
    index === contextIndex
      ? {
          ...message,
          content: contextBlocks.map((block, blockIndex) =>
            blockIndex === pinIndex
              ? { ...block, id: CACHE_PIN_BLOCK_ID }
              : block
          ),
        }
      : message
  );
}

function isTodoWriteReminder(text: string): boolean {
  return (
    text.includes(TODO_WRITE_NOT_CALLED_REMINDER_LEAD) ||
    text.includes(
      "IMPORTANT: Your todo list has pending items but hasn't been updated"
    ) ||
    text.includes(
      'IMPORTANT: It looks like you may have completed the user-facing turn, but the current TodoWrite plan still has pending or in-progress items.'
    ) ||
    (text.includes(
      'Do NOT call ToolSearch for tools that are already present in the current tool list'
    ) &&
      text.includes('TodoWrite'))
  );
}

/**
 * Strip reminders orphaned by the active tool gateway mode: outside airgap the
 * legacy connector instructions reminder (from older transcripts) is stale;
 * in airgap mode persisted unified catalog copies are stale. This is the only
 * reminder pruning left — everything else is superseded append-only, keeping
 * cached prefix bytes untouched. Copies rather than mutates; emptied messages
 * are dropped.
 */
function pruneStalePerTurnReminders(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  const unifiedGatewayActive = isUnifiedToolGatewayActive();
  // TodoWrite reminders are orphaned the same way when the tool is disabled
  // for this session: they instruct the model to call a tool that no longer
  // exists here.
  const pruneTodoWriteReminders = !isTodoWriteEnabledForSession();
  const isStaleReminder = (text: string): boolean =>
    (pruneTodoWriteReminders && isTodoWriteReminder(text)) ||
    (unifiedGatewayActive
      ? isConnectorInstructionsReminder(text)
      : isUnifiedToolsReminder(text) || isUnifiedToolsDeltaReminder(text));

  // Only strip stale reminders the CLI authored; assistant/tool text that
  // merely looks like a catalog/connector reminder is preserved verbatim.
  return removeReminderBlocksMatching(messages, isStaleReminder);
}

function projectMessageAttribution(
  message: FactoryDroidMessage
): FactoryDroidMessage {
  if (message.role !== MessageRole.User) return message;
  const header = formatUserMessageAttributionHeader(message);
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
 * Remove request-only attribution headers (mission sender or shared-session
 * author) before signature-recovery serialization, whose transcript formatter
 * renders the attribution from metadata itself.
 */
export function stripMessageAttributionHeaders(
  messages: readonly FactoryDroidMessage[]
): FactoryDroidMessage[] {
  return messages.map((message) => {
    if (message.role !== MessageRole.User) return message;
    const header = formatUserMessageAttributionHeader(message);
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
  rawHistory: FactoryDroidMessage[];
  lastSummary?: LastSummaryMeta;
  reminders: string[];
}): FactoryDroidMessage[] {
  const { rawHistory, lastSummary, reminders } = params;
  const history = ensureCachePinTag(
    ensureRemindersVisible(
      pruneStalePerTurnReminders(
        attachExistingSummary({
          messages: stripLegacyDynamicGuidelinesFromToolResults(
            applyOutputTransforms(rawHistory)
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
          },
        })
      ),
      reminders
    )
  );
  return history.map(projectMessageAttribution);
}
