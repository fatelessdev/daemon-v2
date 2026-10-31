import { SCRIPT_TOOL_MODELS } from '@factory/common/feature-flags';
import { resolveWaitForScriptTarget } from '@factory/droid-core/tools/definitions/cli/script';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  type FactoryDroidMessage,
  type ToolResultBlock,
  type ToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import {
  TOOL_LLM_ID_SCRIPT,
  TOOL_LLM_ID_WAIT_FOR_SCRIPT,
} from '@factory/droid-sdk-core/protocol/tools';
import { readDynamicConfig } from '@factory/runtime/feature-flags';
import {
  isCustomModelID,
  resolveCustomModelCapabilityId,
} from '@factory/utils/llm';
import { findCustomModel } from '@factory/utils/models';

import { getSettingsService } from '@/services/SettingsService';
import { canonicalizeAnnouncedSet } from '@/utils/systemReminderUtils';

/**
 * `script_tool_models` decides which models use Script by default. An
 * explicit mode (exec flag or protocol) wins for any model: listed models can
 * turn Script off, and unlisted ones can turn it on while keeping their own
 * prompt and tool variants.
 */
export function resolveToolExecutionMode(params: {
  modelId: string;
  override?: ToolExecutionMode;
}): ToolExecutionMode {
  const scriptOnlyModelIds = readDynamicConfig(SCRIPT_TOOL_MODELS)?.models;
  const customModel = isCustomModelID(params.modelId)
    ? findCustomModel(params.modelId, getSettingsService().getCustomModels())
    : undefined;
  const capabilityId = customModel
    ? resolveCustomModelCapabilityId(customModel)
    : undefined;
  const listed =
    scriptOnlyModelIds?.some(
      (modelId) => modelId === params.modelId || modelId === capabilityId
    ) ?? false;
  return (
    params.override ??
    (listed ? ToolExecutionMode.ScriptOnly : ToolExecutionMode.DirectOnly)
  );
}

const TOOL_EXECUTION_MODE_TRANSITION_TEXT: Record<ToolExecutionMode, string> = {
  [ToolExecutionMode.DirectOnly]:
    'The tool setup for this session changed. Script is no longer available; call tools directly from now on. Earlier Script runs are shown as the direct tool calls they made.',
  [ToolExecutionMode.ScriptOnly]:
    'The tool setup for this session changed. Most tools are now available only inside Script; call them through Script from now on, and call the remaining top-level tools directly. Earlier direct tool calls remain in the conversation as history.',
};

export function getToolExecutionModeTransitionText(
  mode: ToolExecutionMode
): string {
  return TOOL_EXECUTION_MODE_TRANSITION_TEXT[mode];
}

/**
 * Follow-up for a turn whose direct calls to Script tools ran anyway. Names
 * are sorted so the same set always renders the same text.
 */
export function getScriptToolsCalledDirectlyText(
  toolNames: readonly string[]
): string {
  const names = canonicalizeAnnouncedSet(toolNames);
  const list = names.join(', ');
  const subject = names.length === 1 ? 'That call' : 'Those calls';
  return `You called ${list} directly. ${subject} ran this time, but in this session ${list} and every other tool outside your top-level tool list belong inside Script. Call them through Script from now on, as \`tools.<Name>(input)\`.`;
}

type ContentBlock = FactoryDroidMessage['content'][number];

interface NestedScriptCalls {
  calls: ToolUseBlock[];
}

function isVisibleToLLM(message: FactoryDroidMessage): boolean {
  return message.visibility !== MessageVisibility.UserOnly;
}

function waitForScriptTarget(
  block: ToolUseBlock,
  scriptToolUseIds: ReadonlySet<string>
): string | undefined {
  const toolCallId = (block.input as { toolCallId?: unknown }).toolCallId;
  return typeof toolCallId === 'string'
    ? resolveWaitForScriptTarget(toolCallId, scriptToolUseIds)
    : undefined;
}

/**
 * Rewrite Script runs as the direct tool calls they made, for sessions that
 * can no longer call Script. Each outer Script tool_use is replaced in place
 * by its nested calls, and its result by their results, so tool_use/result
 * adjacency is preserved. WaitForScript calls for those runs are dropped.
 * Nested calls are persisted as user-only transcript rows; the returned
 * copies are visible to the model. Input messages are never mutated.
 * `omitNestedSourceRows` drops those user-only rows, for consumers such as
 * transcript serialization that do not filter by visibility.
 */
export function projectScriptRunsAsDirectToolCalls(
  messages: readonly FactoryDroidMessage[],
  options?: { omitNestedSourceRows?: boolean }
): readonly FactoryDroidMessage[] {
  const scriptToolUseIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== MessageRole.Assistant || !isVisibleToLLM(message)) {
      continue;
    }
    for (const block of message.content) {
      if (
        block.type === MessageContentBlockType.ToolUse &&
        block.name === TOOL_LLM_ID_SCRIPT
      ) {
        scriptToolUseIds.add(block.id);
      }
    }
  }
  if (scriptToolUseIds.size === 0) return messages;

  const nestedByScript = new Map<string, NestedScriptCalls>();
  const nestedCallIds = new Set<string>();
  const droppedToolUseIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== MessageRole.Assistant) continue;
    for (const block of message.content) {
      if (block.type !== MessageContentBlockType.ToolUse) continue;
      const outerToolUseId = block.scriptExecution?.outerToolUseId;
      if (
        !isVisibleToLLM(message) &&
        outerToolUseId !== undefined &&
        scriptToolUseIds.has(outerToolUseId) &&
        !nestedCallIds.has(block.id)
      ) {
        const nested = nestedByScript.get(outerToolUseId) ?? { calls: [] };
        nested.calls.push({
          type: MessageContentBlockType.ToolUse,
          id: block.id,
          name: block.name,
          input: block.input,
        });
        nestedByScript.set(outerToolUseId, nested);
        nestedCallIds.add(block.id);
        continue;
      }
      if (
        isVisibleToLLM(message) &&
        block.name === TOOL_LLM_ID_WAIT_FOR_SCRIPT
      ) {
        const target = waitForScriptTarget(block, scriptToolUseIds);
        if (target !== undefined && scriptToolUseIds.has(target)) {
          droppedToolUseIds.add(block.id);
        }
      }
    }
  }

  const nestedResults = new Map<string, ToolResultBlock>();
  for (const message of messages) {
    if (message.role !== MessageRole.Tool || isVisibleToLLM(message)) continue;
    for (const block of message.content) {
      if (
        block.type === MessageContentBlockType.ToolResult &&
        nestedCallIds.has(block.toolUseId)
      ) {
        nestedResults.set(block.toolUseId, block);
      }
    }
  }

  const isNestedCallBlock = (block: ContentBlock) =>
    (block.type === MessageContentBlockType.ToolUse &&
      nestedCallIds.has(block.id)) ||
    (block.type === MessageContentBlockType.ToolResult &&
      nestedCallIds.has(block.toolUseId));
  const projected: FactoryDroidMessage[] = [];
  for (const message of messages) {
    if (!isVisibleToLLM(message)) {
      if (
        !options?.omitNestedSourceRows ||
        message.content.length === 0 ||
        !message.content.every(isNestedCallBlock)
      ) {
        projected.push(message);
      }
      continue;
    }
    if (message.role === MessageRole.Assistant) {
      if (
        !message.content.some(
          (block) =>
            block.type === MessageContentBlockType.ToolUse &&
            (scriptToolUseIds.has(block.id) || droppedToolUseIds.has(block.id))
        )
      ) {
        projected.push(message);
        continue;
      }
      projected.push({
        ...message,
        content: message.content.flatMap<ContentBlock>((block) => {
          if (block.type !== MessageContentBlockType.ToolUse) return [block];
          if (droppedToolUseIds.has(block.id)) return [];
          if (!scriptToolUseIds.has(block.id)) return [block];
          return nestedByScript.get(block.id)?.calls ?? [];
        }),
      });
      continue;
    }
    if (message.role === MessageRole.Tool) {
      if (
        !message.content.some(
          (block) =>
            block.type === MessageContentBlockType.ToolResult &&
            (scriptToolUseIds.has(block.toolUseId) ||
              droppedToolUseIds.has(block.toolUseId))
        )
      ) {
        projected.push(message);
        continue;
      }
      const content = message.content.flatMap<ContentBlock>((block) => {
        if (block.type !== MessageContentBlockType.ToolResult) return [block];
        if (droppedToolUseIds.has(block.toolUseId)) return [];
        if (!scriptToolUseIds.has(block.toolUseId)) return [block];
        return (nestedByScript.get(block.toolUseId)?.calls ?? []).flatMap(
          (call) => {
            const result = nestedResults.get(call.id);
            return result ? [result] : [];
          }
        );
      });
      if (content.length > 0) projected.push({ ...message, content });
      continue;
    }
    projected.push(message);
  }
  return projected;
}
