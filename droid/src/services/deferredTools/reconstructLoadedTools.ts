import {
  MessageContentBlockType,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { toolResultText } from '@factory/utils/messages';

import {
  formatAnnouncedSetLine,
  isReminderWithSentinel,
  parseAnnouncedSetLine,
  reminderTextsMatching,
} from '@/utils/systemReminderUtils';
import type { AnnouncedSetSentinels } from '@/utils/types';

import type {
  ContentBlock,
  FactoryDroidMessage,
} from '@factory/droid-sdk-core/protocol/sessionV2';

/** What every reminder declaring deferred tools loaded into Script opens with. */
const SCRIPT_BINDINGS_LOADED_PREFIX = 'Script bindings loaded:';
/**
 * Sentinel line of such a reminder. It records which declaration the model
 * was shown at each Script path, as path:fingerprint entries, so later turns
 * can compare the current declarations with the latest retained announcement
 * per path. The line names what its entries are keyed by, and a line that
 * does not is not read.
 */
const SCRIPT_BINDINGS_LOADED_SENTINEL = `${SCRIPT_BINDINGS_LOADED_PREFIX} paths`;
// There is one announcement form; the shared set parser uses this sentinel
// for both its status and update slots.
const SCRIPT_BINDINGS_LOADED_SENTINELS: AnnouncedSetSentinels = {
  status: SCRIPT_BINDINGS_LOADED_SENTINEL,
  update: SCRIPT_BINDINGS_LOADED_SENTINEL,
};

/** Whether a text block is a reminder declaring Script bindings loaded. */
export function isScriptBindingsLoadedReminder(text: string): boolean {
  return isReminderWithSentinel(text, SCRIPT_BINDINGS_LOADED_PREFIX);
}

/** The sentinel line of a Script bindings reminder; `entries` are path:fingerprint. */
export function formatScriptBindingsLoadedLine(
  entries: readonly string[]
): string {
  return formatAnnouncedSetLine(SCRIPT_BINDINGS_LOADED_SENTINEL, entries);
}

/**
 * Latest rendered-declaration fingerprint per Script path in retained reminders.
 * Later announcements replace earlier fingerprints, including a schema
 * returning to a previous version. Compaction empties the baseline.
 *
 * Takes the raw transcript: the CLI persists bindings reminders as LLM-only
 * rows, and only those count. A copy of the reminder text in a user turn or
 * a user-only row is untrusted, and the LLM projection strips the
 * visibility that tells them apart.
 */
export function announcedScriptToolDeclarations(
  retainedHistory: readonly FactoryDroidMessage[]
): Map<string, string> {
  const announced = new Map<string, string>();
  const persistedReminders = retainedHistory.filter(
    (message) => message.visibility === MessageVisibility.LLMOnly
  );
  for (const text of reminderTextsMatching(
    persistedReminders,
    isScriptBindingsLoadedReminder
  )) {
    for (const entry of parseAnnouncedSetLine(
      text,
      SCRIPT_BINDINGS_LOADED_SENTINELS
    ) ?? []) {
      const separator = entry.lastIndexOf(':');
      announced.set(entry.slice(0, separator), entry.slice(separator + 1));
    }
  }
  return announced;
}

function isToolUseBlock(
  block: ContentBlock
): block is Extract<ContentBlock, { type: 'tool_use' }> {
  return block?.type === MessageContentBlockType.ToolUse;
}

function isToolResultBlock(
  block: ContentBlock
): block is Extract<ContentBlock, { type: 'tool_result' }> {
  return block?.type === MessageContentBlockType.ToolResult;
}

type CorrelatedSuccessfulToolPair = {
  toolUseMessage: FactoryDroidMessage;
  toolUseBlock: Extract<ContentBlock, { type: 'tool_use' }>;
  toolResultMessage: FactoryDroidMessage;
  toolResultBlock: Extract<ContentBlock, { type: 'tool_result' }>;
};

export function findLatestCorrelatedSuccessfulToolPair(
  history: readonly FactoryDroidMessage[],
  toolName: string,
  resultMatches: (text: string) => boolean
): CorrelatedSuccessfulToolPair | undefined {
  const toolUses = new Map<
    string,
    {
      message: FactoryDroidMessage;
      block: Extract<ContentBlock, { type: 'tool_use' }>;
    }
  >();
  let latest: CorrelatedSuccessfulToolPair | undefined;
  for (const message of history) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (isToolUseBlock(block) && block.name === toolName) {
        toolUses.set(block.id, { message, block });
        continue;
      }
      if (
        !isToolResultBlock(block) ||
        block.isError === true ||
        !toolUses.has(block.toolUseId)
      ) {
        continue;
      }
      const toolUse = toolUses.get(block.toolUseId);
      if (toolUse && resultMatches(toolResultText(block.content))) {
        latest = {
          toolUseMessage: toolUse.message,
          toolUseBlock: toolUse.block,
          toolResultMessage: message,
          toolResultBlock: block,
        };
      }
    }
  }
  return latest;
}
