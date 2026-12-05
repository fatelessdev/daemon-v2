/**
 * Anthropic mid-conversation request shaping.
 *
 * Tool changes (beta `mid-conversation-tool-changes-2026-07-01`): requests
 * start with one deferred placeholder instead of the deferred catalog. Once
 * a schema is loaded, it replaces the placeholder in later tool arrays and a
 * ToolSearch result references it. Provider-specific references are derived
 * from the durable text transcript and are never persisted.
 *
 * System messages: harness-authored reminder rows go out as mid-conversation
 * `system` messages, placed where Claude accepts them.
 */

import { toolResultText } from '@factory/utils/messages';

import {
  parseToolSearchLoadedToolNames,
  toolSearchCliTool,
} from '../../../tools/definitions/cli/toolSearchCli';
import {
  ANTHROPIC_TOOL_NAME_MAX_LENGTH,
  DEFERRED_TOOL_PLACEHOLDER_NAME,
} from '../../client/constants';
import {
  claudeSystemReminderIndexes,
  sanitizeAnthropicTools,
} from '../../client/converters';
import { sanitizeToolNameForProvider } from '../../client/tool-call-ids';

import type { MidConversationToolChangesPlan } from './types';
import type Anthropic from '@anthropic-ai/sdk';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

function normalizeToolName(name: string): string {
  return sanitizeToolNameForProvider(name, ANTHROPIC_TOOL_NAME_MAX_LENGTH);
}

function contentBlocks(
  content: Anthropic.MessageParam['content']
): readonly Anthropic.ContentBlockParam[] {
  return typeof content === 'string' ? [] : content;
}

function containsOnlyLoadedToolLines(text: string): boolean {
  const nonEmptyLines = text.split('\n').filter((line) => line.trim() !== '');
  return (
    nonEmptyLines.length > 0 &&
    nonEmptyLines.every(
      (line) => parseToolSearchLoadedToolNames(line).length > 0
    )
  );
}

/** Collect deferred schemas evidenced by the transcript. */
function collectTranscriptToolEvidence(
  messages: readonly Anthropic.MessageParam[],
  deferredToolNames: ReadonlySet<string>
): {
  loaded: Set<string>;
  referenced: Set<string>;
  directlyUsed: Set<string>;
} {
  const loaded = new Set<string>();
  const referenced = new Set<string>();
  const directlyUsed = new Set<string>();
  const toolSearchUseIds = new Set<string>();
  for (const message of messages) {
    for (const block of contentBlocks(message.content)) {
      if (block.type === 'tool_use') {
        if (block.name === toolSearchCliTool.llmId) {
          toolSearchUseIds.add(block.id);
        } else if (deferredToolNames.has(block.name)) {
          directlyUsed.add(block.name);
        }
      } else if (
        block.type === 'tool_result' &&
        toolSearchUseIds.has(block.tool_use_id)
      ) {
        const resultText = toolResultText(block.content);
        for (const rawName of parseToolSearchLoadedToolNames(resultText)) {
          const name = normalizeToolName(rawName);
          if (deferredToolNames.has(name)) {
            loaded.add(name);
            if (containsOnlyLoadedToolLines(resultText)) referenced.add(name);
          }
        }
      }
    }
  }
  return { loaded, referenced, directlyUsed };
}

/**
 * Replace ToolSearch's textual load record with Anthropic tool references.
 * Anthropic rejects tool definitions mixed with other content, so mixed
 * results remain text and their loaded schemas use the regular eager path.
 */
function injectDeferredToolReferences(
  messages: readonly Anthropic.MessageParam[],
  referencableToolNames: ReadonlySet<string>
): Anthropic.MessageParam[] {
  const toolSearchUseIds = new Set<string>();
  for (const message of messages) {
    for (const block of contentBlocks(message.content)) {
      if (block.type === 'tool_use' && block.name === toolSearchCliTool.llmId) {
        toolSearchUseIds.add(block.id);
      }
    }
  }

  return messages.map((message) => {
    if (message.role !== 'user' || typeof message.content === 'string') {
      return message;
    }

    let changed = false;
    const content: Anthropic.ContentBlockParam[] = message.content.map(
      (block) => {
        if (
          block.type !== 'tool_result' ||
          !toolSearchUseIds.has(block.tool_use_id)
        ) {
          return block;
        }

        const resultText = toolResultText(block.content);
        const loadedNames = parseToolSearchLoadedToolNames(resultText)
          .map(normalizeToolName)
          .filter((name) => referencableToolNames.has(name));
        if (
          loadedNames.length === 0 ||
          !containsOnlyLoadedToolLines(resultText)
        ) {
          return block;
        }

        changed = true;
        const referenceContent: Anthropic.ToolReferenceBlockParam[] =
          loadedNames.map((toolName) => ({
            type: 'tool_reference',
            tool_name: toolName,
          }));
        return {
          type: 'tool_result',
          tool_use_id: block.tool_use_id,
          content: referenceContent,
          ...(block.is_error !== undefined ? { is_error: block.is_error } : {}),
          ...(block.cache_control
            ? { cache_control: block.cache_control }
            : {}),
        };
      }
    );

    return changed ? { role: 'user', content } : message;
  });
}

/**
 * Build Anthropic's deferred-tool request shape for one turn.
 *
 * Callers must gate this plan on model and provider support and send the
 * mid-conversation tool-changes beta whenever it is used.
 */
export function buildMidConversationToolChangesPlan({
  catalogTools,
  deferredToolNames,
  loadedToolNames,
  messages,
}: {
  catalogTools: Anthropic.Tool[];
  deferredToolNames: readonly string[];
  /** Deferred tools the host has marked loaded for this session. */
  loadedToolNames: readonly string[];
  messages: readonly Anthropic.MessageParam[];
}): MidConversationToolChangesPlan {
  const sanitizedCatalog = sanitizeAnthropicTools(catalogTools).map((tool) => {
    const { cache_control: _cacheControl, ...toolWithoutCacheControl } = tool;
    return toolWithoutCacheControl;
  });
  const deferredSet = new Set(deferredToolNames.map(normalizeToolName));
  const { loaded, referenced, directlyUsed } = collectTranscriptToolEvidence(
    messages,
    deferredSet
  );
  const loadedSet = new Set(loadedToolNames.map(normalizeToolName));
  for (const name of loaded) loadedSet.add(name);
  for (const name of directlyUsed) loadedSet.add(name);

  const coreTools = sanitizedCatalog.filter(
    (tool) =>
      !deferredSet.has(tool.name) &&
      tool.name !== DEFERRED_TOOL_PLACEHOLDER_NAME
  );
  const loadedDeferredTools = sanitizedCatalog
    .filter(
      (tool) =>
        deferredSet.has(tool.name) &&
        loadedSet.has(tool.name) &&
        tool.name !== DEFERRED_TOOL_PLACEHOLDER_NAME
    )
    .map((tool): Anthropic.Tool =>
      referenced.has(tool.name) ? { ...tool, defer_loading: true } : tool
    );
  const placeholder: Anthropic.Tool = {
    name: DEFERRED_TOOL_PLACEHOLDER_NAME,
    description: 'This tool is a placeholder and must not be called.',
    input_schema: { type: 'object', properties: {} },
    defer_loading: true,
  };
  const referencableToolNames = new Set(
    loadedDeferredTools
      .filter((tool) => tool.defer_loading)
      .map((tool) => tool.name)
  );

  return {
    tools: [
      ...coreTools,
      ...(deferredSet.size > 0 && loadedDeferredTools.length === 0
        ? [placeholder]
        : []),
      ...loadedDeferredTools,
    ],
    messages: injectDeferredToolReferences(messages, referencableToolNames),
  };
}

/**
 * `messages` with the reminder rows {@link claudeSystemReminderIndexes} picks
 * sent as mid-conversation `system` messages. Claude accepts one only right
 * after a user turn and before the next assistant turn, so those rows move,
 * in order, behind the other reminders that follow them in their run between
 * two assistant turns. Each run is placed from its own rows
 * alone, so a run an assistant turn already answered renders the same bytes
 * on every later request, which keeps the cached prefix and the signed
 * thinking after it valid.
 *
 * `sourceMessages` are the rows `messages` was converted from, one to one;
 * any other pairing leaves `messages` as they are.
 */
export function placeHarnessRemindersAsSystemMessages(
  sourceMessages: readonly Pick<
    FactoryDroidMessage,
    'id' | 'role' | 'visibility' | 'content'
  >[],
  messages: readonly Anthropic.MessageParam[]
): Anthropic.MessageParam[] {
  if (sourceMessages.length !== messages.length) return [...messages];
  const system = claudeSystemReminderIndexes(sourceMessages);
  const result: Anthropic.MessageParam[] = [];
  let run: { message: Anthropic.MessageParam; system: boolean }[] = [];
  const flushRun = () => {
    for (const row of run) if (!row.system) result.push(row.message);
    for (const row of run) {
      if (row.system) {
        result.push({ role: 'system', content: row.message.content });
      }
    }
    run = [];
  };
  for (const [index, message] of messages.entries()) {
    if (message.role === 'assistant') {
      flushRun();
      result.push(message);
      continue;
    }
    run.push({ message, system: system.has(index) });
  }
  flushRun();
  return result;
}
