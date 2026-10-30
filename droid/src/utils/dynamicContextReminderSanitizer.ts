import {
  type ContentBlock,
  type FactoryDroidMessage,
  MessageContentBlockType,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import {
  DYNAMIC_GUIDELINES_HEADER,
  DYNAMIC_SKILLS_HEADER,
} from '@/utils/constants';
import {
  isReminderScopedMessage,
  isStandaloneSystemReminder,
  isTrustedReminderMessage,
} from '@/utils/systemReminderUtils';

const LEGACY_GUIDELINES_HEADER =
  'Additional project instructions discovered along the path to this file:';
const LEGACY_GUIDELINES_HEADERS = [
  LEGACY_GUIDELINES_HEADER,
  DYNAMIC_GUIDELINES_HEADER,
];
const LEGACY_REMINDER_DELIMITERS = LEGACY_GUIDELINES_HEADERS.flatMap(
  (header) => [
    {
      prefix: `\n\n<system-reminder>\n${header}`,
      suffix: '\n</system-reminder>',
    },
    {
      prefix: `\n\n&lt;system-reminder&gt;\n${header}`,
      suffix: '\n&lt;/system-reminder&gt;',
    },
  ]
);
const COMPACTION_OMISSION = '[System reminder omitted at compaction boundary.]';

function isDynamicDiscoveryReminder(
  message: Pick<FactoryDroidMessage, 'role' | 'visibility'>,
  text: string
): boolean {
  return (
    isReminderScopedMessage(message) &&
    message.visibility === MessageVisibility.LLMOnly &&
    text.startsWith('<system-reminder>') &&
    (text.includes(DYNAMIC_GUIDELINES_HEADER) ||
      text.includes(DYNAMIC_SKILLS_HEADER))
  );
}

function isCompactionOmittedSystemReminder(
  message: Pick<FactoryDroidMessage, 'id' | 'role' | 'visibility'>,
  text: string,
  trustedReminderIds: ReadonlySet<string>
): boolean {
  return (
    (isReminderScopedMessage(message) &&
      trustedReminderIds.has(message.id) &&
      isStandaloneSystemReminder(text)) ||
    isDynamicDiscoveryReminder(message, text)
  );
}

function collectTrustedReminderIds(
  messages: readonly FactoryDroidMessage[]
): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (
      isTrustedReminderMessage(message) &&
      Array.isArray(message.content) &&
      message.content.some(
        (block) =>
          block.type === MessageContentBlockType.Text &&
          isStandaloneSystemReminder(block.text)
      )
    ) {
      ids.add(message.id);
    }
  }
  return ids;
}

function stripLegacyGuidelineSuffix(text: string): string {
  const delimiter = LEGACY_REMINDER_DELIMITERS.map((candidate) => ({
    ...candidate,
    start: text.lastIndexOf(candidate.prefix),
  })).reduce((latest, candidate) =>
    candidate.start > latest.start ? candidate : latest
  );
  const reminderStart = delimiter.start;
  if (reminderStart < 0) return text;

  const reminderEnd = text.indexOf(
    delimiter.suffix,
    reminderStart + delimiter.prefix.length
  );
  if (reminderEnd < 0) return text;
  const afterReminder = reminderEnd + delimiter.suffix.length;
  const reminder = text.slice(reminderStart, afterReminder);
  if (
    !reminder.includes('<coding_guidelines>') ||
    !reminder.includes('</coding_guidelines>')
  ) {
    return text;
  }
  return `${text.slice(0, reminderStart)}${text.slice(afterReminder)}`;
}

function stripLegacyGuidelinesFromBlock(block: ContentBlock): ContentBlock {
  if (block.type !== MessageContentBlockType.ToolResult) return block;
  if (typeof block.content === 'string') {
    const content = stripLegacyGuidelineSuffix(block.content);
    return content === block.content ? block : { ...block, content };
  }
  if (!Array.isArray(block.content)) return block;
  const content = block.content.map((contentBlock) => {
    if (contentBlock.type !== MessageContentBlockType.Text) {
      return contentBlock;
    }
    const text = stripLegacyGuidelineSuffix(contentBlock.text);
    return text === contentBlock.text
      ? contentBlock
      : {
          ...contentBlock,
          text,
        };
  });
  return content.every(
    (contentBlock, index) => contentBlock === block.content?.[index]
  )
    ? block
    : {
        ...block,
        content,
      };
}

/** Remove reminders written into tool results by pre-migration clients. */
export function stripLegacyDynamicGuidelinesFromToolResults(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  const sanitized = messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    const content = message.content.map(stripLegacyGuidelinesFromBlock);
    return content.every((block, index) => block === message.content[index])
      ? message
      : { ...message, content };
  });
  return sanitized.every((message, index) => message === messages[index])
    ? messages
    : sanitized;
}

/**
 * Exclude CLI-authored system reminders from summaries while preserving
 * message count, ids, and anchor indices. The visibility-based discovery
 * fallback supports reminders persisted before ids identified reminder rows.
 */
export function sanitizeSystemRemindersForCompaction(
  messages: FactoryDroidMessage[],
  unfilteredMessages: readonly FactoryDroidMessage[] = messages
): FactoryDroidMessage[] {
  const trustedReminderIds = collectTrustedReminderIds(unfilteredMessages);
  const withoutLegacy = stripLegacyDynamicGuidelinesFromToolResults(messages);
  const sanitized = withoutLegacy.map((message) => {
    if (!Array.isArray(message.content)) {
      return message;
    }
    const content = message.content.map((block) =>
      block.type === MessageContentBlockType.Text &&
      isCompactionOmittedSystemReminder(message, block.text, trustedReminderIds)
        ? { ...block, text: COMPACTION_OMISSION }
        : block
    );
    return content.every((block, index) => block === message.content[index])
      ? message
      : {
          ...message,
          content,
        };
  });
  return sanitized.every((message, index) => message === messages[index])
    ? messages
    : sanitized;
}
