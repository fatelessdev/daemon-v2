/**
 * Anthropic mid-conversation request shaping.
 *
 * Tool changes (beta `mid-conversation-tool-changes-2026-07-01`): requests
 * start with one deferred placeholder instead of the deferred catalog. Once
 * a schema is loaded, it replaces the placeholder in later tool arrays and a
 * ToolSearch result references it. Provider-specific references are derived
 * from the durable text transcript and are never persisted.
 */

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { MessageRole } from '@factory/droid-sdk-core/protocol/sessionV2';
import { isAnthropicReasoningEffort } from '@factory/utils/llm/providers/anthropic';
import { toolResultText } from '@factory/utils/messages';

import {
  parseToolSearchLoadedToolNames,
  toolSearchCliTool,
} from '../../../tools/definitions/cli/toolSearchCli';
import {
  ANTHROPIC_TOOL_NAME_MAX_LENGTH,
  DEFERRED_TOOL_PLACEHOLDER_NAME,
} from '../../client/constants';
import { sanitizeAnthropicTools } from '../../client/converters';
import { sanitizeToolNameForProvider } from '../../client/tool-call-ids';

import type {
  AnthropicMessageParamWithSystem,
  MidConversationToolChangesPlan,
} from './types';
import type Anthropic from '@anthropic-ai/sdk';
import type { FactoryDroidMessageWithCaching } from '@factory/droid-sdk-core/protocol/sessionV2';
import type { AnthropicReasoningEffort } from '@factory/utils/llm/types';

export function buildMidConversationEffortPlan({
  sourceMessages,
  messages,
  modelId,
  currentReasoningEffort,
}: {
  sourceMessages: readonly FactoryDroidMessageWithCaching[];
  messages: readonly AnthropicMessageParamWithSystem[];
  modelId: string;
  currentReasoningEffort: ReasoningEffort;
}):
  | {
      baseReasoningEffort: ReasoningEffort;
      messages: AnthropicMessageParamWithSystem[];
    }
  | undefined {
  if (!isAnthropicReasoningEffort(currentReasoningEffort)) {
    return undefined;
  }

  let firstAssistantIndex: number | undefined;
  let nextEffort = currentReasoningEffort;
  let hasEffortTransition = false;
  const effortByMessageIndex: Array<AnthropicReasoningEffort | undefined> = [];
  for (let index = sourceMessages.length - 1; index >= 0; index -= 1) {
    const sourceMessage = sourceMessages[index]!;
    if (sourceMessage.role === MessageRole.Assistant) {
      if (sourceMessage.modelId !== modelId) {
        if (firstAssistantIndex === undefined) return undefined;
        break;
      }
      if (!isAnthropicReasoningEffort(sourceMessage.reasoningEffort)) {
        return undefined;
      }
      firstAssistantIndex = index;
      hasEffortTransition ||= sourceMessage.reasoningEffort !== nextEffort;
      nextEffort = sourceMessage.reasoningEffort;
    } else {
      effortByMessageIndex[index] = nextEffort;
    }
  }

  if (firstAssistantIndex === undefined || !hasEffortTransition) {
    return undefined;
  }

  const baseReasoningEffort = nextEffort;
  let activeEffort = baseReasoningEffort;
  const output: AnthropicMessageParamWithSystem[] = [];
  let hasChanges = false;
  let sourceIndex = 0;
  for (const message of messages) {
    if (message.role === 'system') {
      output.push(message);
      continue;
    }
    const sourceMessage = sourceMessages[sourceIndex];
    if (!sourceMessage) return undefined;
    const targetEffort = effortByMessageIndex[sourceIndex];
    if (
      sourceIndex > firstAssistantIndex &&
      targetEffort &&
      targetEffort !== activeEffort
    ) {
      output.push({
        role: 'system',
        content: [],
        output_config: { effort: targetEffort },
      });
      activeEffort = targetEffort;
      hasChanges = true;
    }
    output.push(message);
    sourceIndex += 1;
  }

  return hasChanges && sourceIndex === sourceMessages.length
    ? { baseReasoningEffort, messages: output }
    : undefined;
}

function normalizeToolName(name: string): string {
  return sanitizeToolNameForProvider(name, ANTHROPIC_TOOL_NAME_MAX_LENGTH);
}

function contentBlocks(
  content: AnthropicMessageParamWithSystem['content']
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
  messages: readonly AnthropicMessageParamWithSystem[],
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
  messages: readonly AnthropicMessageParamWithSystem[],
  referencableToolNames: ReadonlySet<string>
): AnthropicMessageParamWithSystem[] {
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
  messages: readonly AnthropicMessageParamWithSystem[];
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
