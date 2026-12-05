import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { z } from 'zod';

import {
  ApiProvider,
  ChatCompletionReasoningField,
  ModelProvider,
  OpenAIPhase,
  type ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  Base64PDFSource,
  type ContentBlock,
  DocumentBlock,
  DocumentSourceType,
  FactoryDroidMessage,
  FactoryDroidMessageWithCaching,
  ImageBlock,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  TextBlock,
  type ThinkingBlock,
  type ToolResultBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  TOOL_LLM_ID_APPLY_PATCH,
  TOOL_LLM_ID_SCRIPT,
} from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { isRecord } from '@factory/utils/json';
import {
  findClosestModelId,
  getModel,
  resolveByokModelProfile,
  resolveCustomModelCapabilityId,
  resolveModelCapabilities,
  supportsResponsesCustomTools,
} from '@factory/utils/llm';
import { mapToOpenAIEffort } from '@factory/utils/llm/providers/reasoning';
import {
  isHiddenSystemMessage,
  toolResultText,
  withoutNul,
} from '@factory/utils/messages';
import {
  HARNESS_AUTHORED_REMINDER_MESSAGE_ID_PREFIX,
  SYSTEM_REMINDER_MESSAGE_ID_PREFIX,
} from '@factory/utils/session';

import {
  parseToolSearchLoadedToolNames,
  readCliTool,
  readCliSchema,
  toolSearchCliTool,
} from '../../tools/definitions/cli';
import { convertJsonSchemaToGeminiSchema } from '../provider/google/convert-schema';
import {
  getApplyPatchInputFromParameters,
  getOpenAIApplyPatchCustomToolDescription,
  getOpenAIApplyPatchCustomToolFormat,
  isApplyPatchToolName,
  normalizeApplyPatchToolName,
} from '../provider/openai/apply-patch-interop';
import {
  buildOpenAIAdditionalTools,
  buildOpenAIClientToolSearchCall,
  buildOpenAIClientToolSearchOutput,
} from '../provider/openai/client-tool-search';
import {
  sanitizeJsonSchemaForLLM,
  toStrictJsonSchemaForLLM,
} from '../provider/sanitize-json-schema';
import {
  ANTHROPIC_TOOL_NAME_MAX_LENGTH,
  DEFERRED_TOOL_PLACEHOLDER_NAME,
  PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH,
} from './constants';
import { ProviderRoute } from './enums';
import {
  getOpenAIReasoningReplayItem,
  replayableReasoningDetails,
} from './openai-reasoning';
import { toOpenAICallId, sanitizeToolNameForProvider } from './tool-call-ids';

import type { RequestDiagnostics } from '../../streaming/metrics/types';
import type {
  ChatCompletionConvertOptions,
  ExtendedChatCompletionAssistantMessage,
  ExtendedChatCompletionToolMessage,
  ThinkingNormalizationContext,
} from './types';
import type { Tool as ConverseTool } from '@aws-sdk/client-bedrock-runtime';
import type { CustomModel } from '@factory/common/settings';
import type { ChatCompletionRequestConfig } from '@factory/utils/llm';
import type { Content, FunctionDeclaration, Part } from '@google/genai';
import type { DocumentType } from '@smithy/types';

/**
 * Apply the active route's reasoning dialect without mutating canonical
 * messages, which may be reused by a retry on a different provider.
 */
function isExtendedChatCompletionAssistantMessage(
  message: OpenAI.Chat.ChatCompletionMessageParam
): message is ExtendedChatCompletionAssistantMessage {
  return (
    message.role === 'assistant' &&
    (!('reasoning' in message) ||
      message.reasoning === undefined ||
      typeof message.reasoning === 'string') &&
    (!('reasoning_content' in message) ||
      message.reasoning_content === undefined ||
      typeof message.reasoning_content === 'string')
  );
}

export function prepareChatCompletionsMessages({
  messages,
  apiProvider,
  requestConfig,
}: {
  messages: OpenAI.Chat.ChatCompletionMessageParam[];
  apiProvider?: ApiProvider;
  requestConfig?: ChatCompletionRequestConfig;
}) {
  const typedReplay =
    apiProvider === ApiProvider.MISTRAL &&
    requestConfig?.reasoningReplayFormat === 'mistral-content-parts';
  const systemFirst = requestConfig?.systemMessageOnlyAtBeginning;
  if (!typedReplay && !systemFirst) return messages;
  return messages.map((message, index) => {
    // Keep reminders chronological without changing the cached system prefix.
    if (systemFirst && index > 0 && message.role === 'system') {
      const content =
        typeof message.content === 'string'
          ? message.content
          : message.content.map((part) => part.text).join('\n');
      const trimmedContent = content.trim();
      const alreadyFramed =
        trimmedContent.startsWith('<system-reminder>') &&
        trimmedContent.endsWith('</system-reminder>');
      return {
        ...message,
        role: 'user' as const,
        content: alreadyFramed
          ? content
          : `<system-reminder>\n${content}\n</system-reminder>`,
      };
    }
    if (!typedReplay || !isExtendedChatCompletionAssistantMessage(message)) {
      return message;
    }
    const {
      reasoning,
      reasoning_content: reasoningContent,
      ...assistant
    } = message;
    const thinking = reasoningContent || reasoning;
    if (!thinking) return message;
    const content =
      typeof assistant.content === 'string'
        ? assistant.content
          ? [{ type: 'text' as const, text: assistant.content }]
          : []
        : (assistant.content ?? []);
    return {
      ...assistant,
      content: [
        {
          type: 'thinking' as const,
          thinking: [{ type: 'text' as const, text: thinking }],
        },
        ...content,
      ],
    };
  });
}

interface OpenAIResponsesConversionOptions {
  apiProvider?: ApiProvider;
  currentProvider?: ModelProvider;
  isCustomModel?: boolean;
  clientToolSearch?: {
    deferredToolsByName: ReadonlyMap<string, OpenAI.Responses.FunctionTool>;
    loadedToolNames: readonly string[];
  };
  /**
   * In-band effort changes keyed by source message index, emitted as
   * `configuration_update` items before that message's items.
   */
  effortChanges?: ReadonlyMap<number, ReasoningEffort>;
  /**
   * Send the reminder rows the harness wrote in full (see
   * {@link harnessAuthoredReminderTexts}) as developer messages.
   */
  developerRoleSystemReminders?: boolean;
}

/**
 * The texts of a history row that is a reminder whose every byte the harness
 * wrote, which a provider with a developer or mid-conversation system role
 * may receive in that role, or undefined for any other row. Producers opt in by filing such rows under
 * {@link HARNESS_AUTHORED_REMINDER_MESSAGE_ID_PREFIX}, which client ingress
 * refuses. Other rows under the reminder prefix can relay text the harness
 * did not write, such as an IDE selection or hook output, and a row's
 * LLM-only visibility or the `<system-reminder>` tags in its text can come
 * from a client, a pasted document or an integration, so none of those
 * promotes a row. Rows holding anything but text keep the user role, which
 * is the only role that carries media.
 */
function harnessAuthoredReminderTexts(
  message: Pick<FactoryDroidMessage, 'id' | 'role' | 'visibility' | 'content'>
): string[] | undefined {
  if (
    message.role !== MessageRole.User ||
    message.visibility !== MessageVisibility.LLMOnly ||
    typeof message.id !== 'string' ||
    !message.id.startsWith(HARNESS_AUTHORED_REMINDER_MESSAGE_ID_PREFIX)
  ) {
    return undefined;
  }
  // Older transcripts can hold a bare string instead of blocks.
  const stored: unknown = message.content;
  if (typeof stored === 'string') {
    return stored.length > 0 ? [stored] : undefined;
  }
  if (!Array.isArray(stored) || message.content.length === 0) return undefined;
  const texts: string[] = [];
  for (const block of message.content) {
    if (block.type !== MessageContentBlockType.Text) return undefined;
    texts.push(block.text);
  }
  return texts;
}

/**
 * Whether a reminder may go out behind `message` on a Claude route: another
 * reminder row, which the reminder does not refer to. Any other row, such as
 * a prompt, holds the reminders before it in place.
 */
function claudeReminderMayFollow(
  message: Pick<FactoryDroidMessage, 'id' | 'role' | 'visibility'>
): boolean {
  return (
    message.role === MessageRole.User &&
    message.visibility === MessageVisibility.LLMOnly &&
    typeof message.id === 'string' &&
    message.id.startsWith(SYSTEM_REMINDER_MESSAGE_ID_PREFIX)
  );
}

/**
 * Indexes of the rows in `messages` that a Claude route sending
 * mid-conversation system messages sends in the `system` role. Claude
 * accepts a system message only between a user turn and the next assistant
 * turn, so such a row goes out behind the rows after it in its run. A
 * harness-authored reminder row (see {@link harnessAuthoredReminderTexts})
 * qualifies only when nothing but other reminders follow it in its run:
 * behind a prompt it would read as being about that prompt, as an interrupt
 * notice would, so it keeps its place in the user role. In a run
 * holding nothing else, the first row stays the user turn the rest follow.
 * Each run is decided from its own rows alone.
 */
export function claudeSystemReminderIndexes(
  messages: readonly Pick<
    FactoryDroidMessage,
    'id' | 'role' | 'visibility' | 'content'
  >[]
): Set<number> {
  const indexes = new Set<number>();
  let runLength = 0;
  // The run's harness-authored rows that only other reminders follow so far.
  let movable: number[] = [];
  const closeRun = () => {
    const userTurnNeeded = movable.length === runLength;
    for (const [position, index] of movable.entries()) {
      if (!(userTurnNeeded && position === 0)) indexes.add(index);
    }
    runLength = 0;
    movable = [];
  };
  for (const [index, message] of messages.entries()) {
    if (message.role === MessageRole.Assistant) {
      closeRun();
      continue;
    }
    runLength += 1;
    if (harnessAuthoredReminderTexts(message) !== undefined) {
      movable.push(index);
    } else if (!claudeReminderMayFollow(message)) {
      movable = [];
    }
  }
  closeRun();
  return indexes;
}

function isScriptToolName(name: string): boolean {
  return name === TOOL_LLM_ID_SCRIPT;
}

/**
 * Only OpenAI's own API is known to accept a strict function schema that
 * carries `exclusiveMinimum`; BYOK endpoints and the Responses-compatible
 * providers are unverified, so they get the ordinary function shape.
 */
function isStrictOpenAIToolSearchTarget(
  options: Pick<
    OpenAIResponsesConversionOptions,
    'apiProvider' | 'isCustomModel'
  >
): boolean {
  return (
    options.isCustomModel !== true &&
    (options.apiProvider === undefined ||
      options.apiProvider === ApiProvider.OPENAI)
  );
}

/**
 * Whether a tool rides the Responses custom-tool wire for this provider:
 * the freeform tools do wherever the provider accepts custom tools.
 */
export function isOpenAICustomToolName(
  name: string | undefined,
  apiProvider: ApiProvider | string | undefined
): boolean {
  return (
    typeof name === 'string' &&
    (isApplyPatchToolName(name) || isScriptToolName(name)) &&
    supportsResponsesCustomTools(apiProvider)
  );
}

/**
 * The text a Script call was made with, stored as `script` on every wire and
 * replayed byte for byte, so a failed call stays readable next to its error.
 * An object that stored anything else replays as the JSON the function
 * wires send for it, so nothing persisted disappears from the model's view.
 */
function getScriptHistoryText(input: Record<string, unknown>): string {
  const { script, ...rest } = input;
  return typeof script === 'string' && Object.keys(rest).length === 0
    ? script
    : JSON.stringify(input);
}

/**
 * Type guard for ContentBlock that may be a DocumentBlock.
 * Needed because TS discriminated union narrowing exhausts the type after
 * checking text/image/thinking/etc branches, leaving `never` even though
 * DocumentBlock is a valid member of the union.
 */
function isContentBlockDocument(block: ContentBlock): block is DocumentBlock {
  return block.type === MessageContentBlockType.Document;
}

/**
 * Converts a DocumentBlock to text content for LLM consumption.
 * PDFs use parsedData, text files use data.
 */
export function convertDocumentBlockToText(block: DocumentBlock): string {
  const fileContent =
    block.source.mediaType === 'application/pdf'
      ? block.source.parsedData
      : block.source.data;
  const filename = block.source.name ?? 'unknown';
  return fileContent
    ? `<attached-file name="${filename}" type="${block.source.mediaType}">\n${fileContent}\n</attached-file>`
    : `<attached-file name="${filename}" type="${block.source.mediaType}">[File content unavailable]</attached-file>`;
}

/**
 * Checks if a DocumentBlock is a PDF with base64 data available for native provider support.
 * When true, `block.source` is the Base64PDFSource variant with `data`, `name`, and `path` fields.
 */
function isPdfDocumentWithData(
  block: DocumentBlock
): block is DocumentBlock & { source: Base64PDFSource } {
  return (
    block.source.type === DocumentSourceType.Base64 &&
    block.source.mediaType === 'application/pdf' &&
    !!block.source.data
  );
}

const REQUIRED_BUDGET = 64 * 1024;

/**
 * Sanitize Anthropic tools by:
 * - inferring missing `type` fields in MCP tool schemas (Anthropic requires
 *   `type` on `input_schema` but is permissive about other keywords),
 * - sanitizing tool names to Anthropic's provider-safe shape,
 * - flattening a top-level `oneOf`/`anyOf`/`allOf`, which Anthropic rejects.
 */
export function sanitizeAnthropicTools(
  tools: Anthropic.Tool[],
  context?: {
    depth: number;
    work: { remaining: number };
    schemaMemo: WeakMap<object, unknown>;
    mapMemo: WeakMap<object, unknown>;
    resolveRefs: boolean;
    copiedTargets: WeakSet<object>;
    refSizes: WeakMap<object, number>;
  }
): Anthropic.Tool[] {
  return tools.map((tool) => {
    const sanitizedName = sanitizeToolNameForProvider(
      tool.name,
      ANTHROPIC_TOOL_NAME_MAX_LENGTH
    );
    const schema = tool.input_schema;
    const needsTypeInference =
      !schema.type && Boolean(schema.properties as unknown);
    const unions = [schema.oneOf, schema.anyOf, schema.allOf].filter(
      (union) => union !== undefined
    );
    if (sanitizedName === tool.name && !needsTypeInference && !unions.length) {
      return tool;
    }
    const expansion: NonNullable<typeof context> = context ?? {
      depth: 0,
      work: { remaining: 2048 },
      schemaMemo: new WeakMap(),
      mapMemo: new WeakMap(),
      resolveRefs: true,
      copiedTargets: new WeakSet(),
      refSizes: new WeakMap(),
    };
    // Removed union paths cannot be referenced in the flattened schema.
    const dropRemovedRefs = (
      value: unknown,
      schemaMap = false,
      depth = 0,
      scoped = false
    ): unknown => {
      if (!value || typeof value !== 'object') return value;
      if (!scoped && !schemaMap && depth > 0 && isRecord(value) && value.$id)
        return value;
      const memo = schemaMap ? expansion.mapMemo : expansion.schemaMemo;
      const cached = scoped ? undefined : memo.get(value);
      if (cached !== undefined) return cached;
      if (depth >= 32 || expansion.work.remaining-- <= 0)
        return Array.isArray(value)
          ? value.map((item) => (item && typeof item === 'object' ? {} : item))
          : schemaMap
            ? Object.fromEntries(Object.keys(value).map((key) => [key, {}]))
            : {};
      const removed = scoped ? /.*/ : /^#\/(oneOf|anyOf|allOf)(\/|$)/;
      const result = Array.isArray(value)
        ? value.map((child) => dropRemovedRefs(child, false, depth + 1, scoped))
        : Object.fromEntries(
            Object.entries(value)
              .filter(
                ([key, child]) =>
                  key !== '$ref' ||
                  typeof child !== 'string' ||
                  !removed.test(child)
              )
              .map(([key, child]) => [
                key,
                !schemaMap &&
                ['const', 'enum', 'default', 'examples'].includes(key)
                  ? child
                  : dropRemovedRefs(
                      child,
                      !schemaMap &&
                        [
                          'properties',
                          'patternProperties',
                          '$defs',
                          'definitions',
                          'dependentSchemas',
                          'dependencies',
                        ].includes(key),
                      depth + 1,
                      scoped
                    ),
              ])
          );
      if (scoped) return result;
      memo.set(value, result);
      memo.set(result, result);
      if (expansion.copiedTargets.has(value))
        expansion.copiedTargets.add(result);
      return result;
    };
    const cleaned = unions.length ? dropRemovedRefs(schema) : schema;
    const { oneOf, anyOf, allOf, ...flat } = isRecord(cleaned)
      ? cleaned
      : schema;
    const branchesOf = (union: unknown) =>
      (Array.isArray(union) ? union : []).map((branch) => {
        if (expansion.depth >= 32 || expansion.work.remaining <= 0)
          return branch;
        // Resolve original branches, never references inside a copied target.
        const [, table = '', name = ''] =
          /^#\/(\$defs|definitions)\/([^/~]+)$/.exec(branch?.$ref) ?? [];
        const canResolve =
          expansion.resolveRefs &&
          !expansion.copiedTargets.has(branch) &&
          !branch?.$id &&
          !branch?.$defs;
        const defs = canResolve
          ? (flat[table] as Record<string, unknown> | undefined)
          : undefined;
        const resolved = name && defs?.[name];
        let merged = branch;
        if (isRecord(resolved)) {
          const size =
            expansion.refSizes.get(resolved) ??
            new TextEncoder().encode(JSON.stringify(resolved)).byteLength;
          expansion.refSizes.set(resolved, size);
          const target = size > 64 * 1024 ? {} : { ...resolved };
          expansion.copiedTargets.add(target);
          const { $ref: _ref, ...siblings } = branch;
          merged = Object.keys(siblings).length
            ? { allOf: [target, siblings] }
            : target;
        }
        const scoped = [branch, resolved].some((b) => b?.$id || b?.$defs);
        if (scoped) merged = dropRemovedRefs(merged, false, 0, true);
        if (
          !merged ||
          ![merged.oneOf, merged.anyOf, merged.allOf].some(
            (composition) => composition !== undefined
          )
        )
          return merged;
        const resolveRefs = canResolve && !expansion.copiedTargets.has(merged);
        return sanitizeAnthropicTools(
          [
            {
              ...tool,
              input_schema: {
                ...merged,
                $defs: flat.$defs,
                definitions: flat.definitions,
              },
            },
          ],
          { ...expansion, depth: expansion.depth + 1, resolveRefs }
        )[0]?.input_schema;
      });
    const [one = [], any = [], all = []] = [oneOf, anyOf, allOf].map(
      branchesOf
    );
    const collected: Record<
      string,
      Map<string, Map<string, unknown>>
    > = Object.create(null);
    // Keep branch-local type hints; absent-property alternatives are not widened.
    for (const [keyword, branches] of Object.entries({
      oneOf: one,
      anyOf: any,
      allOf: all,
    })) {
      for (const branch of branches) {
        for (const [key, def] of Object.entries(branch?.properties ?? {})) {
          const groups =
            collected[key] ?? new Map<string, Map<string, unknown>>();
          collected[key] = groups;
          const defs = groups.get(keyword) ?? new Map<string, unknown>();
          defs.set(JSON.stringify(def), def);
          groups.set(keyword, defs);
        }
      }
    }
    const required = new Set([
      ...(Array.isArray(flat.required) ? flat.required : []),
      ...all.flatMap((branch) => branch?.required ?? []),
      ...[one, any].flatMap((branches) => {
        const limit = REQUIRED_BUDGET / branches.length;
        if (branches.some((b) => b?.required?.length > limit)) return [];
        const sets = branches.map((b) => new Set<string>(b?.required));
        return [...(sets[0] ?? [])].filter((k) => sets.every((s) => s.has(k)));
      }),
    ]);
    return {
      ...tool,
      name: sanitizedName,
      input_schema: unions.length
        ? {
            ...flat,
            type: 'object' as const,
            properties: {
              ...Object.fromEntries(
                Object.entries(collected).map(([key, groups]) => {
                  const distinct = [...groups].flatMap(([keyword, defs]) => {
                    const choices = [...defs.values()];
                    return keyword !== 'allOf' && choices.length > 1
                      ? [{ anyOf: choices }]
                      : choices;
                  });
                  return [
                    key,
                    distinct.length > 1 ? { allOf: distinct } : distinct[0],
                  ];
                })
              ),
              ...(flat.properties as Record<string, unknown> | undefined),
            },
            ...(required.size ? { required: [...required] } : {}),
          }
        : needsTypeInference
          ? { ...schema, type: 'object' as const }
          : schema,
    };
  });
}

/**
 * Enable Anthropic fine-grained tool streaming on every tool except the
 * deferred-tool placeholder by setting `eager_input_streaming: true`.
 * Callers gate this via the ToolField capability of
 * `supportsEagerInputStreaming`, which owns the provider list.
 */
export function applyEagerInputStreaming(
  tools: Anthropic.Tool[]
): Anthropic.Tool[] {
  return tools.map((tool): Anthropic.Tool =>
    tool.name === DEFERRED_TOOL_PLACEHOLDER_NAME
      ? tool
      : { ...tool, eager_input_streaming: true }
  );
}

/**
 * Converts Anthropic tools to OpenAI Chat Completions format
 */
export function convertAnthropicToOpenAIChatTools(
  anthropicTools: Anthropic.Tool[],
  requestConfig?: ChatCompletionRequestConfig
): OpenAI.Chat.ChatCompletionTool[] {
  const restricted = requestConfig?.restrictedToolSchemas;
  return anthropicTools.map((tool) => {
    const parameters = sanitizeJsonSchemaForLLM(tool.input_schema, {
      restricted,
    }) as Record<string, unknown> | undefined;
    return {
      type: 'function' as const,
      function: {
        name: sanitizeToolNameForProvider(
          tool.name,
          PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH
        ),
        description: tool.description || '',
        // Stripping a root `$ref` can leave no `type`; function
        // parameters must stay an object schema.
        parameters: restricted ? { type: 'object', ...parameters } : parameters,
      },
    };
  });
}

/**
 * Converts Anthropic tools (the shape the tool registry emits) to the AWS
 * Bedrock Converse `toolConfig.tools` shape.
 *
 * This is an isolated schema adapter — the registry emits the Anthropic
 * tool shape once and each provider path adapts it (see
 * {@link convertAnthropicToOpenAIChatTools} for the OpenAI precedent). It
 * does NOT imply any Anthropic message-pipeline dependency for Converse.
 */
export function convertAnthropicToConverseTools(
  anthropicTools: Anthropic.Tool[]
): ConverseTool[] {
  return anthropicTools.map(
    (tool) =>
      ({
        toolSpec: {
          name: sanitizeToolNameForProvider(
            tool.name,
            PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH
          ),
          description: tool.description || '',
          inputSchema: {
            json: (sanitizeJsonSchemaForLLM(tool.input_schema) ?? {
              type: 'object',
            }) as DocumentType,
          },
        },
      }) as ConverseTool
  );
}

/**
 * Converts Anthropic tools to OpenAI format
 *
 * This is a short-term solution for converting tools types between model providers.
 * In the future, we'll use a generic tool type to avoid converting from one model
 * provider type to another.
 */
export function convertAnthropicToOpenAITools(
  anthropicTools: Anthropic.Tool[],
  options: OpenAIResponsesConversionOptions = {}
): OpenAI.Responses.Tool[] {
  const customTools = supportsResponsesCustomTools(options.apiProvider);
  return anthropicTools.map((tool) => {
    if (isApplyPatchToolName(tool.name)) {
      if (!customTools) {
        return {
          type: 'function',
          name: TOOL_LLM_ID_APPLY_PATCH,
          description: getOpenAIApplyPatchCustomToolDescription(),
          parameters: {
            type: 'object',
            properties: {
              input: {
                type: 'string',
                description: 'Patch text in the ApplyPatch Lark grammar.',
              },
            },
            required: ['input'],
            additionalProperties: false,
          },
          strict: false,
        } as OpenAI.Responses.Tool;
      }

      return {
        type: 'custom',
        name: TOOL_LLM_ID_APPLY_PATCH,
        description: getOpenAIApplyPatchCustomToolDescription(),
        format: getOpenAIApplyPatchCustomToolFormat(),
      } as OpenAI.Responses.Tool;
    }

    if (isScriptToolName(tool.name) && customTools) {
      return {
        type: 'custom',
        name: TOOL_LLM_ID_SCRIPT,
        description: tool.description || '',
      } satisfies OpenAI.Responses.Tool;
    }

    // ToolSearch is the one function whose schema is strict-ready (its only
    // optional field is nullable), and the provider then enforces the
    // required `query` instead of accepting an empty or garbled object.
    const strict =
      tool.name === toolSearchCliTool.llmId &&
      isStrictOpenAIToolSearchTarget(options);
    const parameters = sanitizeJsonSchemaForLLM(tool.input_schema);
    return {
      type: 'function',
      name: sanitizeToolNameForProvider(
        tool.name,
        PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH
      ),
      description: tool.description || '',
      parameters: (strict
        ? toStrictJsonSchemaForLLM(parameters)
        : parameters) as Record<string, unknown> | null,
      strict,
    };
  });
}

function isOpenAIReasoningInputItem(item: unknown): boolean {
  return (
    item !== null &&
    typeof item === 'object' &&
    'type' in item &&
    item.type === 'reasoning'
  );
}

/**
 * Creates an OpenAI assistant message with optional message ID.
 * When no valid msg_ ID is available (e.g. replaying Claude sessions),
 * a synthetic one is generated to match what OpenAI models expect.
 */
function createOpenAIAssistantMessage(
  text: string,
  nextSyntheticMsgId: () => string,
  openaiMessageId?: string,
  openaiPhase?: OpenAIPhase | null
): OpenAI.Responses.ResponseOutputMessage {
  // Always include an OpenAI message ID. When replaying cross-provider sessions
  // (e.g. Claude → OpenAI), the original messages lack msg_ IDs.  OpenAI models
  // expect every prior assistant message to carry one, so we synthesise one to
  // keep the conversation history consistent with what the model sees in production.
  const id =
    openaiMessageId && openaiMessageId.startsWith('msg_')
      ? openaiMessageId
      : nextSyntheticMsgId();

  return {
    type: 'message',
    id,
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
    // Skip null — older persisted sessions may have openaiPhase: null which
    // would serialize as phase: null and bypass the backfill loop.
    phase: openaiPhase ?? undefined,
  };
}

function collectDeferredToolTranscriptEvidence(
  messages: readonly FactoryDroidMessage[]
) {
  const toolSearchUseIds = new Set<string>();
  const loadedNamesByUseId = new Map<string, readonly string[]>();
  const directlyUsedToolNames = new Set<string>();

  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.ToolUse) {
        if (block.name === toolSearchCliTool.llmId) {
          toolSearchUseIds.add(block.id);
        } else {
          directlyUsedToolNames.add(block.name);
        }
      } else if (
        block.type === MessageContentBlockType.ToolResult &&
        toolSearchUseIds.has(block.toolUseId)
      ) {
        loadedNamesByUseId.set(
          block.toolUseId,
          parseToolSearchLoadedToolNames(toolResultText(block.content))
        );
      }
    }
  }

  return { loadedNamesByUseId, directlyUsedToolNames };
}

/**
 * Convert Anthropic messages to OpenAI Responses format
 *
 * This is a short-term solution for converting message types between model providers.
 * In the future, we'll consolidate messages to use FactoryMessage type to avoid
 * conversions from one model provider to another.
 */
export async function convertDroidToOpenAIMessages(
  messages: FactoryDroidMessage[],
  options: OpenAIResponsesConversionOptions = {}
): Promise<OpenAI.Responses.ResponseInputItem[]> {
  const result: OpenAI.Responses.ResponseInputItem[] = [];
  const shouldReplayOpenAIEncryptedReasoning =
    options.currentProvider === undefined ||
    options.currentProvider === ModelProvider.OPENAI;

  // Synthetic msg_ IDs are minted per conversion (reset to 0 each call) so the
  // same append-only history serializes to identical IDs on every request. A
  // process-global counter would re-number prior assistant messages each turn,
  // mutating their metadata and breaking the OpenAI prompt-cache prefix.
  let syntheticMsgCounter = 0;
  const nextSyntheticMsgId = () => `msg_synth_${syntheticMsgCounter++}`;

  // Track Read tool calls to provide file path context for images
  const readToolFilePaths = new Map<string, string>();

  const callIdToToolName = new Map<string, string>();
  const transcriptToolEvidence = options.clientToolSearch
    ? collectDeferredToolTranscriptEvidence(messages)
    : {
        loadedNamesByUseId: new Map<string, readonly string[]>(),
        directlyUsedToolNames: new Set<string>(),
      };
  const transcriptLoadedToolNames = new Set(
    [...transcriptToolEvidence.loadedNamesByUseId.values()]
      .flat()
      .filter((name) => options.clientToolSearch?.deferredToolsByName.has(name))
  );
  const loadedToolNames = options.clientToolSearch
    ? [
        ...new Set([
          ...options.clientToolSearch.loadedToolNames,
          ...[...transcriptToolEvidence.directlyUsedToolNames].filter((name) =>
            options.clientToolSearch?.deferredToolsByName.has(name)
          ),
        ]),
      ]
    : [];

  for (const [index, message] of messages.entries()) {
    const effortChange = options.effortChanges?.get(index);
    if (effortChange) {
      result.push({
        type: 'configuration_update',
        reasoning: { effort: mapToOpenAIEffort(effortChange) },
      });
    }

    // Every reasoning item of a response is stored as a thinking block at its
    // output position and replayed there (see the assistant branch below).
    // The single top-level legacy item only covers sessions written before
    // that, and is skipped when a thinking block already carries it.
    const replayedReasoningIds = new Set<string>();
    let lastReplayedReasoningBlock: ContentBlock | undefined;
    if (
      shouldReplayOpenAIEncryptedReasoning &&
      message.role === 'assistant' &&
      Array.isArray(message.content)
    ) {
      for (const block of message.content) {
        if (block.type !== MessageContentBlockType.Thinking) continue;
        const reasoningItem = getOpenAIReasoningReplayItem(block);
        if (!reasoningItem) continue;
        replayedReasoningIds.add(reasoningItem.id);
        lastReplayedReasoningBlock = block;
      }
    }
    const legacyReasoningItem =
      shouldReplayOpenAIEncryptedReasoning &&
      message.openaiEncryptedContent &&
      message.openaiReasoningId &&
      !replayedReasoningIds.has(message.openaiReasoningId)
        ? ({
            type: 'reasoning' as const,
            encrypted_content: message.openaiEncryptedContent,
            // Summary is required by the API - use empty array if not available
            summary: message.openaiReasoningSummary
              ? [
                  {
                    type: 'summary_text' as const,
                    text: message.openaiReasoningSummary,
                  },
                ]
              : [],
          } as OpenAI.Responses.ResponseInputItem)
        : undefined;
    // The legacy item is the response's last reasoning item, so when earlier
    // items are stored as thinking blocks it is emitted right after them
    // (assistant branch below) to keep their order.
    if (legacyReasoningItem && !lastReplayedReasoningBlock) {
      result.push(legacyReasoningItem);
    }

    const developerReminderTexts = options.developerRoleSystemReminders
      ? harnessAuthoredReminderTexts(message)
      : undefined;
    if (developerReminderTexts) {
      result.push({
        role: 'developer',
        content: developerReminderTexts.map((text) => ({
          type: 'input_text' as const,
          text,
        })),
      });
      continue;
    }

    // Handle string content early to keep block types clean
    if (typeof message.content === 'string') {
      if (message.role === 'user' || message.role === 'system') {
        result.push({
          role: message.role,
          content: [{ type: 'input_text' as const, text: message.content }],
        });
      } else if (message.role === 'assistant') {
        result.push(
          createOpenAIAssistantMessage(
            message.content,
            nextSyntheticMsgId,
            message.openaiMessageId,
            message.openaiPhase
          )
        );
      }
      continue;
    }

    const content: ContentBlock[] = message.content;

    if (message.role === 'user' || message.role === 'tool') {
      const isToolMessage = message.role === 'tool';
      // Process user message content blocks
      const textBlocks: OpenAI.Responses.ResponseInputText[] = [];
      const mediaBlocks: Array<
        OpenAI.Responses.ResponseInputImage | OpenAI.Responses.ResponseInputFile
      > = [];

      for (const block of content) {
        if (!isToolMessage && block.type === 'text') {
          textBlocks.push({
            type: 'input_text' as const,
            text: block.text,
          });
        } else if (!isToolMessage && block.type === 'image') {
          // Convert Anthropic image format to OpenAI data URL format
          // Handle base64 images (most common in CLI)
          if (block.source.type === 'base64') {
            const dataUrl = `data:${block.source.mediaType};base64,${block.source.data}`;
            mediaBlocks.push({
              type: 'input_image' as const,
              image_url: dataUrl,
              detail: 'auto' as const,
            });
          }
          // Note: URL-based images would need to be handled differently if supported in the future
        } else if (!isToolMessage && block.type === 'document') {
          if (isPdfDocumentWithData(block)) {
            mediaBlocks.push({
              type: 'input_file',
              file_data: `data:application/pdf;base64,${block.source.data}`,
              filename: block.source.name ?? 'document.pdf',
            });
          } else {
            textBlocks.push({
              type: 'input_text' as const,
              text: convertDocumentBlockToText(block),
            });
          }
        } else if (block.type === 'tool_result') {
          const textContent = toolResultText(block.content);

          const callId = toOpenAICallId(block.toolUseId);
          const toolName = callIdToToolName.get(callId);
          const isFreeformCall =
            typeof toolName === 'string' &&
            isOpenAICustomToolName(toolName, options.apiProvider);

          if (
            options.clientToolSearch &&
            toolName === toolSearchCliTool.llmId
          ) {
            result.push(
              buildOpenAIClientToolSearchOutput({
                callId,
                loadedToolNames:
                  transcriptToolEvidence.loadedNamesByUseId.get(
                    block.toolUseId
                  ) ?? [],
                deferredToolsByName:
                  options.clientToolSearch.deferredToolsByName,
              })
            );
          } else if (isFreeformCall) {
            result.push({
              type: 'custom_tool_call_output',
              call_id: callId,
              output:
                textContent ||
                (toolName === TOOL_LLM_ID_SCRIPT
                  ? 'Script completed'
                  : 'Patch applied successfully'),
            } as OpenAI.Responses.ResponseCustomToolCallOutput);
          } else {
            // Only a result that is media and nothing else is described in
            // words; the media itself follows as a synthetic user message.
            // Empty text (a Read past the end of a file) stays empty.
            const mediaOnly =
              textContent === '' &&
              Array.isArray(block.content) &&
              block.content.some(
                (c) =>
                  c.type === MessageContentBlockType.Image ||
                  (c.type === MessageContentBlockType.Document &&
                    isPdfDocumentWithData(c))
              );
            result.push({
              type: 'function_call_output' as const,
              call_id: callId,
              output: mediaOnly
                ? 'Image content read successfully'
                : textContent,
            } satisfies OpenAI.Responses.ResponseInputItem.FunctionCallOutput);
          }

          // Check if content has images or PDFs and add synthetic user messages if needed
          if (Array.isArray(block.content)) {
            const toolResultImages = block.content.filter(
              (c): c is ImageBlock => c.type === 'image'
            );

            if (toolResultImages.length > 0) {
              // Convert images to OpenAI format
              const openAIImages: OpenAI.Responses.ResponseInputImage[] =
                toolResultImages.map((img) => {
                  if (img.source.type === 'base64') {
                    const dataUrl = `data:${img.source.mediaType};base64,${img.source.data}`;
                    return {
                      type: 'input_image' as const,
                      image_url: dataUrl,
                      detail: 'auto' as const,
                    };
                  }
                  // URL-based images would need different handling
                  throw new MetaError(
                    'URL-based images not yet supported for OpenAI conversion'
                  );
                });

              // Get the file path from Read tool call
              const filePath = readToolFilePaths.get(
                toOpenAICallId(block.toolUseId)
              );
              const contextText = filePath
                ? `Image content from ${filePath}:`
                : 'Image content from tool result:';

              // Add synthetic user message with images
              result.push({
                role: 'user' as const,
                content: [
                  {
                    type: 'input_text' as const,
                    text: contextText,
                  },
                  ...openAIImages,
                ],
              });
            }

            // Handle PDF documents in tool results
            const toolResultDocs = block.content
              .filter(
                (c): c is DocumentBlock =>
                  c.type === MessageContentBlockType.Document
              )
              .filter(isPdfDocumentWithData);

            if (toolResultDocs.length > 0) {
              const openAIFiles: OpenAI.Responses.ResponseInputFile[] =
                toolResultDocs.map((doc) => ({
                  type: 'input_file' as const,
                  file_data: `data:application/pdf;base64,${doc.source.data}`,
                  filename: doc.source.name ?? 'document.pdf',
                }));

              // Mirror the image branch: look up the translated OpenAI
              // call id so the Read-tool file path survives cross-provider
              // replay when `block.toolUseId` is a non-OpenAI id (e.g.
              // `toolu_*`).
              const filePath = readToolFilePaths.get(
                toOpenAICallId(block.toolUseId)
              );
              const contextText = filePath
                ? `PDF document from ${filePath}:`
                : 'PDF document from tool result:';

              result.push({
                role: 'user' as const,
                content: [
                  {
                    type: 'input_text' as const,
                    text: contextText,
                  },
                  ...openAIFiles,
                ],
              });
            }
          }
        }
        // Note: We skip other block types that aren't supported in OpenAI format
        // such as 'tool_use' blocks in user messages (which shouldn't normally appear there)
      }

      // Add user message if it has text or images
      if (!isToolMessage && (textBlocks.length > 0 || mediaBlocks.length > 0)) {
        result.push({
          role: 'user' as const,
          content: [...textBlocks, ...mediaBlocks],
        });
      }
    } else if (message.role === 'system') {
      const textBlocks = content
        .filter((block): block is TextBlock => block.type === 'text')
        .map((block) => ({
          type: 'input_text' as const,
          text: block.text,
        }));

      if (textBlocks.length > 0) {
        result.push({
          role: 'system',
          content: textBlocks,
        });
      }
    } else if (message.role === 'assistant') {
      // Process assistant message content blocks
      const textContents: string[] = [];
      // Reasoning items and tool calls split the text into several output
      // messages. The stored id is the response's first message id and the
      // stored phase is its last message's phase, so only those segments get
      // them; any message followed by more output is commentary.
      let previousTextSegment:
        | OpenAI.Responses.ResponseOutputMessage
        | undefined;
      const flushTextSegment = () => {
        if (textContents.length === 0) return;
        if (previousTextSegment) {
          previousTextSegment.phase = OpenAIPhase.Commentary;
        }
        const segment = createOpenAIAssistantMessage(
          textContents.join(''),
          nextSyntheticMsgId,
          previousTextSegment ? undefined : message.openaiMessageId,
          message.openaiPhase
        );
        result.push(segment);
        previousTextSegment = segment;
        textContents.length = 0;
      };

      for (const block of content) {
        if (block.type === 'text') {
          textContents.push(block.text);
        } else if (block.type === MessageContentBlockType.Thinking) {
          const reasoningItem = shouldReplayOpenAIEncryptedReasoning
            ? getOpenAIReasoningReplayItem(block)
            : undefined;
          if (!reasoningItem) continue;
          // Keep the response's output order (e.g. reasoning, message,
          // reasoning, tool call): the WebSocket transport only chains with
          // previous_response_id when the replayed prefix matches it exactly.
          flushTextSegment();
          result.push(reasoningItem as OpenAI.Responses.ResponseInputItem);
          if (legacyReasoningItem && block === lastReplayedReasoningBlock) {
            result.push(legacyReasoningItem);
          }
        } else if (block.type === 'tool_use') {
          const translatedCallId = toOpenAICallId(block.id);
          callIdToToolName.set(translatedCallId, block.name);

          // Track Read tool calls that might return images
          if (block.name === readCliTool.llmId) {
            const parseResult = readCliSchema.safeParse(block.input);
            if (parseResult.success) {
              readToolFilePaths.set(
                translatedCallId,
                parseResult.data.file_path
              );
            }
          }

          // First, add any accumulated text as a message
          flushTextSegment();

          if (
            options.clientToolSearch &&
            block.name === toolSearchCliTool.llmId
          ) {
            result.push(
              buildOpenAIClientToolSearchCall({
                callId: translatedCallId,
                input: block.input,
              })
            );
          } else if (isOpenAICustomToolName(block.name, options.apiProvider)) {
            result.push({
              type: 'custom_tool_call',
              call_id: translatedCallId,
              name: normalizeApplyPatchToolName(block.name),
              input: isScriptToolName(block.name)
                ? getScriptHistoryText(block.input)
                : getApplyPatchInputFromParameters(block.input),
            } satisfies OpenAI.Responses.ResponseCustomToolCall);
          } else {
            const deferredTool =
              options.clientToolSearch?.deferredToolsByName.get(block.name);
            result.push({
              type: 'function_call' as const,
              call_id: translatedCallId,
              name: isApplyPatchToolName(block.name)
                ? TOOL_LLM_ID_APPLY_PATCH
                : sanitizeToolNameForProvider(
                    block.name,
                    PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH
                  ),
              arguments: JSON.stringify(
                isApplyPatchToolName(block.name)
                  ? { input: getApplyPatchInputFromParameters(block.input) }
                  : block.input
              ),
              // OpenAI names a deferred function's namespace after the function
              // and 400s a replayed call that lacks it. A call the model made
              // carries the provider's value; one Droid synthesized (a nested
              // Script call projected to a direct one, a call recorded under
              // another provider) takes the catalog's.
              ...(block.namespace
                ? { namespace: block.namespace }
                : deferredTool
                  ? { namespace: deferredTool.name }
                  : {}),
            } satisfies OpenAI.Responses.ResponseFunctionToolCall);
          }
        }
      }

      // Add any remaining text content as a message
      flushTextSegment();
    }
  }

  if (options.clientToolSearch) {
    const additionalTools = buildOpenAIAdditionalTools({
      loadedToolNames,
      transcriptLoadedToolNames,
      deferredToolsByName: options.clientToolSearch.deferredToolsByName,
    });
    if (additionalTools) {
      result.unshift(additionalTools);
    }
  }

  // Backfill `phase` on assistant messages that lack it (cross-provider replay).
  // In production OpenAI sessions every assistant message carries a phase; without
  // it the model may fall back to text-based tool calling.
  //   - "commentary" when the next non-reasoning item is a function_call
  //   - "final_answer" otherwise (followed by user input or end of conversation)
  for (const [i, item] of result.entries()) {
    if ('role' in item && item.role === 'assistant' && item.phase == null) {
      let nextIndex = i + 1;
      while (isOpenAIReasoningInputItem(result[nextIndex])) nextIndex++;
      const next = result[nextIndex];
      const nextType = next && 'type' in next ? String(next.type) : undefined;
      item.phase =
        nextType === 'function_call' ||
        nextType === 'custom_tool_call' ||
        nextType === 'tool_search_call'
          ? OpenAIPhase.Commentary
          : OpenAIPhase.FinalAnswer;
    }
  }

  return result;
}

/**
 * Determine whether the target model's Chat Completions endpoint accepts
 * reasoning fields (`reasoning`, `reasoning_content`) on assistant messages.
 *
 * This is orthogonal to reasoning-effort support (FAC-16931): a model may
 * _produce_ reasoning in responses yet reject it as input (e.g. GLM-4.7 on
 * Fireworks returns `reasoning_content` but HTTP 400s if you send it back).
 *
 * Resolution order:
 *  1. Custom model with `enableThinking` → true (user explicitly opted in).
 *  2. The resolved request config's `acceptsReasoning`, which carries a BYOK
 *     profile for a deployment the registry cannot name.
 *  3. Registry model with `chatCompletionAcceptsReasoning` → use that value.
 *  4. Default → false (strip reasoning to be safe).
 */
function modelAcceptsReasoningFields(
  modelId: string | undefined,
  options: ChatCompletionConvertOptions | undefined
): boolean {
  if (options?.enableThinking) return true;
  // A BYOK profile's request config (e.g. Qwen3, DeepSeek) turns replay on.
  const configured = options?.requestConfig?.acceptsReasoning;
  if (configured !== undefined) return configured;

  if (modelId) {
    const resolved = findClosestModelId(modelId);
    if (resolved) {
      try {
        const cfg = getModel(resolved);
        return cfg.chatCompletionRequest?.acceptsReasoning ?? false;
      } catch (error) {
        logWarn('[LLM] Model not in registry; not replaying reasoning fields', {
          modelId: resolved,
          cause: error,
        });
      }
    }
  }
  return false;
}

/**
 * Whether the destination replays Chat Completions reasoning fields, decided
 * as the send path converts: the mapped built-in for a custom model, its BYOK
 * profile, and `enableThinking`.
 */
export function resolveReasoningReplayContext(
  model: string,
  customModel: CustomModel | null
): Pick<ThinkingNormalizationContext, 'acceptsChatCompletionsReasoning'> {
  return {
    acceptsChatCompletionsReasoning: modelAcceptsReasoningFields(
      (customModel && resolveCustomModelCapabilityId(customModel)) ??
        customModel?.model ??
        model,
      {
        requestConfig: customModel
          ? resolveByokModelProfile(customModel.model, customModel.baseModelId)
              ?.chatCompletionRequest
          : undefined,
        enableThinking: customModel?.enableThinking,
      }
    ),
  };
}

/**
 * Resolve the wire-format field name to use for replayed reasoning on
 * assistant messages. Some models (e.g. Kimi on vLLM/SGLang/Fireworks) accept
 * only `reasoning_content` and HTTP 400 on `reasoning`, even though a stored
 * message captured from a different provider may have used `reasoning`.
 *
 * Reads the target's preferred field name from the resolved request config,
 * then the registry's `chatCompletionRequest.reasoningFieldName`, falling
 * back to the stored field when no preference is known.
 */
function resolveReasoningFieldName(
  modelId: string | undefined,
  storedField: ChatCompletionReasoningField,
  requestConfig: ChatCompletionRequestConfig | undefined
): ChatCompletionReasoningField {
  if (requestConfig?.reasoningFieldName)
    return requestConfig.reasoningFieldName;
  if (!modelId) return storedField;
  const resolved = findClosestModelId(modelId);
  if (!resolved) return storedField;
  try {
    const cfg = getModel(resolved);
    return cfg.chatCompletionRequest?.reasoningFieldName ?? storedField;
  } catch (error) {
    logWarn('[LLM] Model not in registry, defaulting to stored field', {
      modelId: resolved,
      cause: error,
    });
    return storedField;
  }
}

/**
 * Whether the target model rejects assistant tool-call turns on replay that
 * omit reasoning (DeepSeek V4: HTTP 400 "the `reasoning_content` in the
 * thinking mode must be passed back to the API"). When true, the converter
 * backfills a non-empty placeholder for tool-call turns whose captured
 * reasoning is empty or missing (empty thinking, non-thinking turn,
 * compaction-synthesised turn, aborted stream) so the per-turn contract holds.
 */
function modelRequiresReasoningOnReplay(
  modelId: string | undefined,
  requestConfig: ChatCompletionRequestConfig | undefined
): boolean {
  const configured = requestConfig?.reasoningRequiredOnReplay;
  if (configured !== undefined) return configured;
  if (!modelId) return false;
  const resolved = findClosestModelId(modelId);
  if (!resolved) return false;
  try {
    return (
      getModel(resolved).chatCompletionRequest?.reasoningRequiredOnReplay ??
      false
    );
  } catch (error) {
    logWarn('[LLM] Model not in registry; not requiring reasoning on replay', {
      modelId: resolved,
      cause: error,
    });
    return false;
  }
}

/**
 * Whether `tool`-role messages must carry the tool's provider-safe `name` so
 * the provider can resolve which tool a result belongs to (Kimi: HTTP 400
 * "tool messages need a resolvable tool name" — CLI-1503).
 */
function modelIncludesToolMessageName(modelId: string | undefined): boolean {
  if (!modelId) return false;
  const resolved = findClosestModelId(modelId);
  if (!resolved) return false;
  try {
    return (
      getModel(resolved).chatCompletionRequest?.toolMessageIncludesName ?? false
    );
  } catch (error) {
    logWarn('[LLM] Model not in registry; omitting tool message name', {
      modelId: resolved,
      cause: error,
    });
    return false;
  }
}

/**
 * Map every `tool_use` id in the history to the provider-safe tool name that
 * the assistant message advertises, so `tool`-role messages can echo the same
 * name. Built up-front because a tool result may be converted before we walk
 * the assistant message again.
 */
function collectToolNamesByToolUseId(
  messages: FactoryDroidMessage[]
): Map<string, string> {
  const namesByToolUseId = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== 'assistant' || typeof message.content === 'string') {
      continue;
    }
    for (const block of message.content) {
      if (block.type !== MessageContentBlockType.ToolUse || !block.id) continue;
      namesByToolUseId.set(
        block.id,
        sanitizeToolNameForProvider(
          normalizeApplyPatchToolName(block.name),
          PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH
        )
      );
    }
  }
  return namesByToolUseId;
}

/**
 * Strip `tool_calls` entries from non-trailing assistant messages whose IDs
 * have no matching `tool`-role response immediately following. This commonly
 * happens when the user interrupts tool execution mid-flight, leaving the
 * history with an assistant message advertising a tool call that was never
 * answered. Providers like Moonshot — and Kimi on Fireworks with
 * `preserve_thinking` — reject such histories with HTTP 400.
 *
 * We only look at the immediately-adjacent run of `tool` messages because the
 * OpenAI Chat Completions spec requires tool results to sit right after the
 * assistant message that produced them; a `tool_call_id` separated by a
 * user/assistant turn is considered orphaned.
 *
 * The trailing assistant message (current generation in progress) is left
 * alone — its tool calls are the pending output, not history.
 *
 * If stripping leaves the assistant message with no content and no remaining
 * tool_calls (interrupted turn where the model only emitted a `tool_use`
 * block), the whole message is removed — an assistant message with both
 * `content: null` and no `tool_calls` is invalid per the Chat Completions
 * spec and would still 400 on replay.
 */
function sanitizeOrphanedToolCalls(
  messages: OpenAI.Chat.ChatCompletionMessageParam[]
): void {
  for (let i = 0; i < messages.length - 1; i++) {
    const msg = messages[i];
    if (
      !msg ||
      msg.role !== 'assistant' ||
      !('tool_calls' in msg) ||
      !msg.tool_calls
    ) {
      continue;
    }

    const adjacentToolResultIds = new Set<string>();
    for (let j = i + 1; j < messages.length; j++) {
      const next = messages[j];
      if (!next || next.role !== 'tool') break;
      if ('tool_call_id' in next) {
        adjacentToolResultIds.add(next.tool_call_id);
      }
    }

    const filtered = msg.tool_calls.filter((tc) =>
      adjacentToolResultIds.has(tc.id)
    );
    if (filtered.length === msg.tool_calls.length) continue;

    const mutable = msg as unknown as Record<string, unknown>;
    if (filtered.length > 0) {
      mutable.tool_calls = filtered;
      continue;
    }
    delete mutable.tool_calls;
    if (msg.content == null || msg.content === '') {
      messages.splice(i, 1);
      i--;
    }
  }
}

/**
 * Replayed `reasoning_details` per request, in serialized characters; one
 * stream's admitted details fit. Older carriers past it are omitted whole,
 * since a truncated encrypted entry cannot replay.
 */
const MAX_REPLAYED_REASONING_DETAILS_CHARS = 1_500_000;

/**
 * Keeps `reasoning_details` on the newest assistant messages within the cap.
 * Runs after orphan cleanup, so a removed turn takes none of it.
 */
function capReplayedReasoningDetails(
  messages: OpenAI.Chat.ChatCompletionMessageParam[]
): void {
  let chars = 0;
  for (const message of messages.toReversed()) {
    if (
      !isExtendedChatCompletionAssistantMessage(message) ||
      !message.reasoning_details
    ) {
      continue;
    }
    chars += JSON.stringify(message.reasoning_details).length;
    if (chars > MAX_REPLAYED_REASONING_DETAILS_CHARS) {
      delete message.reasoning_details;
    }
  }
}

/**
 * Convert messages from other models to OpenAI Chat Completions format
 */
export function convertDroidToOpenAiChatMessages(
  messages: FactoryDroidMessage[],
  modelId?: string,
  modelProvider?: ModelProvider,
  options: ChatCompletionConvertOptions = {}
): OpenAI.Chat.ChatCompletionMessageParam[] {
  const result: OpenAI.Chat.ChatCompletionMessageParam[] = [];
  // Strict chat templates reject a later system message and Anthropic's
  // compatibility endpoint hoists it, so on the generic route hidden history
  // System rows (background Task and Script results) go out as User rows in
  // their place, as on the native Anthropic route and as a reloaded session
  // reads them back. Models that take a system message only at the beginning
  // keep these rows for prepareChatCompletionsMessages to frame once the
  // system prompt is placed.
  const hiddenSystemAsUser =
    modelProvider === ModelProvider.GENERIC_CHAT_COMPLETION_API &&
    options.requestConfig?.systemMessageOnlyAtBeginning !== true;
  const { supportsImages, supportsPDFs } =
    options.capabilities ?? resolveModelCapabilities({ modelId });
  const includeReasoning = modelAcceptsReasoningFields(modelId, options);
  const requiresReasoningOnReplay =
    includeReasoning &&
    modelRequiresReasoningOnReplay(modelId, options.requestConfig);

  const includeToolMessageName = modelIncludesToolMessageName(modelId);
  const toolNamesByToolUseId = includeToolMessageName
    ? collectToolNamesByToolUseId(messages)
    : undefined;

  for (const message of messages) {
    const role =
      hiddenSystemAsUser && isHiddenSystemMessage(message)
        ? MessageRole.User
        : message.role;
    // Handle string content early to keep block types clean
    if (typeof message.content === 'string') {
      if (role === 'user') {
        result.push({ role: 'user', content: message.content });
      } else if (role === 'assistant') {
        result.push({
          role: 'assistant',
          content: message.content,
          tool_calls: undefined,
        });
      }
      continue;
    }

    const content: ContentBlock[] = message.content;

    if (role === 'user' || role === 'tool') {
      // Process user message content blocks
      // IMPORTANT: Tool results must be added BEFORE user messages for OpenAI API
      const chatContent: Array<
        | OpenAI.Chat.ChatCompletionContentPartText
        | OpenAI.Chat.ChatCompletionContentPartImage
        | OpenAI.Chat.ChatCompletionContentPart.File
      > = [];
      // Chat Completions requires every tool message answering an assistant
      // turn to follow it contiguously. A synthetic media message between
      // sibling results makes strict providers reject the request and makes
      // sanitizeOrphanedToolCalls drop the later, answered tool calls.
      const toolResultMediaMessages: OpenAI.Chat.ChatCompletionUserMessageParam[] =
        [];

      // First pass: Process tool_result blocks and add them as tool messages
      for (const block of content) {
        if (block.type === 'tool_result') {
          // Add tool result as a tool message
          const toolContent = Array.isArray(block.content)
            ? block.content
                .flatMap((c) => {
                  if (c.type === 'text') return [c.text];
                  if (
                    isContentBlockDocument(c) &&
                    (!supportsPDFs || !isPdfDocumentWithData(c))
                  ) {
                    return [convertDocumentBlockToText(c)];
                  }
                  return [];
                })
                .join('\n')
            : typeof block.content === 'string'
              ? block.content
              : 'Tool executed successfully';

          const toolMessage: ExtendedChatCompletionToolMessage = {
            role: 'tool',
            content: toolContent,
            tool_call_id: toOpenAICallId(block.toolUseId),
          };
          const toolName = toolNamesByToolUseId?.get(block.toolUseId);
          if (toolName) {
            toolMessage.name = toolName;
          }
          result.push(toolMessage);

          if (Array.isArray(block.content)) {
            // Extract images from tool result and add as synthetic user message
            // for models that support images
            if (supportsImages) {
              const imageBlocks = block.content.filter(
                (c): c is ImageBlock =>
                  c.type === MessageContentBlockType.Image &&
                  'source' in c &&
                  c.source.type === 'base64'
              );

              if (imageBlocks.length > 0) {
                const chatImages: OpenAI.Chat.ChatCompletionContentPartImage[] =
                  imageBlocks.map((img) => ({
                    type: 'image_url',
                    image_url: {
                      url: `data:${img.source.mediaType};base64,${img.source.data}`,
                      detail: 'auto',
                    },
                  }));

                toolResultMediaMessages.push({
                  role: 'user',
                  content: [
                    { type: 'text', text: 'Image content from tool result:' },
                    ...chatImages,
                  ],
                });
              }
            }

            // Extract PDFs from tool result
            const pdfBlocks = block.content
              .filter(
                (c): c is DocumentBlock =>
                  c.type === MessageContentBlockType.Document
              )
              .filter(isPdfDocumentWithData);

            if (pdfBlocks.length > 0 && supportsPDFs) {
              // Native PDF support: send as synthetic user message with file parts
              const chatFiles: OpenAI.Chat.ChatCompletionContentPart.File[] =
                pdfBlocks.map((doc) => ({
                  type: 'file' as const,
                  file: {
                    file_data: `data:application/pdf;base64,${doc.source.data}`,
                    filename: doc.source.name ?? 'document.pdf',
                  },
                }));

              const contentParts: OpenAI.Chat.ChatCompletionContentPart[] = [
                {
                  type: 'text',
                  text: 'PDF document from tool result:',
                },
                ...chatFiles,
              ];
              toolResultMediaMessages.push({
                role: 'user',
                content: contentParts,
              });
            }
          }
        }
      }

      result.push(...toolResultMediaMessages);

      // Second pass: Process other content (text, images)
      for (const block of content) {
        if (block.type === 'text') {
          chatContent.push({
            type: 'text',
            text: block.text,
          });
        } else if (block.type === 'image') {
          // Convert Anthropic image format to OpenAI format
          if (block.source.type === 'base64') {
            const dataUrl = `data:${block.source.mediaType};base64,${block.source.data}`;
            chatContent.push({
              type: 'image_url',
              image_url: {
                url: dataUrl,
                detail: 'auto',
              },
            });
          }
        } else if (isContentBlockDocument(block)) {
          const src = block.source;
          if (
            supportsPDFs &&
            src.type === DocumentSourceType.Base64 &&
            src.mediaType === 'application/pdf' &&
            src.data
          ) {
            chatContent.push({
              type: 'file',
              file: {
                file_data: `data:application/pdf;base64,${src.data}`,
                filename: src.name ?? 'document.pdf',
              },
            });
          } else {
            chatContent.push({
              type: 'text',
              text: convertDocumentBlockToText(block),
            });
          }
        }
      }

      const [firstChatPart] = chatContent;
      // Add user message if it has content
      if (chatContent.length > 0) {
        result.push({
          role: 'user',
          content:
            chatContent.length === 1 && firstChatPart?.type === 'text'
              ? firstChatPart.text
              : chatContent,
        });
      }
    } else if (role === 'assistant') {
      // Process assistant message content blocks
      let textContent = '';
      const toolCalls: OpenAI.Chat.ChatCompletionMessageToolCall[] = [];
      const blockLevelGeminiThoughtSignature = content.find(
        (block): block is ThinkingBlock =>
          block.type === MessageContentBlockType.Thinking &&
          block.signatureProvider === ModelProvider.GOOGLE &&
          !!block.signature?.trim()
      )?.signature;

      for (const block of content) {
        if (block.type === 'text') {
          textContent += block.text;
        } else if (block.type === 'tool_use') {
          const toolName = normalizeApplyPatchToolName(block.name);

          // Build tool call with optional signature extension
          const toolCall: OpenAI.Chat.ChatCompletionMessageToolCall & {
            extra_content?: { google?: { thought_signature?: string } };
          } = {
            id: toOpenAICallId(block.id),
            type: 'function',
            function: {
              name: sanitizeToolNameForProvider(
                toolName,
                PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH
              ),
              arguments: JSON.stringify(block.input),
            },
          };

          // Include thought signature for Gemini (for maintaining context across turns)
          if (
            modelProvider === ModelProvider.GOOGLE &&
            block.thoughtSignature
          ) {
            toolCall.extra_content = {
              google: {
                thought_signature: block.thoughtSignature,
              },
            };
          }

          toolCalls.push(toolCall);
        }
      }

      // Build assistant message
      const assistantMessage: ExtendedChatCompletionAssistantMessage = {
        role: 'assistant',
        content: textContent || null,
      };

      if (toolCalls.length > 0) {
        assistantMessage.tool_calls = toolCalls;
      }

      // Include Gemini thought signature from the canonical thinking block.
      if (
        modelProvider === ModelProvider.GOOGLE &&
        blockLevelGeminiThoughtSignature
      ) {
        assistantMessage.extra_content = {
          google: {
            thought_signature: blockLevelGeminiThoughtSignature,
          },
        };
      }

      const reasoningDetails = options.requestConfig?.replaysReasoningDetails
        ? replayableReasoningDetails(content)
        : [];

      // Include Chat Completions reasoning only when the target model
      // explicitly accepts it.  Stripping by default prevents HTTP 400
      // from providers like Fireworks that reject unknown fields (FAC-16931).
      // Normalize the field name to the target's wire format so cross-provider
      // histories (e.g. `reasoning` captured from OpenAI, replayed to Kimi)
      // don't 400 on field-name mismatch.
      if (reasoningDetails.length > 0) {
        // Beside reasoning_content even when the turn saved none or another
        // field.
        assistantMessage.reasoning_details = reasoningDetails;
        assistantMessage.reasoning_content =
          message.chatCompletionReasoningContent ?? '';
      } else if (
        includeReasoning &&
        message.chatCompletionReasoningContent &&
        message.chatCompletionReasoningField
      ) {
        const fieldName = resolveReasoningFieldName(
          modelId,
          message.chatCompletionReasoningField,
          options.requestConfig
        );
        assistantMessage[fieldName] = message.chatCompletionReasoningContent;
      } else if (requiresReasoningOnReplay && toolCalls.length > 0) {
        // DeepSeek-class providers 400 if any assistant tool-call turn omits
        // reasoning_content on replay. Backfill a non-empty placeholder when
        // this turn captured no (or empty) reasoning so the strict per-turn
        // contract still holds.
        const fieldName = resolveReasoningFieldName(
          modelId,
          message.chatCompletionReasoningField ??
            ChatCompletionReasoningField.ReasoningContent,
          options.requestConfig
        );
        assistantMessage[fieldName] =
          message.chatCompletionReasoningContent || ' ';
      }

      result.push(
        assistantMessage as OpenAI.Chat.ChatCompletionAssistantMessageParam
      );
    } else if (role === 'system') {
      // History System rows not lowered above: model-visible notices, hidden
      // rows off the generic route, and rows prepareChatCompletionsMessages
      // frames for models that take a system message only at the beginning.
      result.push({
        role: 'system',
        content: content
          .filter((c): c is TextBlock => c.type === 'text')
          .map((c) => c.text)
          .join('\n'),
      });
    }
  }

  sanitizeOrphanedToolCalls(result);
  if (options.requestConfig?.replaysReasoningDetails) {
    capReplayedReasoningDetails(result);
  }

  if (options.requestConfig?.toolReplayFormat === 'text') {
    for (const [index, message] of result.entries()) {
      if (message.role === 'assistant' && message.tool_calls?.length) {
        message.content = [
          typeof message.content === 'string' ? message.content : '',
          ...message.tool_calls.map((call) =>
            call.type === 'function'
              ? `Tool call ${call.id}: ${call.function.name}(${call.function.arguments})`
              : `Tool call ${call.id}: ${JSON.stringify(call)}`
          ),
        ]
          .filter(Boolean)
          .join('\n\n');
        delete message.tool_calls;
      } else if (message.role === 'tool') {
        const content =
          typeof message.content === 'string'
            ? message.content
            : message.content.map((part) => part.text).join('\n');
        result[index] = {
          role: 'user',
          content: `Tool result ${message.tool_call_id}:\n${content}`,
        };
      }
    }
  }

  if (options.requestConfig?.consecutiveUserTurns !== 'merge') return result;

  // Cleanup can create new adjacency; include tool-result media and reminders.
  const merged: OpenAI.Chat.ChatCompletionMessageParam[] = [];
  for (const message of result) {
    const previous = merged.at(-1);
    if (message.role === 'user' && previous?.role === 'user') {
      if (
        typeof previous.content === 'string' &&
        typeof message.content === 'string'
      ) {
        previous.content += `\n\n${message.content}`;
      } else {
        if (typeof previous.content === 'string') {
          previous.content = [{ type: 'text', text: previous.content }];
        }
        const last = previous.content.at(-1);
        if (typeof message.content === 'string') {
          if (last?.type === 'text') last.text += `\n\n${message.content}`;
          else previous.content.push({ type: 'text', text: message.content });
        } else {
          for (const [index, part] of message.content.entries()) {
            if (index === 0 && last?.type === 'text' && part.type === 'text')
              last.text += `\n\n${part.text}`;
            else previous.content.push(part);
          }
        }
      }
    } else {
      merged.push(message);
    }
  }
  return merged;
}

// =============================================================================
// Gemini Converters
// =============================================================================

/** Gemini reserved keyword that bypasses thought-signature validation for tool calls without stored signatures */
const GEMINI_SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';

function isFunctionCallPart(part: Part): boolean {
  return !!part.functionCall;
}

/**
 * Convert Anthropic tools to Gemini function declarations.
 * Uses parameters format (standard Vertex AI format).
 * Note: parametersJsonSchema is an alternative format but may not be supported by all endpoints.
 */
export function convertAnthropicToolsToGemini(
  anthropicTools: Anthropic.Tool[]
): FunctionDeclaration[] {
  return anthropicTools.map((tool) => ({
    name: sanitizeToolNameForProvider(
      tool.name,
      PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH
    ),
    description: tool.description || '',
    parameters: tool.input_schema
      ? convertJsonSchemaToGeminiSchema(tool.input_schema)
      : undefined,
  }));
}

/**
 * Validate if a content part is valid (not empty).
 * Based on gemini-cli's isValidContent logic.
 */
function isValidGeminiPart(part: Part): boolean {
  if (!part || Object.keys(part).length === 0) {
    return false;
  }
  // Empty non-thought text is invalid
  if ('text' in part && part.text === '' && !part.thoughtSignature) {
    return false;
  }
  return true;
}

/**
 * Validate if all parts in a content entry are valid.
 */
function isValidGeminiContent(content: Content): boolean {
  if (!content.parts || content.parts.length === 0) {
    return false;
  }
  return content.parts.every(isValidGeminiPart);
}

/**
 * Extract curated history by removing invalid model turns.
 * This prevents API errors from empty or invalid content.
 */
export function extractCuratedGeminiHistory(contents: Content[]): Content[] {
  const curatedHistory: Content[] = [];
  let removedCount = 0;

  for (const content of contents) {
    // User turns are always included
    if (content.role === 'user') {
      curatedHistory.push(content);
    } else if (isValidGeminiContent(content)) {
      // Model turns are only included if valid
      curatedHistory.push(content);
    } else {
      removedCount++;
    }
  }

  if (removedCount > 0) {
    logInfo('[LLM] Removed invalid Gemini model turns from history', {
      deletedCount: removedCount,
      count: contents.length,
    });
  }

  return curatedHistory;
}

/**
 * Ensure thought signatures are present for multi-turn function calling.
 * Gemini 3+ requires thought signatures when function calls are present
 * in the active turn, and accepts the skip marker on any function call that
 * never carried a real signature.
 *
 * The fallback is applied to every signature-less function call in the
 * history, not just the active turn. A part that gains the marker while its
 * turn is active and loses it once later user text arrives (a new prompt, or
 * a system reminder appended between tool steps) serializes differently on
 * the next request, which rewrites history at that position and invalidates
 * the provider prompt cache from there onward. Once a call has been sent with
 * the marker it keeps it.
 */
export function ensureGeminiThoughtSignatures(contents: Content[]): Content[] {
  let injectedCount = 0;

  const updatedContents = contents.map((content) => {
    if (content.role !== 'model') {
      return content;
    }

    let injectedForContent = false;
    const parts = content.parts?.map((part) => {
      if (isFunctionCallPart(part) && !part.thoughtSignature?.trim()) {
        injectedCount++;
        injectedForContent = true;
        return {
          ...part,
          thoughtSignature: GEMINI_SKIP_THOUGHT_SIGNATURE,
        };
      }

      return part;
    });

    if (!injectedForContent) {
      return content;
    }

    return {
      ...content,
      parts,
    };
  });

  if (injectedCount === 0) {
    return contents;
  }

  logInfo('[LLM] Injected fallback function-call thought signatures', {
    count: injectedCount,
  });

  return updatedContents;
}

// Validate only the structural fields needed by the SDK. Pass through every
// original field/part, including empty and signature-only parts.
const NativeGeminiContentSchema = z
  .object({
    role: z.literal('model').optional(),
    parts: z.array(
      z
        .object({
          text: z.string().optional(),
          thought: z.boolean().optional(),
          thoughtSignature: z.string().optional(),
          functionCall: z.object({ name: z.string() }).passthrough().optional(),
        })
        .passthrough()
    ),
  })
  .passthrough();

/**
 * Returns the original Gemini turn only while it still describes the stored
 * display history. History repair, Script projection and signature recovery
 * rewrite tool calls or drop the payload; those turns, and turns missing or
 * corrupting the payload, are rebuilt from content instead.
 */
function getReplayableNativeGeminiContent(
  msg: FactoryDroidMessageWithCaching
): Content | undefined {
  if (!msg.geminiNativeContent || msg.apiProvider !== ApiProvider.GOOGLE) {
    return undefined;
  }
  let original: unknown;
  try {
    original = JSON.parse(msg.geminiNativeContent);
  } catch (cause) {
    logWarn('[LLM] Rebuilding Gemini turn with unreadable native content', {
      errorName: cause instanceof Error ? cause.name : 'UnknownError',
    });
    return undefined;
  }
  const parsed = NativeGeminiContentSchema.safeParse(original);
  if (!parsed.success) return undefined;
  const nativeCalls = parsed.data.parts.flatMap((part) =>
    part.functionCall ? [part.functionCall.name] : []
  );
  const displayCalls = Array.isArray(msg.content)
    ? msg.content.flatMap((block) =>
        block.type === MessageContentBlockType.ToolUse
          ? [
              sanitizeToolNameForProvider(
                block.name,
                PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH
              ),
            ]
          : []
      )
    : [];
  if (
    nativeCalls.length !== displayCalls.length ||
    nativeCalls.some((name, index) => name !== displayCalls[index])
  ) {
    return undefined;
  }
  // Only text parts lose NUL; function-call arguments describe what ran.
  // Gemini accepts an edited earlier turn and only drops its hidden thoughts.
  // A turn left with no parts is rebuilt like any other unusable payload.
  const parts = parsed.data.parts.flatMap((part) => {
    if (!part.text?.includes('\0')) return [part];
    const cleaned = { ...part, text: withoutNul(part.text) };
    return isValidGeminiPart(cleaned) ? [cleaned] : [];
  });
  return parts.length > 0 ? { ...parsed.data, parts } : undefined;
}

/** Where a tool call sits in its assistant turn, plus Gemini's own call ID. */
interface GeminiToolCallSlot {
  turn: number;
  index: number;
  providerCallId?: string;
}

function toGeminiFunctionResponse(
  block: ToolResultBlock,
  name: string,
  id: string | undefined
): Part {
  const identity = { ...(id ? { id } : {}), name };
  if (typeof block.content === 'string') {
    return {
      functionResponse: { ...identity, response: { result: block.content } },
    };
  }
  if (!Array.isArray(block.content)) {
    return {
      functionResponse: {
        ...identity,
        response: { result: JSON.stringify(block.content) },
      },
    };
  }
  const textParts: string[] = [];
  const binaryParts: Part[] = [];
  for (const c of block.content) {
    if (c.type === MessageContentBlockType.Text && 'text' in c) {
      textParts.push(c.text);
    } else if (
      c.type === MessageContentBlockType.Image &&
      'source' in c &&
      c.source.type === 'base64'
    ) {
      binaryParts.push({
        inlineData: { mimeType: c.source.mediaType, data: c.source.data },
      });
    } else if (isContentBlockDocument(c) && isPdfDocumentWithData(c)) {
      binaryParts.push({
        inlineData: { mimeType: 'application/pdf', data: c.source.data },
      });
    }
  }
  const textContent =
    textParts.length > 0
      ? textParts.join('\n')
      : binaryParts.length > 0
        ? `Binary content provided (${binaryParts.length} item(s)).`
        : 'Tool execution succeeded.';
  return {
    functionResponse: {
      ...identity,
      response: { result: textContent },
      parts: binaryParts.length > 0 ? binaryParts : undefined,
    },
  };
}

/**
 * Gemini pairs ID-less function responses with calls by position, but tool
 * results can be stored out of call order (denied or cancelled calls are
 * recorded before approved calls finish). Sort the known responses back into
 * call order within the slots they already occupy, leaving other parts and
 * unmatched responses where they are.
 */
function orderToolResultsByCall(
  blocks: ContentBlock[],
  slotByToolUseId: Map<string, GeminiToolCallSlot>
): ContentBlock[] {
  const responses = blocks.flatMap((block, position) => {
    if (block.type !== MessageContentBlockType.ToolResult) return [];
    const slot = slotByToolUseId.get(block.toolUseId);
    return slot ? [{ block, position, slot }] : [];
  });
  if (responses.length < 2) return blocks;
  const inCallOrder = responses
    .slice()
    .sort((a, b) => a.slot.turn - b.slot.turn || a.slot.index - b.slot.index);
  const ordered = blocks.slice();
  responses.forEach(({ position }, index) => {
    const next = inCallOrder[index];
    if (next) ordered[position] = next.block;
  });
  return ordered;
}

/**
 * Convert Factory Droid messages to Gemini contents format.
 */
export function convertDroidToGeminiContents(
  messages: FactoryDroidMessageWithCaching[],
  options?: { preserveNativeContent?: boolean; modelId?: string }
): Content[] {
  const contents: Content[] = [];

  // Build a mapping from toolUseId -> sanitized toolName for looking up function names
  const toolIdToName = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === MessageContentBlockType.ToolUse) {
          toolIdToName.set(
            block.id,
            sanitizeToolNameForProvider(
              block.name,
              PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH
            )
          );
        }
      }
    }
  }
  // Register calls as their assistant turn is converted, so repeated tool IDs
  // resolve only against the latest preceding turn.
  const callSlotByToolUseId = new Map<string, GeminiToolCallSlot>();
  let assistantTurn = 0;

  for (const msg of messages) {
    if (msg.role === 'user') {
      const parts: Part[] = [];

      if (typeof msg.content === 'string') {
        parts.push({ text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const block of orderToolResultsByCall(
          msg.content,
          callSlotByToolUseId
        )) {
          if (block.type === MessageContentBlockType.Text) {
            parts.push({ text: block.text });
          } else if (block.type === MessageContentBlockType.Image) {
            parts.push({
              inlineData: {
                mimeType: block.source.mediaType,
                data: block.source.data,
              },
            });
          } else if (isContentBlockDocument(block)) {
            const src = block.source;
            if (
              src.type === DocumentSourceType.Base64 &&
              src.mediaType === 'application/pdf' &&
              src.data
            ) {
              parts.push({
                inlineData: {
                  mimeType: 'application/pdf',
                  data: src.data,
                },
              });
            } else {
              parts.push({
                text: convertDocumentBlockToText(block),
              });
            }
          } else if (block.type === MessageContentBlockType.ToolResult) {
            parts.push(
              toGeminiFunctionResponse(
                block,
                toolIdToName.get(block.toolUseId) || block.toolUseId,
                callSlotByToolUseId.get(block.toolUseId)?.providerCallId
              )
            );
          }
        }
      }

      if (parts.length > 0) {
        contents.push({ role: 'user', parts });
      }
    } else if (msg.role === 'assistant') {
      const native =
        options?.preserveNativeContent && msg.modelId === options.modelId
          ? getReplayableNativeGeminiContent(msg)
          : undefined;
      if (Array.isArray(msg.content)) {
        assistantTurn += 1;
        // Replayable native calls match the display tool_use order.
        const providerCallIds = native?.parts?.flatMap((part) =>
          part.functionCall ? [part.functionCall.id] : []
        );
        let callIndex = 0;
        for (const block of msg.content) {
          if (block.type !== MessageContentBlockType.ToolUse) continue;
          const providerCallId = providerCallIds?.[callIndex];
          callSlotByToolUseId.set(block.id, {
            turn: assistantTurn,
            index: callIndex,
            ...(typeof providerCallId === 'string' && providerCallId
              ? { providerCallId }
              : {}),
          });
          callIndex += 1;
        }
      }
      if (native) {
        contents.push(native);
        continue;
      }
      const parts: Part[] = [];

      if (typeof msg.content === 'string') {
        parts.push({ text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === MessageContentBlockType.Text) {
            parts.push({ text: block.text });
          } else if (block.type === MessageContentBlockType.Image) {
            // Replay model-generated images as inline model-turn parts so
            // multi-turn image editing keeps the prior image in context.
            // Best effort: the thoughtSignature Vertex returns on image parts
            // is not captured (ImageBlock has no signature field), so the
            // replayed part goes back without it.
            parts.push({
              inlineData: {
                mimeType: block.source.mediaType,
                data: block.source.data,
              },
            });
          } else if (block.type === MessageContentBlockType.Thinking) {
            parts.push({
              text: block.thinking,
              ...(block.signatureProvider === ModelProvider.GOOGLE &&
              block.signature?.trim()
                ? { thoughtSignature: block.signature }
                : {}),
            });
          } else if (block.type === MessageContentBlockType.ToolUse) {
            parts.push({
              functionCall: {
                name: sanitizeToolNameForProvider(
                  block.name,
                  PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH
                ),
                args: block.input as Record<string, unknown>,
              },
              ...(block.thoughtSignature
                ? { thoughtSignature: block.thoughtSignature }
                : {}),
            });
          }
        }
      }

      if (parts.length > 0) {
        const content: Content = { role: 'model', parts };
        // Native turns returned above must stay untouched. Rebuilt history
        // still needs the existing fallback for unsigned function calls.
        contents.push(
          ...(options?.preserveNativeContent
            ? ensureGeminiThoughtSignatures([content])
            : [content])
        );
      }
    } else if (msg.role === 'tool') {
      // Tool results are sent as user messages with functionResponse
      const parts: Part[] = [];

      if (Array.isArray(msg.content)) {
        for (const block of orderToolResultsByCall(
          msg.content,
          callSlotByToolUseId
        )) {
          if (block.type === MessageContentBlockType.ToolResult) {
            parts.push(
              toGeminiFunctionResponse(
                block,
                toolIdToName.get(block.toolUseId) || block.toolUseId,
                callSlotByToolUseId.get(block.toolUseId)?.providerCallId
              )
            );
          }
        }
      }

      if (parts.length > 0) {
        contents.push({ role: 'user', parts });
      }
    } else if (msg.role === 'system') {
      // Gemini does not support system messages. Map to user messages.
      const parts: Part[] = [];

      if (typeof msg.content === 'string') {
        parts.push({ text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === MessageContentBlockType.Text) {
            parts.push({ text: block.text });
          }
        }
      }

      if (parts.length > 0) {
        contents.push({ role: 'user', parts });
      }
    }
  }

  return contents;
}

function* mediaRecords(value: unknown): Generator<Record<string, unknown>> {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (isRecord(item)) yield item;
  }
}

/** Inspect only native media positions, never tool arguments, schemas or text. */
export function getRequestMediaDiagnostics(
  request: unknown,
  route: ProviderRoute
): Omit<RequestDiagnostics, 'transport'> {
  let imageCount = 0;
  let hasMedia = false;
  if (!isRecord(request)) return { hasMedia, hasImages: false, imageCount };
  if (route === ProviderRoute.OpenAIImage) {
    const images = request.input_images ?? request.image;
    imageCount = Array.isArray(images)
      ? Math.min(10, images.length)
      : images
        ? 1
        : 0;
    return { hasMedia: imageCount > 0, hasImages: imageCount > 0, imageCount };
  }
  const messages =
    route === ProviderRoute.OpenAIResponses
      ? request.input
      : route === ProviderRoute.Gemini
        ? request.contents
        : request.messages;
  for (const message of mediaRecords(messages)) {
    const parts =
      route === ProviderRoute.Gemini
        ? message.parts
        : route === ProviderRoute.OpenAIResponses &&
            message.type === 'function_call_output'
          ? message.output
          : message.content;
    // Only these protocol-defined wrappers can contain further media.
    const pending = [mediaRecords(parts)];
    while (pending.length > 0 && imageCount < 10) {
      const part = pending[pending.length - 1]?.next();
      if (!part || part.done) {
        pending.pop();
        continue;
      }
      const value = part.value;
      switch (route) {
        case ProviderRoute.Gemini: {
          const media =
            value.inlineData ??
            value.inline_data ??
            value.fileData ??
            value.file_data;
          if (isRecord(media)) {
            hasMedia = true;
            const mime = media.mimeType ?? media.mime_type;
            if (typeof mime === 'string' && mime.startsWith('image/'))
              imageCount++;
          }
          if (isRecord(value.functionResponse))
            pending.push(mediaRecords(value.functionResponse.parts));
          break;
        }
        case ProviderRoute.BedrockConverse:
          if (value.image) {
            hasMedia = true;
            imageCount++;
          }
          if (value.document) hasMedia = true;
          if (isRecord(value.toolResult))
            pending.push(mediaRecords(value.toolResult.content));
          break;
        case ProviderRoute.Anthropic:
          if (value.type === 'image') {
            hasMedia = true;
            imageCount++;
          }
          if (value.type === 'document') hasMedia = true;
          if (value.type === 'tool_result')
            pending.push(mediaRecords(value.content));
          break;
        case ProviderRoute.OpenAIResponses:
          if (value.type === 'input_image') {
            hasMedia = true;
            imageCount++;
          }
          if (value.type === 'input_file') hasMedia = true;
          break;
        case ProviderRoute.OpenAIChat:
          if (value.type === 'image_url') {
            hasMedia = true;
            imageCount++;
          }
          if (
            value.type === 'file' ||
            value.type === 'input_audio' ||
            value.type === 'video_url'
          )
            hasMedia = true;
          break;
        case ProviderRoute.E2EMock:
        default:
          break;
      }
    }
    if (imageCount === 10) break;
  }
  return { hasMedia, hasImages: imageCount > 0, imageCount };
}
