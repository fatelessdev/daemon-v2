import { z } from 'zod';

import { TOOL_RESULT_ERROR_PREFIX } from '@factory/common/sessionV2';
import {
  buildUserMessageContentBlocks as buildUserMessageContentBlocksImpl,
  getToolResultBlocks as getToolResultBlocksImpl,
  getToolResultToolUseId as getToolResultToolUseIdImpl,
  isPendingToolResultMarker as isPendingToolResultMarkerImpl,
  splitTaggedBlocks,
} from '@factory/daemon-sdk';
import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  isVisibleProgressUpdate,
  MessageContentBlockType,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  ScriptRunResultSchema,
  TOOL_LLM_ID_SCRIPT,
  TOOL_LLM_ID_WAIT_FOR_SCRIPT,
} from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';

import { isRecord } from '../json';

import type { ToolResultImagePolicy, VisibleContentPart } from './types';
import type {
  Base64ImageSource,
  ContentBlock,
  DocumentSource,
  FactoryDroidMessage,
  ImageBlock,
  TextBlock,
  ToolResultBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

type ToolResultIdentityFields = {
  toolUseId?: string;
  tool_use_id?: string;
};

type ToolResultErrorFields = {
  isError?: boolean;
  is_error?: boolean;
};

type ToolResultContentFields = {
  content?: ToolResultBlock['content'] | null;
};

interface BuildUserMessageContentBlocksParams {
  text?: string;
  content?: Array<TextBlock | ImageBlock>;
  images?: Base64ImageSource[];
  files?: DocumentSource[];
  trimText?: boolean;
  includeEmptyText?: boolean;
}

/** Decode persisted tool JSON without changing transcript rows or ordering. */
export function deserializeToolContent(
  content: ContentBlock[],
  { strict = false }: { strict?: boolean } = {}
): ContentBlock[] {
  return content.map((block) => {
    if (
      block.type === MessageContentBlockType.ToolUse &&
      typeof block.input === 'string'
    ) {
      try {
        return {
          ...block,
          input: JSON.parse(block.input) as Record<string, unknown>,
        };
      } catch (error) {
        if (strict) throw error;
        logWarn('[deserializeToolUseInputs] Failed to parse tool use input', {
          toolName: block.name,
          toolUseId: block.id,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        return { ...block, input: {} };
      }
    }
    if (
      block.type === MessageContentBlockType.ToolResult &&
      typeof block.content === 'string'
    ) {
      try {
        return { ...block, content: JSON.parse(block.content) };
      } catch (error) {
        if (strict) return block;
        logWarn('Failed to parse tool result content as JSON', {
          toolUseId: block.toolUseId,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        return block;
      }
    }
    return block;
  });
}

/** Shared read normalizer for object and JSON-string tool storage. */
export function deserializeToolUseInputs(
  message: FactoryDroidMessage
): FactoryDroidMessage {
  if (!Array.isArray(message.content)) return message;
  return { ...message, content: deserializeToolContent(message.content) };
}

/** Native tool results are already plaintext/structured, not Firestore encoding. */
export function deserializeNativeToolUseInputs(
  message: FactoryDroidMessage,
  { strict = false }: { strict?: boolean } = {}
): FactoryDroidMessage {
  if (!Array.isArray(message.content)) return message;
  return {
    ...message,
    content: message.content.map((block) =>
      block.type === MessageContentBlockType.ToolUse
        ? (deserializeToolContent([block], { strict })[0] ?? block)
        : block
    ),
  };
}

export function buildUserMessageContentBlocks(
  params: BuildUserMessageContentBlocksParams
): ContentBlock[] {
  return buildUserMessageContentBlocksImpl(params);
}

export function getToolResultBlocks(msg: {
  content?: FactoryDroidMessage['content'] | string | null;
}): ToolResultBlock[] {
  return getToolResultBlocksImpl(msg);
}

export function getToolResultToolUseId(
  block: ToolResultIdentityFields
): string | undefined {
  return getToolResultToolUseIdImpl(block);
}

export function isPendingToolResultMarker(
  block: ToolResultContentFields
): boolean {
  return isPendingToolResultMarkerImpl(block);
}

function isNonEmptyTextBlock(block: ContentBlock): block is TextBlock {
  return (
    block.type === MessageContentBlockType.Text && block.text.trim() !== ''
  );
}

/**
 * A message's visible content in order: text blocks as answer parts (blank
 * ones included, for callers that join them verbatim) and visible progress
 * updates as notes. `hasAnswerText` says whether any answer part has
 * non-blank text; notes stand in for the answer only when it is false.
 */
export function getVisibleContent(
  blocks: readonly {
    type?: string;
    text?: string;
    thinking?: string;
    progressUpdate?: boolean;
  }[]
): { parts: VisibleContentPart[]; hasAnswerText: boolean } {
  const parts: VisibleContentPart[] = [];
  let hasAnswerText = false;
  for (const block of blocks) {
    if (
      block.type === MessageContentBlockType.Text &&
      typeof block.text === 'string'
    ) {
      parts.push({ kind: 'answer', text: block.text });
      hasAnswerText ||= block.text.trim() !== '';
    } else if (isVisibleProgressUpdate(block) && block.thinking) {
      parts.push({ kind: 'note', text: block.thinking });
    }
  }
  return { parts, hasAnswerText };
}

export function hasUsableTextContent(content: ContentBlock[]): boolean {
  return content.some(isNonEmptyTextBlock);
}

/**
 * A model copies the shape of its own earlier replies, so a NUL it once wrote
 * comes back multiplied when replayed. Only the model's own text loses NUL: in
 * tool output and tool-call arguments it can be data, such as
 * `git ls-files -z` separators.
 */
export function withoutNul(text: string): string {
  return text.replaceAll('\0', '');
}

export function isToolResultError(block: ToolResultErrorFields): boolean {
  return block.isError === true || block.is_error === true;
}

function formatImagePlaceholder(mediaType: string | undefined): string {
  return `[Image: ${mediaType ?? 'unknown'}]`;
}

/**
 * Text of a tool result: text blocks joined with "\n", empty parts dropped.
 * Takes `unknown` because callers hand it provider shapes and persisted JSON.
 * Images contribute whatever `images` says, nothing by default, since a
 * parser reads the payload as written; display callers go through
 * {@link toolResultDisplayText}. Documents and other non-text blocks
 * contribute nothing.
 */
export function toolResultText(
  content: unknown,
  images: ToolResultImagePolicy = 'omit'
): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const formatImage =
    images === 'placeholder' ? formatImagePlaceholder : images;
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === MessageContentBlockType.Text) {
      if (typeof block.text === 'string' && block.text) parts.push(block.text);
    } else if (
      block.type === MessageContentBlockType.Image &&
      formatImage !== 'omit'
    ) {
      parts.push(
        formatImage(
          isRecord(block.source) && typeof block.source.mediaType === 'string'
            ? block.source.mediaType
            : undefined
        )
      );
    }
  }
  return parts.join('\n');
}

/**
 * The LLM-only `<system-reminder>` blocks of text a person typed, which the
 * harness extends inline, partitioned by the shared tag walker. A tool
 * result's text is never partitioned: its guidance for the model travels
 * beside it as `modelContent`.
 */
export function splitSystemReminders(
  text: string
): ReturnType<typeof splitTaggedBlocks> {
  return splitTaggedBlocks(text, SYSTEM_REMINDER_START, SYSTEM_REMINDER_END);
}

/** The display projection of {@link splitSystemReminders}: reminders removed, remainder trimmed. */
export function stripSystemReminders(text: string): string {
  return splitSystemReminders(text).text.trim();
}

/**
 * `message` as the text of a failed tool result: under the `Error:` envelope,
 * which is what a reload reads as error-ness. Idempotent, so it is safe at any
 * boundary: a producer that already shaped its own text (an MCP server's
 * message, a recorded result) keeps its one envelope instead of gaining a
 * second. Enveloping twice is the failure this prevents, not a second
 * producer.
 */
export function toolResultErrorMessage(message: string): string {
  return message.startsWith(TOOL_RESULT_ERROR_PREFIX)
    ? message
    : `${TOOL_RESULT_ERROR_PREFIX} ${message}`;
}

/**
 * What a person sees for a tool result, on every surface: the tool's own
 * text, trimmed. A result's content carries nothing meant for the model
 * alone; that guidance travels beside it as the block's `modelContent`, so no
 * tag inside the text is anything but the tool's data. A UI passes the active
 * language's image label; without one, images read as the English placeholder.
 */
export function toolResultDisplayText(
  content: unknown,
  images: ToolResultImagePolicy = 'placeholder'
): string {
  return toolResultText(content, images).trim();
}

/**
 * The lines a tool returned, for counting: images omitted and the end trimmed
 * so a final newline adds no line. Leading blank lines are the tool's own.
 */
export function toolResultLineText(content: unknown): string {
  return toolResultText(content).trimEnd();
}

/**
 * A completed Script's status line, as the whole last text block. A run
 * whose snapshot would add nothing (null result, no background tasks) ends on
 * it alone. Older builds put the call count first and no elapsed time.
 */
const SCRIPT_COMPLETED_LINE =
  /^\[Script completed · (?:\d+\.\d s elapsed · )?\d+ calls? · .*\]$/u;

/**
 * A running observation's progress line, as a whole text block. Its
 * wall-clock figures move between two looks at a quiet run; only its
 * pending-call count, or output printed before it, is progress.
 */
const SCRIPT_RUNNING_LINE = /^\[Script running · .*\]$/u;

/**
 * Retired transcript variant kept readable: older builds persisted a run
 * that was idle past a threshold as `stalled`. Nothing emits it any more.
 */
const RetiredScriptRunResultSchema = z.object({
  toolCallId: z.string().min(1),
  status: z.literal('stalled'),
});

const PersistedScriptRunResultSchema = z.union([
  ScriptRunResultSchema,
  RetiredScriptRunResultSchema,
]);

/**
 * One text as a Script run's result: `{ status: 'completed' }` for its
 * closing line, else its snapshot, with or without the `Error:` prefix
 * ToolExecutor stores a failed snapshot under.
 */
function parseScriptRunResultText(text: string) {
  if (SCRIPT_COMPLETED_LINE.test(text)) {
    return { status: 'completed' as const };
  }
  const json = text.startsWith(TOOL_RESULT_ERROR_PREFIX)
    ? text.slice(TOOL_RESULT_ERROR_PREFIX.length)
    : text;
  if (!json.includes('"toolCallId"') || !json.includes('"status"')) {
    return undefined;
  }
  try {
    const parsed = PersistedScriptRunResultSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

type ScriptRunResultReading = NonNullable<
  ReturnType<typeof parseScriptRunResultText>
>;

/** Whether text is exactly one system-reminder block authored by the CLI. */
export function isStandaloneSystemReminderText(text: string): boolean {
  return (
    text.startsWith(SYSTEM_REMINDER_START) && text.endsWith(SYSTEM_REMINDER_END)
  );
}

/**
 * The text a Script result's lifecycle is read from, with its index: a
 * string as it is (index -1), or its last text block, which every Script
 * result ends on (its closing line, status line or snapshot), whatever an
 * earlier block says. Released readers take the same block, so nothing is
 * ever written after it.
 */
function scriptLifecycleText(
  content: ToolResultBlock['content'] | null | undefined
): { text: string; index: number } | undefined {
  if (typeof content === 'string') return { text: content, index: -1 };
  if (!Array.isArray(content)) return undefined;
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const block = content[index];
    if (block?.type === MessageContentBlockType.Text) {
      return { text: block.text, index };
    }
  }
  return undefined;
}

/**
 * Parses the final Script result retained in a transcript: its snapshot, or
 * `{ status: 'completed' }` for a run that ends on its closing line, read
 * from its lifecycle text. A result whose lifecycle text is neither is not a
 * Script result.
 */
export function parsePersistedScriptRunResultContent(
  content: ToolResultBlock['content'] | null | undefined
): ScriptRunResultReading | undefined {
  const lifecycle = scriptLifecycleText(content);
  return lifecycle === undefined
    ? undefined
    : parseScriptRunResultText(lifecycle.text);
}
/** Recognizes Script results retained in transcripts. */
export function isCanonicalScriptRunResultContent(
  content: ToolResultBlock['content'] | null | undefined
): boolean {
  return parsePersistedScriptRunResultContent(content) !== undefined;
}

/**
 * One segment of a Script log path. Characters outside `[A-Za-z0-9_-]` are
 * percent-escaped as UTF-8, so distinct ids never share a file and no id can
 * name a directory outside the log root.
 */
export function scriptLogPathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/gu, (character) =>
    Array.from(
      new TextEncoder().encode(character),
      (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
    ).join('')
  );
}

/**
 * The wall-clock segments ScriptRunPolicy writes on a status or progress
 * line: `· N.N s elapsed` and `· last event N.N s ago`. A late return's
 * overrun notice is scheduling, not the run, so it folds away whole. Nothing
 * else on the line is time; the call a thrown program names is what ran and
 * may itself read like a duration.
 */
const SCRIPT_WALL_CLOCK_SEGMENT =
  / · (last event )?\d+\.\d s (elapsed|ago)(?= · |\]$)/gu;
const SCRIPT_OVERRUN_SEGMENT =
  / · returned \d+\.\d s after its \d+(?:\.\d+)? s window; this process was not scheduled in between(?= · |\]$)/gu;

/**
 * Fold what a Script's status or progress line and cut notices say about this
 * run only, so the same program run twice, or a quiet run looked at twice,
 * reads the same: a status or progress line's log file, named after the tool
 * use id, and its wall-clock segments; a cut notice's log file and the
 * session-wide result handles (r1, r2, ...) it names, which count up across
 * Scripts. The status line names no handles. Other blocks are payload and
 * stay as they are.
 */
function foldScriptLogReferences(text: string, logFileName: string): string {
  if (text.startsWith('[Script ')) {
    return text
      .replaceAll(logFileName, 'script.log')
      .replace(SCRIPT_WALL_CLOCK_SEGMENT, ' · $1T $2')
      .replace(SCRIPT_OVERRUN_SEGMENT, '');
  }
  if (!text.includes(logFileName)) return text;
  return text.replaceAll(logFileName, 'script.log').replace(/\br\d+\b/gu, 'r#');
}

/** Whether a running observation's progress line is among the text blocks. */
function hasScriptRunningLine(
  content: NonNullable<ToolResultBlock['content']>
): boolean {
  return typeof content === 'string'
    ? SCRIPT_RUNNING_LINE.test(content)
    : content.some(
        (block) =>
          block.type === MessageContentBlockType.Text &&
          SCRIPT_RUNNING_LINE.test(block.text)
      );
}

/** This run's completed or failed snapshot without its own id, or undefined. */
function normalizeTerminalSnapshot(
  text: string,
  toolUseId: string
): string | undefined {
  const prefix = text.startsWith('Error: ') ? 'Error: ' : '';
  let value: unknown;
  try {
    value = JSON.parse(text.slice(prefix.length));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const parsed = ScriptRunResultSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.toolCallId !== toolUseId ||
    (parsed.data.status !== 'completed' && parsed.data.status !== 'failed')
  ) {
    return undefined;
  }
  const { toolCallId: _toolCallId, ...snapshot } = parsed.data;
  return prefix + JSON.stringify(snapshot);
}

/** Whether a tool name belongs to the model-facing Script lifecycle. */
export function isScriptLifecycleToolName(toolName: string): boolean {
  return (
    toolName === TOOL_LLM_ID_SCRIPT || toolName === TOOL_LLM_ID_WAIT_FOR_SCRIPT
  );
}

/**
 * Normalize a Script or WaitForScript result for progress comparison: the
 * current terminal envelope's IDs, the Script's own log file and result
 * handles named in its output, and the wall-clock figures on its status or
 * progress line, read from the lifecycle text (`scriptLifecycleText`).
 * Payload IDs, background tasks, artifact paths, and the pending-call count
 * remain significant; callers must keep the original content for
 * model-visible output and persistence.
 */
export function normalizeScriptProgressContent({
  toolUse,
  content,
}: {
  toolUse: { id: string; name: string };
  content: NonNullable<ToolResultBlock['content']>;
}): NonNullable<ToolResultBlock['content']> {
  if (!isScriptLifecycleToolName(toolUse.name)) return content;
  const lifecycle = scriptLifecycleText(content);
  if (lifecycle === undefined) return content;
  const { text, index: lifecycleIndex } = lifecycle;
  const snapshot = normalizeTerminalSnapshot(text, toolUse.id);
  if (
    snapshot === undefined &&
    !SCRIPT_COMPLETED_LINE.test(text) &&
    !hasScriptRunningLine(content)
  ) {
    return content;
  }
  const logFileName = `${scriptLogPathSegment(toolUse.id)}.log`;
  if (typeof content === 'string') {
    return snapshot ?? foldScriptLogReferences(content, logFileName);
  }
  const label = `Script Output from ${toolUse.id}`;
  return content.map((block, index) => {
    if (block.type !== MessageContentBlockType.Text) return block;
    if (snapshot !== undefined && index === lifecycleIndex) {
      return { ...block, text: snapshot };
    }
    const unlabeled =
      block.text === label || block.text.startsWith(`${label}\n`)
        ? `Script Output${block.text.slice(label.length)}`
        : block.text;
    return { ...block, text: foldScriptLogReferences(unlabeled, logFileName) };
  });
}

export function isErrorPrefixedToolResultContent(
  content: ToolResultBlock['content'] | null | undefined
): boolean {
  return toolResultText(content).startsWith('Error:');
}
