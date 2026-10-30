import {
  parseToolSearchLoadedToolNames,
  toolSearchCliTool,
} from '@factory/droid-core/tools/definitions';
import {
  MessageContentBlockType,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { toolResultText } from '@factory/utils/messages';

import { parseToolSearchSelectNames } from '@/tools/executors/client/tool-search-cli';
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

/**
 * Sentinel line of a reminder declaring deferred tools loaded into Script;
 * it carries name:fingerprint entries so later turns can compare the
 * current declarations with the latest retained announcement per tool.
 */
const SCRIPT_BINDINGS_LOADED_SENTINEL = 'Script bindings loaded:';
// There is one announcement form; the shared set parser uses this sentinel
// for both its status and update slots.
const SCRIPT_BINDINGS_LOADED_SENTINELS: AnnouncedSetSentinels = {
  status: SCRIPT_BINDINGS_LOADED_SENTINEL,
  update: SCRIPT_BINDINGS_LOADED_SENTINEL,
};

/** The sentinel line of a Script bindings reminder; `entries` are name:fingerprint. */
export function formatScriptBindingsLoadedLine(
  entries: readonly string[]
): string {
  return formatAnnouncedSetLine(SCRIPT_BINDINGS_LOADED_SENTINEL, entries);
}

/**
 * Latest rendered-declaration fingerprint per tool in retained reminders.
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
  for (const text of reminderTextsMatching(persistedReminders, (candidate) =>
    isReminderWithSentinel(candidate, SCRIPT_BINDINGS_LOADED_SENTINEL)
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

function selectNamesFromInput(input: unknown): string[] {
  const query = (input as { query?: unknown } | null | undefined)?.query;
  if (typeof query !== 'string') {
    return [];
  }
  return parseToolSearchSelectNames(query) ?? [];
}

/**
 * Derive the set of tool names the model has already loaded/used earlier in the
 * durable transcript. Three signals are collected:
 *
 * 1. `ToolSearch` calls — the `select:<name>[,<name>]` query names the model
 *    explicitly loaded.
 * 2. `ToolSearch` results — the `Loaded N tool(s)` line names loaded by a
 *    keyword query, which appear nowhere in the `tool_use` input. Only results
 *    correlated to a ToolSearch `tool_use` id are parsed, so arbitrary tool
 *    output can never be misread as load evidence.
 * 3. Any other `tool_use` block — a tool the model successfully invoked by
 *    name, which (for a deferred tool) means it must have been loaded.
 * 4. `Script bindings loaded:` reminders — in Script-only mode ToolSearch
 *    runs inside Script, whose nested calls are user-only rows that never
 *    reach this history; the reminder declaring the loaded bindings is the
 *    one LLM-visible record of those loads.
 *
 * The result is a superset of candidate names; callers resolve them against the
 * live registry and only mark the ones that are genuinely deferred tools, so a
 * core-tool name here is harmless. Names are collected even when the tool call
 * itself failed (an errored `tool_use` still proves the tool was loaded, and a
 * failed ToolSearch select resolves to nothing in the registry). This is the
 * source of truth that survives process restarts / session resume, where the
 * in-memory loaded set is empty but history still shows the tools as loaded.
 */
export function extractReferencedToolNames(
  history: readonly FactoryDroidMessage[]
): string[] {
  const names = new Set<string>();
  const toolSearchUseIds = new Set<string>();
  for (const message of history) {
    const content = message?.content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const block of content) {
      // Results follow their tool_use in the transcript, so a single pass
      // sees every ToolSearch id before the result that references it.
      if (isToolResultBlock(block)) {
        if (toolSearchUseIds.has(block.toolUseId)) {
          for (const loaded of parseToolSearchLoadedToolNames(
            toolResultText(block.content)
          )) {
            names.add(loaded);
          }
        }
        continue;
      }
      if (!isToolUseBlock(block) || typeof block.name !== 'string') {
        continue;
      }
      if (block.name === toolSearchCliTool.llmId) {
        if (typeof block.id === 'string') {
          toolSearchUseIds.add(block.id);
        }
        for (const selected of selectNamesFromInput(block.input)) {
          names.add(selected);
        }
        continue;
      }
      names.add(block.name);
    }
  }
  for (const announced of announcedScriptToolDeclarations(history).keys()) {
    names.add(announced);
  }
  return [...names];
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
