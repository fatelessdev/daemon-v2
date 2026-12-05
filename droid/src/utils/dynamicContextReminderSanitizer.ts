import { MEDIA_LIMIT_REMINDER } from '@factory/droid-core/llms/client/constants';
import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  type ContentBlock,
  type FactoryDroidMessage,
  MessageContentBlockType,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { isToolCatalogReminder } from '@/agent/deferredTools';
import {
  ACTIVE_SUBAGENTS_REMINDER_MESSAGE_ID_PREFIX,
  BACKGROUND_EXECUTES_REMINDER_MESSAGE_ID_PREFIX,
  RUNNING_SCRIPTS_REMINDER_MESSAGE_ID_PREFIX,
} from '@/core/constants';
import { isContextMeterReminder } from '@/core/sessionCompress';
import { isSpecModeReminder } from '@/core/specModeReminder';
import { isTodoWriteReminder } from '@/core/todoReminders';
import { isMcpAuthStateReminder } from '@/exec/mcpAuthReminder';
import { isSessionMembersNoteText } from '@/services/agentMessageMentions';
import { QUEUED_ASK_USER_COMPACTION_REMINDER_MESSAGE_ID_PREFIX } from '@/services/askUser/constants';
import { isScriptBindingsLoadedReminder } from '@/services/deferredTools/reconstructLoadedTools';
import {
  findLatestMissionMachinesNoticeKey,
  findLatestWorkstreamTitleNoticeKey,
} from '@/services/mission/prompts';
import {
  isLedgerMessageReminder,
  isWorkstreamTasksMessageReminder,
} from '@/services/mission-v2/messages';
import { isRestatedSharedFolderNotice } from '@/services/space-sync/guidance';
import {
  isAvailableSkillsReminder,
  isSkillsDeltaReminder,
} from '@/skills/availableSkillsReminder';
import { isAvailableSubagentsReminder } from '@/tools/descriptions/taskToolDescription';
import {
  isConnectivityReminder,
  isConnectorInstructionsReminder,
} from '@/tools/executors/client/connectors/format';
import { DYNAMIC_GUIDELINES_HEADER } from '@/utils/constants';
import { isDynamicDiscoveryReminder } from '@/utils/dynamicContextDiscovery';
import { isSupersedableReminder } from '@/utils/systemInfo';
import {
  hookStopReminderReason,
  isCurrentDateReminderText,
  isOpenFileReminderText,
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

/**
 * Whether a block is one reminder and nothing else: it holds one opening
 * tag, which it starts with, and one closing tag, which it ends with. A
 * block with a second tag of either kind opens as one reminder and carries
 * more, so its opening cannot speak for all of it.
 */
function isSingleSystemReminder(text: string): boolean {
  return (
    isStandaloneSystemReminder(text) &&
    text.lastIndexOf(SYSTEM_REMINDER_START) === 0 &&
    text.indexOf(SYSTEM_REMINDER_END) ===
      text.length - SYSTEM_REMINDER_END.length
  );
}

/**
 * Whether a trusted reminder block is of a kind the summary can leave out.
 * A kind is listed for one of two reasons: its owner states the kind's
 * current state again after the summary, from live state and not from this
 * text, or its owner has retired the kind and keeps a test so that stored
 * copies can be dropped. Each test is its owner's own: a function the owner
 * exports, or a comparison with the text or id prefix the owner writes. Any
 * other reminder says something once (an approval, a steering message, a
 * failure) and nothing repeats it, so it is not listed here. The side-chat
 * instruction and the low-disk warning are kept on purpose although their
 * owners state them again: keeping one costs a duplicate in the summary,
 * never a loss. The TodoWrite nudges are left out although a run sends each
 * only once: a later run states it again from the plan as it stands then,
 * which a copy in the summary would outlast. `row` is the reminder's row as
 * the CLI persisted it: the tests that read a row need the visibility a
 * model-facing copy may have lost.
 */
function isCompactionOmittedSystemReminder(
  row: FactoryDroidMessage,
  text: string
): boolean {
  return (
    isSupersedableReminder(text) ||
    isToolCatalogReminder(text) ||
    isAvailableSkillsReminder(text) ||
    isSkillsDeltaReminder(text) ||
    isAvailableSubagentsReminder(text) ||
    isScriptBindingsLoadedReminder(text) ||
    isSpecModeReminder(text) ||
    isTodoWriteReminder(text) ||
    isContextMeterReminder(text) ||
    isMcpAuthStateReminder(text) ||
    isSessionMembersNoteText(text) ||
    isCurrentDateReminderText(text) ||
    text === MEDIA_LIMIT_REMINDER ||
    isDynamicDiscoveryReminder(row, text) ||
    isConnectivityReminder(text) ||
    isConnectorInstructionsReminder(text) ||
    isLedgerMessageReminder(row) ||
    isWorkstreamTasksMessageReminder(row) ||
    findLatestWorkstreamTitleNoticeKey([row]) !== undefined ||
    findLatestMissionMachinesNoticeKey([row]) !== undefined ||
    isRestatedSharedFolderNotice(row) ||
    row.id.startsWith(ACTIVE_SUBAGENTS_REMINDER_MESSAGE_ID_PREFIX) ||
    row.id.startsWith(RUNNING_SCRIPTS_REMINDER_MESSAGE_ID_PREFIX) ||
    row.id.startsWith(BACKGROUND_EXECUTES_REMINDER_MESSAGE_ID_PREFIX) ||
    row.id.startsWith(QUEUED_ASK_USER_COMPACTION_REMINDER_MESSAGE_ID_PREFIX)
  );
}

/**
 * The compaction text of a trusted reminder block: a labeled copy of what
 * the reminder says for two kinds, the omission marker for a kind its owner
 * states again or has retired, and otherwise the block as written. A request like
 * "remember this file" may name the file only through its open-file
 * reminder, so that one keeps its text, file and any selection included.
 * Dropping the reminder tags and labeling the text as possibly out of date
 * keeps the summarizer from carrying it forward as the file open now; a file
 * still open is announced again after the summary. A hook-stop reminder can
 * be the only record of why a turn ended, and nothing announces it again, so
 * its reason is kept too, labeled as past. Each kind is read from how the
 * reminder opens, so one that quotes another kind's header keeps its own.
 */
function compactedReminderText(
  row: FactoryDroidMessage,
  reminder: string
): string {
  if (isOpenFileReminderText(reminder)) {
    const body = reminder
      .slice(SYSTEM_REMINDER_START.length, -SYSTEM_REMINDER_END.length)
      .trim();
    return `[Open-file context when this message was sent; it may no longer be open: ${body}]`;
  }
  const stopReason = hookStopReminderReason(reminder);
  if (stopReason !== undefined) {
    return `[A hook ended an earlier turn: ${stopReason}]`;
  }
  return isCompactionOmittedSystemReminder(row, reminder)
    ? COMPACTION_OMISSION
    : reminder;
}

function collectTrustedReminderRows(
  messages: readonly FactoryDroidMessage[]
): Map<string, FactoryDroidMessage> {
  const rows = new Map<string, FactoryDroidMessage>();
  for (const message of messages) {
    if (
      isTrustedReminderMessage(message) &&
      Array.isArray(message.content) &&
      message.content.some(
        (block) =>
          block.type === MessageContentBlockType.Text &&
          isSingleSystemReminder(block.text)
      )
    ) {
      rows.set(message.id, message);
    }
  }
  return rows;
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
 * Give each trusted block that is one reminder its compaction text, which
 * leaves a reminder nothing announces again as written, while preserving
 * message count, ids, and anchor indices.
 */
export function sanitizeSystemRemindersForCompaction(
  messages: FactoryDroidMessage[],
  unfilteredMessages: readonly FactoryDroidMessage[] = messages
): FactoryDroidMessage[] {
  const trustedReminderRows = collectTrustedReminderRows(unfilteredMessages);
  const withoutLegacy = stripLegacyDynamicGuidelinesFromToolResults(messages);
  const sanitized = withoutLegacy.map((message) => {
    const row = trustedReminderRows.get(message.id);
    if (
      !Array.isArray(message.content) ||
      !isReminderScopedMessage(message) ||
      !row
    ) {
      return message;
    }
    const content = message.content.map((block) => {
      if (
        block.type !== MessageContentBlockType.Text ||
        !isSingleSystemReminder(block.text)
      ) {
        return block;
      }
      const text = compactedReminderText(row, block.text);
      return text === block.text ? block : { ...block, text };
    });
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
