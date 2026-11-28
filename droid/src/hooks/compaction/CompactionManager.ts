import Anthropic from '@anthropic-ai/sdk';
import { imageSize } from 'image-size';

import { findLastAnthropicSignedMessageIndex } from '@factory/droid-core/llms/client/message-preparation';
import { parseTodos } from '@factory/droid-core/tools/definitions/todo';
import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import {
  ContentBlock,
  DocumentBlock,
  FactoryDroidMessage,
  ImageBlock,
  MessageContentBlockType,
  MessageRole,
  TextBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logException } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  approxTokensFromChars,
  estimateTextTokens,
  findClosestModelId,
  getModel,
  tokenWeightedLength,
} from '@factory/utils/llm';
import { shouldBeVisibleToLLM, toolResultText } from '@factory/utils/messages';
import { findCustomModel } from '@factory/utils/models';

import {
  estimateDocumentTextTokens,
  estimateDocumentTokens,
} from '@/hooks/compaction/documentTokens';
import { CompactionSummaryKind } from '@/hooks/compaction/enums';
import {
  estimateRetainedListsTokens,
  prepareRetainedLists,
  renderRetainedLists,
  stripLegacySkillsBlocks,
} from '@/hooks/compaction/retention';
import type {
  CompactAnchoredAtLastMessageParams,
  CompactParams,
  CompactResult,
  RetainedLists,
  SummaryAnchorRef,
} from '@/hooks/compaction/types';
import { HookEventName } from '@/hooks/enums';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { findLatestCorrelatedSuccessfulToolPair } from '@/services/deferredTools/reconstructLoadedTools';
import {
  convertAutonomyModeToPermissionMode,
  executeHooksWithDisplay,
} from '@/services/hook-utils';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { sanitizeSystemRemindersForCompaction } from '@/utils/dynamicContextReminderSanitizer';
import { formatSystemReminder } from '@/utils/systemInfo';
import { isTodoWriteEnabledForSession } from '@/utils/toolAvailability';
import { SystemInfo } from '@/utils/types';

import type { TodoWriteToolParams } from '@factory/droid-core/tools/definitions/todo';
import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

const SUMMARY_SOFT_CAP_DEFAULT = 4000;
/**
 * Output-token budget reserved for the compaction summary. Doubles as the
 * summarizer's max output tokens, so it must cover what models actually
 * produce.
 */
const SUMMARY_RESERVE_DEFAULT = 16000;
// Encoded bytes, not decoded file size. Leave headroom under the proxy's
// request-body limit for the summary, text, tools and provider envelopes.
const RETAINED_IMAGE_BYTES_LIMIT = 3 * 1024 * 1024;
// Not a real token count. Makes images we cannot safely keep too costly to fit,
// so their messages and older history move into the summary.
// Avoid Infinity: Infinity - Infinity would break the budget calculation.
const UNBUDGETABLE_IMAGE_TOKENS = 1_000_000_000;

function estimateImageTokens(
  image: ImageBlock,
  model: Pick<CompactParams, 'modelProvider' | 'modelId'>
): number {
  if (image.source.data.length > RETAINED_IMAGE_BYTES_LIMIT) {
    return UNBUDGETABLE_IMAGE_TOKENS;
  }
  try {
    // Read headers only; do not inflate PNGs or allocate decoded pixel buffers.
    const { width, height, type } = imageSize(
      Buffer.from(image.source.data, 'base64')
    );
    if (
      !width ||
      !height ||
      width > 32768 ||
      height > 32768 ||
      !type ||
      !['png', 'jpg', 'gif', 'webp'].includes(type)
    ) {
      return UNBUDGETABLE_IMAGE_TOKENS;
    }
    // Conservative upper bounds: deliberately do not discount provider resizing.
    // Claude: pixels / 750 (platform.claude.com/docs/en/build-with-claude/vision).
    const anthropicTokens = Math.ceil((width * height) / 750);
    if (model.modelProvider === ModelProvider.ANTHROPIC) {
      return anthropicTokens;
    }
    // OpenAI uses either 32px patches (model-dependent multipliers) or 512px
    // tiles. Round patch multipliers up to 3 and budget auto detail as high.
    // developers.openai.com/api/docs/guides/images-vision
    const patches = Math.ceil(width / 32) * Math.ceil(height / 32);
    const tiles =
      Math.ceil(Math.max(width, 768) / 512) *
      Math.ceil(Math.max(height, 768) / 512);
    const openaiTokens = Math.max(3 * patches, 85 + 170 * tiles);
    if (
      model.modelProvider === ModelProvider.OPENAI &&
      model.modelId?.startsWith('gpt-') &&
      !model.modelId?.includes('gpt-4o-mini')
    ) {
      return Math.max(anthropicTokens, openaiTokens);
    }
    // Share the conservative GPT-4o-mini fallback across managed and BYOK
    // models without a dedicated policy. This is not calibrated Kimi/GLM accounting.
    return Math.max(anthropicTokens, openaiTokens, 2833 + 5667 * tiles);
  } catch {
    // If we cannot read the image size, do not keep the image.
    return UNBUDGETABLE_IMAGE_TOKENS;
  }
}

/**
 * Safe JSON stringify with fallback length
 */
function safeJsonLength(value: unknown): number {
  try {
    return tokenWeightedLength(JSON.stringify(value) ?? '');
  } catch {
    return 0;
  }
}

interface MessageUsageOptions {
  /** Count image tokens (default) or skip them for text-only requests. */
  includeImages?: boolean;
  /** Count document tokens (default) or skip them for text-only requests. */
  includeDocuments?: boolean;
  /** Count only a document's text, not its rendered PDF pages. */
  documentTextOnly?: boolean;
  /**
   * Count thinking the way the summary transcript renders it (a short
   * excerpt, or a redaction marker) instead of at full length.
   */
  summarySerialization?: boolean;
  /** Count thinking (default) or skip it, since providers may drop it. */
  includeThinking?: boolean;
}

/**
 * Estimates text and visual tokens separately from encoded image bytes.
 * - Counts: text, thinking, non-image tool_result content, tool_use name + JSON input
 * - Never counts base64 image data as text
 */
function estimateMessageUsage(
  message: FactoryDroidMessage,
  model: Pick<CompactParams, 'modelProvider' | 'modelId'> = {},
  options: MessageUsageOptions = {}
): { tokens: number; imageBytes: number } {
  let charCount = 0;
  let visualTokens = 0;
  let documentTokens = 0;
  let imageBytes = 0;
  const countImage = (image: ImageBlock): void => {
    if (options.includeImages === false) return;
    visualTokens += estimateImageTokens(image, model);
    imageBytes += Buffer.byteLength(image.source.data);
  };
  const countDocument = (document: DocumentBlock): void => {
    if (options.includeDocuments === false) return;
    documentTokens += options.documentTextOnly
      ? estimateDocumentTextTokens(document)
      : estimateDocumentTokens(document, model.modelId);
  };
  const content = message.content;

  for (const block of content) {
    if (typeof block === 'string') {
      charCount += tokenWeightedLength(block);
    } else {
      switch (block.type) {
        case 'text':
          charCount += tokenWeightedLength(block.text ?? '');
          break;
        case 'thinking':
          if (options.includeThinking === false) break;
          if (options.summarySerialization) {
            const thinking = block.thinking ?? '';
            const excerpt = thinking.slice(0, 500);
            charCount += tokenWeightedLength(
              `[Thinking: ${excerpt}${thinking.length > 500 ? '...' : ''}]`
            );
          } else {
            charCount += tokenWeightedLength(block.thinking ?? '');
          }
          break;
        case 'redacted_thinking':
          if (options.includeThinking === false) break;
          charCount += options.summarySerialization
            ? tokenWeightedLength('[Redacted thinking]')
            : safeJsonLength(block);
          break;
        case 'tool_result': {
          // Image payloads are not text tokens. Counting their base64 bytes
          // can evict an entire batch of recent reads before the agent has
          // recorded its observations; the text-only summary cannot replace them.
          const c: unknown = block.content !== undefined ? block.content : '';
          if (typeof c === 'string') {
            charCount += tokenWeightedLength(c);
          } else if (Array.isArray(block.content)) {
            for (const item of block.content) {
              if (item.type === MessageContentBlockType.Image) countImage(item);
              if (item.type === MessageContentBlockType.Document) {
                countDocument(item);
              }
            }
            charCount += safeJsonLength(
              block.content.filter(
                (item) =>
                  item.type !== MessageContentBlockType.Image &&
                  item.type !== MessageContentBlockType.Document
              )
            );
          } else {
            charCount += safeJsonLength(c);
          }
          break;
        }
        case 'tool_use': {
          // Count tool name + JSON input
          // name is required, input is object
          const name = block.name ?? '';
          const input = block.input;
          charCount += tokenWeightedLength(name) + safeJsonLength(input);
          break;
        }
        case 'image':
          countImage(block);
          break;
        case 'document':
          countDocument(block);
          break;
        default:
          // Fallback: best effort stringify
          charCount += safeJsonLength(block);
          break;
      }
    }
  }
  return {
    tokens: approxTokensFromChars(charCount) + visualTokens + documentTokens,
    imageBytes,
  };
}

/**
 * Tokens a message costs as the summarizer sees it: rendered the way
 * `serializeConversation` renders it, with images and documents excluded.
 */
export function estimateSummaryMessageTokens(
  message: FactoryDroidMessage
): number {
  return estimateMessageUsage(
    message,
    {},
    {
      includeImages: false,
      includeDocuments: false,
      summarySerialization: true,
    }
  ).tokens;
}

/**
 * Lower bound on the input tokens of one inbound message: its text, including
 * text documents and extracted PDF text. Images and rendered PDF pages are
 * left out because their compaction estimates are deliberately high, and a
 * hard refusal must not reject a message that would have fit.
 */
export function estimateMessageInputTokens(
  message: FactoryDroidMessage
): number {
  return estimateMessageUsage(
    message,
    {},
    { includeImages: false, documentTextOnly: true }
  ).tokens;
}

/**
 * Estimates tokens for system prompt and selected tools.
 * - System: sum lengths of text blocks
 * - Tools: name + description + JSON length of input_schema
 */
function estimateSystemToolsTokens(
  system: TextBlock[],
  tools: Anthropic.Tool[]
): number {
  let charCount = 0;
  // System text blocks
  for (const block of system) {
    if (block.type === 'text') {
      charCount += (block.text ?? '').length;
    }
  }
  // Tools
  for (const tool of tools) {
    const nameLen = (tool.name ?? '').length;
    const descLen = (tool.description ?? '').length;
    const schemaLen = safeJsonLength(tool.input_schema);
    charCount += nameLen + descLen + schemaLen;
  }
  return approxTokensFromChars(charCount);
}

/**
 * Whether a request is over the model's input window before it is sent. The
 * threshold check reads the previous response's usage, so it misses growth
 * since then: a resumed session, a large tool result, a provider-switch
 * serialization. Thinking and media count nothing, because providers may drop
 * earlier thinking and resize media. Off with auto-compaction, because a model
 * with no declared window is checked against a 250K guess that can sit below
 * its real window.
 */
export function isOverModelInputWindow(params: {
  messages: FactoryDroidMessage[];
  system: TextBlock[];
  tools: Anthropic.Tool[];
  modelId: string;
  reasoningEffort?: ReasoningEffort;
}): boolean {
  if (!getSessionService().getCompactionThresholdCheckEnabled()) return false;
  const { maxInputTokens } = getSettingsService().getModelInputWindow({
    modelId: params.modelId,
    reasoningEffort: params.reasoningEffort,
  });
  let tokens = estimateSystemToolsTokens(params.system, params.tools);
  for (const message of params.messages) {
    tokens += estimateMessageUsage(
      message,
      {},
      { includeImages: false, includeDocuments: false, includeThinking: false }
    ).tokens;
  }
  if (tokens <= maxInputTokens) return false;
  logInfo('[Compaction] Request exceeds the model input window', {
    modelId: params.modelId,
    tokens,
    maxInputTokens,
  });
  return true;
}

/**
 * Output cap for a BYOK model configured to generate more than half its
 * window. Providers reserve the requested output inside the window and leave
 * the input only the rest, so such a session is refused and compacted long
 * before its history approaches the window.
 */
export function capOutputTokensToModelWindow(params: {
  modelId: string;
  reasoningEffort?: ReasoningEffort;
}): number | undefined {
  const settingsService = getSettingsService();
  const maxOutputTokens = findCustomModel(
    params.modelId,
    settingsService.getCustomModels()
  )?.maxOutputTokens;
  if (maxOutputTokens === undefined) return undefined;
  const cap = Math.floor(
    settingsService.getModelInputWindow(params).maxInputTokens / 2
  );
  return maxOutputTokens > cap ? cap : undefined;
}

/**
 * Render a summary's embedded environment block. Reads live tags/origin/date
 * on top of the frozen `systemInfo`, so callers holding a summary across
 * turns must render once and reuse the string: the block is message 0, and a
 * change to it invalidates the entire prompt cache retroactively.
 */
function renderSummaryEnvironmentText(systemInfo: SystemInfo): string {
  return formatSystemReminder(systemInfo, {
    sessionTags: getSessionService().getCurrentSessionTags(),
    sessionOrigin: getSessionService().getCurrentSessionOrigin(),
  });
}

/** A summary as {@link injectedSummary} renders it. */
type InjectableSummary = RetainedLists & {
  text: string;
  /** Environment at the time of the summary. */
  systemInfo?: SystemInfo;
  /** The environment block already rendered; wins over `systemInfo`. */
  systemInfoText?: string;
  summaryKind?: CompactionSummaryKind;
};

/** The request-time message that stands in for the summarized history. */
export function injectedSummary(
  summary: InjectableSummary
): FactoryDroidMessage {
  const { text, systemInfo, systemInfoText } = summary;
  const kind = summary.summaryKind ?? CompactionSummaryKind.LlmSummary;
  // Code-built lists follow the summary rather than living in its text, so
  // they appear once and the summarizer never reads them back.
  const lists = renderRetainedLists(summary);
  const listsSection = lists ? `${lists}\n\n` : '';
  // The embedded environment block rides in its own text block so it stays
  // classifiable by isStandaloneSystemInfoReminder and a later refresh can
  // supersede it, instead of staying fused to the summary text forever.
  const environmentText =
    systemInfoText ??
    (systemInfo ? renderSummaryEnvironmentText(systemInfo) : undefined);
  const environmentBlocks: ContentBlock[] = environmentText
    ? [
        {
          type: MessageContentBlockType.Text,
          text: environmentText,
        },
      ]
    : [];

  if (kind === CompactionSummaryKind.ProviderSwitchSerialization) {
    const backtickRuns = text.match(/`+/g) ?? [];
    const maxRun = backtickRuns.reduce(
      (acc, run) => Math.max(acc, run.length),
      0
    );
    const fence = '`'.repeat(Math.max(3, maxRun + 1));

    const transcript = `${fence}text\n${text}\n${fence}`;
    const toolCallReminder =
      'When making tool calls, always use your native tool calling schema — do not replicate the text format shown in the transcript above.';
    const serialization = `The following prefix of this conversation has been serialized to maintain compatibility across model providers.\n\n${transcript}\n\n${listsSection}${toolCallReminder}`;

    return {
      id: `injected-summary-${Date.now()}`,
      role: MessageRole.User,
      content: [
        ...environmentBlocks,
        {
          type: MessageContentBlockType.Text,
          text: serialization,
        },
      ],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      // Note: visibility would be set by the caller if needed
    };
  }

  const base = `A previous instance of Droid has summarized the conversation thus far as follows:

<summary>
${text}
</summary>

${listsSection}IMPORTANT: This summary was created by a previous instance of Droid. Files referenced in the summary may not be available until you explicitly view them again.`;

  return {
    id: `injected-summary-${Date.now()}`,
    role: MessageRole.User,
    content: [
      {
        type: MessageContentBlockType.Text,
        text: base,
      },
      ...environmentBlocks,
    ],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    // Note: visibility would be set by the caller if needed
  };
}

/**
 * Whether a message is the request-time injected compaction/provider-switch
 * summary from {@link injectedSummary}. Summary messages exist only in
 * assembled requests, never the persisted transcript, so the id prefix is a
 * reliable discriminator.
 */
export function isInjectedSummaryMessage(
  message: FactoryDroidMessage
): boolean {
  return message.id.startsWith('injected-summary-');
}

const TODO_SUMMARY_BLOCK_HEADER = 'Current TODO List:';

/**
 * Formats TODO list for inclusion in summary
 * @param todos TODO list to format
 * @returns Formatted TODO string
 */
export function formatTodoForSummary(todos: TodoWriteToolParams): string {
  const items = todos.todos || [];
  if (items.length === 0) return '';

  let result = `${TODO_SUMMARY_BLOCK_HEADER}\n`;
  items.forEach((item) => {
    result += `${item.status} [${item.priority}] ${item.content}\n`;
  });
  return result;
}

/**
 * Strip a TODO block a previous compaction appended to its summary text.
 * `formatTodoForSummary` only ever appends this block as a trailing
 * `\n\n${TODO_SUMMARY_BLOCK_HEADER}...` segment (see the summarizer's
 * `latestTodos` handling), so truncating at its last occurrence removes it
 * intact. Without this, a compaction that omits the plan because it's now
 * visible verbatim in the retained suffix would still feed the summarizer
 * model the old block via `previousSummary`, and the model can carry that
 * now-stale block forward into the new summary text even though nothing
 * re-appends a fresh one.
 */
function stripTrailingTodoSummaryBlock(text: string): string {
  const marker = `\n\n${TODO_SUMMARY_BLOCK_HEADER}`;
  const index = text.lastIndexOf(marker);
  return index === -1 ? text : text.slice(0, index);
}

/**
 * A previous summary as the summarizer may read it: without the TODO block
 * this pass re-adds or deliberately omits, and without legacy skills blocks,
 * which the retained skills list replaces. Legacy blocks go first so the TODO
 * block they followed becomes trailing.
 */
function cleanPreviousSummaryForSummarizer(text: string): string {
  return stripTrailingTodoSummaryBlock(stripLegacySkillsBlocks(text));
}

/**
 * Daemon (Hackbot v8): holds the latest non-empty PreCompact hook stdout
 * (e.g. `hb compact-brief`) per session so AgentLoop injects it right after
 * compaction alongside the workstream roster reminder.
 */
const pendingPreCompactReminders = new Map<string, string>();

export function takePendingPreCompactReminder(
  sessionId: string
): string | undefined {
  const reminder = pendingPreCompactReminders.get(sessionId);
  if (reminder !== undefined) pendingPreCompactReminders.delete(sessionId);
  return reminder;
}

/**
 * Runs PreCompact hooks. Only a manual compaction can be blocked (exit code
 * 2 or 3); an automatic one is needed to continue the turn, so its hooks
 * report through the hook display and compaction proceeds. Returns whether
 * the compaction was blocked. Hook failures never break compaction.
 */
async function runPreCompactHooks(params: {
  sessionId: string;
  trigger: 'auto' | 'manual';
  messages: FactoryDroidMessage[];
  estimatedTokens: number;
  customInstructions?: string;
  /** Stops a running hook command when the compaction is aborted. */
  signal: AbortSignal | undefined;
}): Promise<boolean> {
  const { sessionId, trigger, messages, signal } = params;
  try {
    const hookResults = await executeHooksWithDisplay(
      HookEventName.PreCompact,
      {
        session_id: sessionId,
        transcript_path: getSessionService().getSessionTranscriptPath() || '',
        cwd: getAgentWorkingDirectory(),
        permission_mode: convertAutonomyModeToPermissionMode(
          getSessionService().getCurrentAutonomyMode()
        ),
        hook_event_name: HookEventName.PreCompact,
        trigger,
        custom_instructions: params.customInstructions,
        message_count: messages.length,
        estimated_tokens: params.estimatedTokens,
        message_id: messages.at(-1)?.id,
      },
      undefined,
      { sessionId, ...(signal && { abortSignal: signal }) }
    );
    const stdoutChunks = hookResults
      .filter((result) => result.exitCode === 0 && typeof result.stdout === 'string')
      .map((result) => result.stdout.trim())
      .filter((text) => text.length > 0);
    if (stdoutChunks.length > 0) {
      pendingPreCompactReminders.set(
        sessionId,
        `<system-reminder>\n${stdoutChunks.join('\n\n')}\n</system-reminder>`
      );
    }
    const blocking = hookResults.find(
      (result) => result.exitCode === 2 || result.exitCode === 3
    );
    if (!blocking) return false;
    logInfo(
      trigger === 'manual'
        ? '[Compaction] PreCompact hook blocked compaction'
        : '[Compaction] PreCompact hook cannot block automatic compaction',
      { exitCode: blocking.exitCode, stderr: blocking.stderr }
    );
    return trigger === 'manual';
  } catch (error) {
    logException(error, '[Compaction] Error executing PreCompact hooks');
    return false;
  }
}

/**
 * Extracts the plan from the latest TodoWrite call that succeeded. Rejected
 * calls never replaced the plan, so they must not replace it here either; a
 * successful empty write is a real clear and yields an empty list.
 * @param messages Array of Anthropic messages to search
 * @returns TODO data with character count, or undefined if not found
 */
function extractLatestTodoFromMessages(messages: FactoryDroidMessage[]):
  | {
      todos: TodoWriteToolParams;
      charCount: number;
      toolUseMessageId: string;
      /**
       * Id of the enclosing Script tool_use, when this TodoWrite ran nested
       * inside a Script. Set only for Script-owned calls.
       */
      outerToolUseId: string | undefined;
    }
  | undefined {
  const todoWrite = findLatestCorrelatedSuccessfulToolPair(
    messages,
    'TodoWrite',
    () => true
  );
  if (!todoWrite) return undefined;
  const todoParams: TodoWriteToolParams = {
    todos: parseTodos(todoWrite.toolUseBlock.input.todos),
  };
  return {
    todos: todoParams,
    charCount: formatTodoForSummary(todoParams).length,
    toolUseMessageId: todoWrite.toolUseMessage.id,
    outerToolUseId: todoWrite.toolUseBlock.scriptExecution?.outerToolUseId,
  };
}

/**
 * A Script-owned TodoWrite's own message (a UserOnly row) never appears in
 * `messages`; only its enclosing Script tool_use does. That call only proves
 * the plan is model-visible when the resolved TODO content actually shows up
 * in the call's visible text (its `input.script` source or its tool_result
 * output) -- a script can just as easily derive the TODO text from a prior
 * tool result at runtime, in which case the resolved content never reaches
 * the model in either place, and the summary must still carry it or the plan
 * would be lost entirely. Returns the enclosing call's message index only
 * when every todo's content is verifiably visible there, else -1.
 */
function findVisibleScriptOwnedTodoIndex(
  messages: FactoryDroidMessage[],
  outerToolUseId: string,
  todos: TodoWriteToolParams,
  toolResultIndices: Map<string, number>
): number {
  const items = todos.todos ?? [];
  if (items.length === 0) return -1;

  const scriptMessageIndex = messages.findIndex((message) =>
    message.content.some(
      (block) =>
        block.type === MessageContentBlockType.ToolUse &&
        block.id === outerToolUseId
    )
  );
  if (scriptMessageIndex === -1) return -1;

  const scriptBlock = messages[scriptMessageIndex].content.find(
    (block) =>
      block.type === MessageContentBlockType.ToolUse &&
      block.id === outerToolUseId
  );
  // Script's schema always carries the inline source as `input.script`, a
  // plain string -- that's the literal text the model sees, so read it
  // directly rather than `JSON.stringify`-ing the whole input object, which
  // would add a second layer of escaping (quotes, newlines) on top of what
  // the script source already contains and could mask a real match.
  const scriptSource =
    scriptBlock && scriptBlock.type === MessageContentBlockType.ToolUse
      ? scriptBlock.input.script
      : undefined;
  let visibleText =
    typeof scriptSource === 'string'
      ? scriptSource
      : JSON.stringify(
          scriptBlock?.type === MessageContentBlockType.ToolUse
            ? scriptBlock.input
            : ''
        );

  const resultMessageIndex = toolResultIndices.get(outerToolUseId);
  if (resultMessageIndex !== undefined) {
    const resultBlock = messages[resultMessageIndex].content.find(
      (block) =>
        block.type === MessageContentBlockType.ToolResult &&
        block.toolUseId === outerToolUseId
    );
    if (
      resultBlock &&
      resultBlock.type === MessageContentBlockType.ToolResult
    ) {
      visibleText += toolResultText(resultBlock.content);
    }
  }

  return items.every((item) => visibleText.includes(item.content))
    ? scriptMessageIndex
    : -1;
}

/**
 * Checks if a message is a tool result message
 * @param message The message to check
 * @returns True if the message is a tool result
 */
export function isToolResultMessage(message: FactoryDroidMessage): boolean {
  if (message.role !== 'tool') return false;

  const content = message.content;
  if (!Array.isArray(content)) return false;

  return content.some((block) => block.type === 'tool_result');
}

function resolveSummaryAnchorIndex(
  messages: FactoryDroidMessage[],
  summary: SummaryAnchorRef
): number {
  if (summary.anchorId) {
    const resolvedIndex = messages.findIndex((m) => m.id === summary.anchorId);
    logInfo('[Compaction] Resolving summary anchor by ID', {
      messageId: summary.anchorId,
      index: resolvedIndex,
    });
    if (resolvedIndex >= 0) {
      return resolvedIndex;
    }
    logInfo('[Compaction] Summary anchor ID missing from loaded history', {
      messageId: summary.anchorId,
      index: summary.anchorIndex,
    });
    return -1;
  }
  if (summary.anchorIndex >= messages.length) {
    logInfo('[Compaction] Summary anchor index outside loaded history', {
      index: summary.anchorIndex,
      count: messages.length,
    });
    return -1;
  }
  logInfo('[Compaction] Resolving summary anchor by index', {
    index: summary.anchorIndex,
  });
  return summary.anchorIndex;
}

/**
 * Resolve where the post-summary suffix of `messages` begins: one past the
 * summary anchor, skipping any leading tool_result messages. Single boundary
 * shared by request assembly ({@link attachExistingSummary}) and the reminder
 * planners' retained-history slice, so the two views cannot disagree. An
 * unresolvable anchor fails open to 0 (keep everything), the benign
 * direction: re-read and over-announce rather than silently diverge.
 */
export function resolveSummarySuffixStart(
  messages: FactoryDroidMessage[],
  lastSummary: SummaryAnchorRef | null | undefined
): number {
  if (!lastSummary) {
    return 0;
  }
  const resolvedIndex = resolveSummaryAnchorIndex(messages, lastSummary);
  let suffixStart = Math.max(0, resolvedIndex + 1);

  // Harden against starting the suffix at a tool_result: can happen when the
  // conversation prefix changed since compaction. Root cause unclear; handle
  // gracefully and log. FAC-10581 tracks investigation.
  while (
    suffixStart < messages.length &&
    isToolResultMessage(messages[suffixStart])
  ) {
    logInfo('[Compaction] Adjusting suffix start to avoid tool_result', {
      index: resolvedIndex + 1,
      adjustedIndex: suffixStart + 1,
    });
    suffixStart++;
  }
  return suffixStart;
}

/**
 * Compact conversation after a context-limit error by truncating head and attaching a fresh summary.
 * Always generates a new (delta) summary when possible.
 * @param params Compaction parameters
 * @returns Compaction result
 */
export async function compactAfterContextLimit(
  params: CompactParams
): Promise<CompactResult> {
  const {
    messages: rawMessages,
    system,
    tools,
    summarize,
    lastSummary,
    systemInfo,
    signal,
  } = params as CompactParams & { signal?: AbortSignal };
  const messages = sanitizeSystemRemindersForCompaction(
    rawMessages,
    params.unfilteredMessages
  );

  // Default thresholds
  const thresholds = {
    postAbsolute: params.thresholds?.postAbsolute ?? 40_000,
    summarySoftCap:
      params.thresholds?.summarySoftCap ?? SUMMARY_SOFT_CAP_DEFAULT,
    summaryReserve:
      params.thresholds?.summaryReserve ?? SUMMARY_RESERVE_DEFAULT,
  };

  logInfo('[Compaction] Start (context limit)', {
    length: messages.length,
  });

  // Extract latest TODO list and calculate its token count
  // Script-owned TodoWrite calls exist only as UserOnly rows in the unfiltered transcript.
  const todoData = isTodoWriteEnabledForSession()
    ? extractLatestTodoFromMessages(params.unfilteredMessages ?? messages)
    : undefined;
  const todoTokens = todoData ? approxTokensFromChars(todoData.charCount) : 0;

  if (todoData) {
    logInfo('[Compaction] Found TODO list', {
      count: todoData.todos.todos?.length ?? 0,
      tokens: todoTokens,
    });
  }

  const postThreshold = thresholds.postAbsolute;
  // Estimate context tokens (system + tools)
  const contextTokens = estimateSystemToolsTokens(system, tools);

  // Explicit BYOK equivalence and recognized upstream identity override API
  // transport, regardless of Factory Router participation.
  const matchedModelId =
    params.baseModelId ??
    (params.modelId ? findClosestModelId(params.modelId) : undefined);
  const registeredModel = matchedModelId ? getModel(matchedModelId) : undefined;
  const imageBudgetModel = {
    modelId: registeredModel?.id ?? params.modelId,
    modelProvider: registeredModel?.provider ?? params.modelProvider,
  };
  // Estimate per-message tokens
  const messageUsage = messages.map((message) =>
    estimateMessageUsage(message, imageBudgetModel)
  );
  const msgTokens = messageUsage.map((usage) => usage.tokens);
  const totalHistoryTokens = msgTokens.reduce((acc, count) => acc + count, 0);
  logInfo('[Compaction] Context & message tokens (approx)', {
    contextMaxTokens: contextTokens,
    messageTokens: Array.from(msgTokens),
    totalHistoryTokens,
  });

  await runPreCompactHooks({
    sessionId: params.sessionId,
    trigger: 'auto',
    messages,
    estimatedTokens: totalHistoryTokens,
    signal,
  });

  const retainedLists = await prepareRetainedLists({
    sessionService: getSessionService(),
    sessionId: params.sessionId,
    messages: params.unfilteredMessages ?? messages,
    fallback: lastSummary,
  });
  const listTokens = estimateRetainedListsTokens(retainedLists);

  // Subarray sum helper
  const sumRange = (start: number, end: number): number => {
    let s = 0;
    for (let i = start; i < end; i++) s += msgTokens[i] ?? 0;
    return s;
  };

  const N = messages.length;

  // Generate new summary
  // Find a good suffix start index using token budget
  // Adjust summaryReserve to include the TODO list and the retained lists
  const effectiveSummaryReserve =
    thresholds.summaryReserve + todoTokens + listTokens;

  const totalImageBytes = messageUsage.reduce(
    (total, usage) => total + usage.imageBytes,
    0
  );
  const toolResultIndices = new Map<string, number>();
  messages.forEach((message, index) => {
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.ToolResult) {
        toolResultIndices.set(block.toolUseId, index);
      }
    }
  });
  let lastCrossingToolResult = -1;
  const safeSuffixStarts = messages.map((message, index) => {
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.ToolUse) {
        lastCrossingToolResult = Math.max(
          lastCrossingToolResult,
          toolResultIndices.get(block.id) ?? -1
        );
      }
    }
    return (
      index >= lastCrossingToolResult &&
      (index + 1 === N || !isToolResultMessage(messages[index + 1]))
    );
  });
  const safeSuffixStartFrom = (start: number): number => {
    let index = start;
    while (index < N && !safeSuffixStarts[index - 1]) index++;
    return index;
  };

  // A Script-owned TodoWrite's own message (a UserOnly row) never appears in
  // `messages`; fall back to the enclosing Script call, but only once
  // `findVisibleScriptOwnedTodoIndex` confirms the resolved plan text is
  // actually visible there (see its doc comment for why presence alone
  // isn't enough).
  const todoOwnMessageIndex = todoData
    ? messages.findIndex((message) => message.id === todoData.toolUseMessageId)
    : -1;
  const todoMessageIndex =
    todoOwnMessageIndex !== -1
      ? todoOwnMessageIndex
      : todoData?.outerToolUseId !== undefined
        ? findVisibleScriptOwnedTodoIndex(
            messages,
            todoData.outerToolUseId,
            todoData.todos,
            toolResultIndices
          )
        : -1;

  const targetSuffixTokens = Math.max(
    0,
    postThreshold - effectiveSummaryReserve - contextTokens
  );
  // The retained suffix is replayed to the model verbatim, so a TodoWrite
  // call that lands inside it is already a real tool_use/tool_result pair in
  // context; adding the same plan to the summary text below would just
  // duplicate it. When that's the case, the reserve carved out above for a
  // summary-text copy of the plan was never needed, and a looser budget
  // (without that reserve) may retain more of the preceding conversation
  // too. Whether the plan ends up retained depends on `suffixStart`, which
  // is what we're computing, so track both budgets' breakpoints in one
  // forward walk below instead of walking the message list twice.
  const needsLooseTarget = todoTokens > 0 && todoMessageIndex !== -1;
  const targetSuffixTokensWithoutTodo = needsLooseTarget
    ? Math.max(
        0,
        postThreshold - (effectiveSummaryReserve - todoTokens) - contextTokens
      )
    : targetSuffixTokens;

  let suffixStart = N;
  let suffixTokens = 0;
  let looseSuffixStart = N;
  let looseSuffixTokens = 0;
  let tightFound = false;
  let looseFound = !needsLooseTarget;
  let tokens = sumRange(0, N);
  let imageBytes = totalImageBytes;
  for (let i = 0; i < N && !(tightFound && looseFound); i++) {
    tokens -= msgTokens[i] ?? 0;
    imageBytes -= messageUsage[i].imageBytes;
    // Conditions for anchor / suffix selection:
    // 1. Suffix tokens must fit in target budget
    // 2. Our suffix cannot start with a tool result message
    const safe =
      imageBytes <= RETAINED_IMAGE_BYTES_LIMIT && safeSuffixStarts[i];
    if (!looseFound && safe && tokens <= targetSuffixTokensWithoutTodo) {
      looseSuffixStart = i + 1;
      looseSuffixTokens = tokens;
      looseFound = true;
    }
    if (!tightFound && safe && tokens <= targetSuffixTokens) {
      suffixStart = i + 1;
      suffixTokens = tokens;
      tightFound = true;
    }
  }

  // The plan turned out to already be retained under the reserve-inclusive
  // budget, so switch to the looser breakpoint found in the same walk above
  // (a looser budget only ever resolves to an equal or earlier suffixStart,
  // i.e. more retained, so the plan necessarily stays retained after this).
  if (needsLooseTarget && todoMessageIndex >= suffixStart) {
    suffixStart = looseSuffixStart;
    suffixTokens = looseSuffixTokens;
  }

  if (params.compactThroughLatestSignedThinking) {
    const lastSignedMessageIndex =
      findLastAnthropicSignedMessageIndex(messages);
    if (lastSignedMessageIndex >= suffixStart) {
      suffixStart = safeSuffixStartFrom(lastSignedMessageIndex + 1);
      suffixTokens = sumRange(suffixStart, N);
    }
  }

  const lastSummaryKind =
    lastSummary?.summaryKind ?? CompactionSummaryKind.LlmSummary;
  const usableLastSummary =
    lastSummary &&
    (lastSummaryKind === CompactionSummaryKind.LlmSummary ||
      lastSummaryKind === CompactionSummaryKind.ProviderSwitchSerialization)
      ? lastSummary
      : undefined;
  const deltaStart = usableLastSummary
    ? Math.max(0, resolveSummaryAnchorIndex(messages, usableLastSummary) + 1)
    : 0;
  // A serialization is a verbatim transcript and can outgrow the
  // summarizer's window, which a previous summary must fit whole. As the
  // leading transcript message it is clamped to the window like any other,
  // but never omitted, since it stands in for all earlier history. Older
  // clients stored serializations as LLM summaries, so one longer than the
  // summarizer writes by default is treated the same way.
  const summarizeAsTranscript =
    usableLastSummary !== undefined &&
    (lastSummaryKind === CompactionSummaryKind.ProviderSwitchSerialization ||
      estimateTextTokens(usableLastSummary.text) >
        SUMMARY_RESERVE_DEFAULT + todoTokens + listTokens);

  // When the retained suffix already fits the budget, the selection above can
  // land at or before the previous anchor. The retried request would then be
  // the same summary plus the same suffix the provider just refused, so move
  // the anchor past at least one post-anchor message. The refusal means the
  // real window is well below the assumed one, and a new LLM summary comes
  // back about as long as the last, so keep only the last safe suffix. A
  // transcript shrinks when it is summarized, so one message is enough.
  if (params.requireProgress && suffixStart <= deltaStart) {
    if (deltaStart >= N && !summarizeAsTranscript) {
      logInfo('[Compaction] No messages after the previous anchor', {
        index: deltaStart - 1,
        length: N,
      });
      return {
        compacted: messages,
        removedCount: 0,
        reusedSummary: false,
      };
    }
    suffixStart = safeSuffixStartFrom(Math.min(deltaStart + 1, N));
    if (!summarizeAsTranscript) {
      for (let index = N - 1; index > suffixStart; index--) {
        if (safeSuffixStarts[index - 1]) {
          suffixStart = index;
          break;
        }
      }
    }
    suffixTokens = sumRange(suffixStart, N);
  }

  logInfo('[Compaction] Suffix selection', {
    maxTokensAfterCompaction: targetSuffixTokens,
    keptMessagesStartIndex: suffixStart,
    suffixTokens,
  });

  const todoRetainedInSuffix =
    todoMessageIndex !== -1 && todoMessageIndex >= suffixStart;
  const latestTodosForSummary = todoRetainedInSuffix
    ? undefined
    : todoData?.todos;
  if (todoRetainedInSuffix) {
    logInfo('[Compaction] TODO list already visible in retained suffix', {
      messageId: todoData?.toolUseMessageId,
      keptMessagesStartIndex: suffixStart,
    });
  }

  // This shouldn't happen
  try {
    if (suffixStart === 0) {
      throw new MetaError('[Compaction] No prefix messages to summarize');
    }
  } catch (e) {
    logException(e, '[Compaction] No prefix messages to summarize');
    return {
      compacted: messages,
      removedCount: 0,
      reusedSummary: false,
    };
  }

  let summaryText: string;

  if (lastSummary && !usableLastSummary) {
    logInfo(
      '[Compaction] Ignoring non-LLM lastSummary for delta compaction (context limit)',
      {
        type: lastSummary.summaryKind,
      }
    );
  }

  if (usableLastSummary) {
    // The retained suffix is replayed verbatim on the retried request, so
    // summarizing it too would duplicate it and bloat the summarizer input.
    const segment = messages.slice(deltaStart, suffixStart);
    // The summarizer must never see (and carry forward) a TODO block this
    // pass's latestTodos may supersede or intentionally omit, nor a legacy
    // skills block the retained skills list replaces.
    const previousSummary = cleanPreviousSummaryForSummarizer(
      usableLastSummary.text
    );
    logInfo('[Compaction] Summarizing history (delta)', {
      usesConversationSummary: !summarizeAsTranscript,
      count: segment.length,
    });
    summaryText = await summarize({
      messages: summarizeAsTranscript
        ? [
            injectedSummary({
              text: previousSummary,
              summaryKind: lastSummaryKind,
            }),
            ...segment,
          ]
        : segment,
      sessionId: params.sessionId,
      ...(summarizeAsTranscript
        ? {}
        : {
            previousSummary,
            previousSummaryTokens: usableLastSummary.tokens,
          }),
      summarySoftCap: thresholds.summarySoftCap,
      summaryReserve: effectiveSummaryReserve,
      latestTodos: latestTodosForSummary,
      signal,
    });
  } else {
    const prefix = messages.slice(0, suffixStart);
    logInfo('[Compaction] Summarizing history', {
      usesConversationSummary: false,
      count: prefix.length,
    });
    summaryText = await summarize({
      messages: prefix,
      sessionId: params.sessionId,
      summarySoftCap: thresholds.summarySoftCap,
      summaryReserve: effectiveSummaryReserve,
      latestTodos: latestTodosForSummary,
      signal,
    });
  }
  // A summarizer can reproduce a legacy block it saw in the transcript; the
  // retained skills list is the only copy.
  summaryText = stripLegacySkillsBlocks(summaryText);

  const summaryMessage = injectedSummary({
    text: summaryText,
    systemInfo,
    ...retainedLists,
  });
  const summaryTokens = estimateTextTokens(summaryText);

  // Success - return compacted result
  const suffix = messages.slice(suffixStart);
  const compactedHistory = [summaryMessage, ...suffix];

  const anchorIndex = suffixStart - 1;
  const anchorId = messages[anchorIndex].id;

  logInfo('[Compaction] New summary created', {
    summaryOutputTokens: summaryTokens,
    index: suffixStart - 1,
    messageId: anchorId,
    numMessagesRemoved: suffixStart,
  });
  return {
    compacted: compactedHistory,
    removedCount: suffixStart,
    reusedSummary: false,
    newSummaryText: summaryText,
    newSummaryAnchorIndex: anchorIndex,
    newSummaryAnchorId: anchorId,
    newSummaryTokens: summaryTokens,
    retainedLists,
  };
}

/**
 * Attach an existing summary to the conversation by injecting it and truncating the head.
 * If no lastSummary is provided, returns the messages unchanged.
 */
export function attachExistingSummary(params: {
  messages: FactoryDroidMessage[];
  lastSummary?: InjectableSummary & SummaryAnchorRef;
}): FactoryDroidMessage[] {
  const { messages, lastSummary } = params;
  if (!lastSummary) return messages;
  const suffixStart = resolveSummarySuffixStart(messages, lastSummary);

  const summaryMessage = injectedSummary(lastSummary);
  const suffix = messages.slice(suffixStart);
  logInfo('[Compaction] Attaching existing summary', {
    index: suffixStart - 1,
    messageId: lastSummary.anchorId,
    numMessagesRemoved: suffixStart,
  });
  return [summaryMessage, ...suffix];
}

/**
 * Force-compacts the entire conversation by summarizing up to the last message,
 * and uses that last message as the anchor. The resulting candidate contains only
 * the injected summary (no suffix). Serves manual compaction.
 */
export async function compactAnchoredAtLastMessage(
  params: CompactAnchoredAtLastMessageParams
): Promise<CompactResult> {
  const {
    messages: rawMessages,
    sessionId,
    summarize,
    trigger = 'manual',
    lastSummary,
    signal,
    systemInfo,
    customInstructions,
  } = params;
  // Raw rows, so the anchor and TODO, skill and image discovery see the whole
  // transcript; only rows the model sees are summarized.
  const messages = sanitizeSystemRemindersForCompaction(rawMessages);

  let estimatedTokens = 0;
  for (const msg of messages) {
    estimatedTokens += estimateMessageUsage(msg).tokens;
  }
  const blocked = await runPreCompactHooks({
    sessionId,
    trigger,
    messages,
    estimatedTokens,
    customInstructions,
    signal,
  });
  if (blocked) {
    return {
      compacted: messages,
      removedCount: 0,
      reusedSummary: false,
    };
  }

  const N = messages.length;
  if (N === 0) {
    return {
      compacted: messages,
      removedCount: 0,
      reusedSummary: false,
    };
  }

  // Include latest TODO list in summary (like main compaction)
  const todoData = isTodoWriteEnabledForSession()
    ? extractLatestTodoFromMessages(messages)
    : undefined;

  const retainedLists = await prepareRetainedLists({
    sessionService: getSessionService(),
    sessionId,
    messages: rawMessages,
    fallback: lastSummary,
  });

  // Generate a new summary covering the entire conversation up to the last message.
  const usableLastSummary =
    lastSummary &&
    (lastSummary.summaryKind ?? CompactionSummaryKind.LlmSummary) ===
      CompactionSummaryKind.LlmSummary
      ? lastSummary
      : undefined;
  if (lastSummary && !usableLastSummary) {
    logInfo(
      '[Compaction] Ignoring non-LLM lastSummary for delta compaction (anchored)',
      {
        type: lastSummary.summaryKind,
      }
    );
  }

  const deltaStart = usableLastSummary
    ? Math.max(0, resolveSummaryAnchorIndex(messages, usableLastSummary) + 1)
    : 0;
  const segment = messages.slice(deltaStart).filter(shouldBeVisibleToLLM);
  const summaryText = stripLegacySkillsBlocks(
    await summarize({
      messages: segment,
      sessionId,
      previousSummary: usableLastSummary
        ? cleanPreviousSummaryForSummarizer(usableLastSummary.text)
        : undefined,
      previousSummaryTokens: usableLastSummary?.tokens,
      summarySoftCap: SUMMARY_SOFT_CAP_DEFAULT,
      summaryReserve: SUMMARY_RESERVE_DEFAULT,
      latestTodos: todoData?.todos,
      signal,
      customInstructions,
    })
  );

  const summaryTokens = estimateTextTokens(summaryText);
  const summaryMessage = injectedSummary({
    text: summaryText,
    systemInfo,
    ...retainedLists,
  });

  const anchor = N - 1;
  const anchorId = anchor >= 0 ? messages[anchor].id : undefined;

  // Detailed anchor selection log for provider-switch compaction debugging
  if (anchor >= 0) {
    const anchorMsg = messages[anchor];
    logInfo('[Compaction] Provider switch anchor selected', {
      index: anchor,
      messageId: anchorMsg.id,
      role: anchorMsg.role,
    });
  }

  return {
    compacted: [summaryMessage],
    removedCount: N,
    reusedSummary: false,
    newSummaryText: summaryText,
    newSummaryAnchorIndex: anchor,
    newSummaryAnchorId: anchorId,
    newSummaryTokens: summaryTokens,
    retainedLists,
  };
}
