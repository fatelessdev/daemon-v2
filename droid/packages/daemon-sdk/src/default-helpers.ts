import equal from 'fast-deep-equal';
import z from 'zod';

import {
  MachineConnectionType,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  SYSTEM_NOTIFICATION_END,
  SYSTEM_NOTIFICATION_START,
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
  ToolConfirmationType,
  type ToolStreamingUpdate,
} from '@factory/droid-sdk-core/protocol/droid';
import { FACTORY_PROTOCOL_VERSION } from '@factory/droid-sdk-core/protocol/droid';
import {
  SESSION_TAG_SUBAGENT,
  type SessionTag,
  type TokenUsage,
} from '@factory/droid-sdk-core/protocol/session';
import {
  TOOL_RESULT_PENDING_MARKER,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  shownHookRow,
  type Base64ImageSource,
  type ContentBlock,
  type DocumentSource,
  type FactoryDroidMessage,
  type ImageBlock,
  type TextBlock,
  type ToolResultBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  JsonRpcEnvelopeSchema,
  JsonRpcMessageType,
  type JsonRpcProtocolVersionMismatchErrorData,
} from '@factory/droid-sdk-core/protocol/shared';

type ToolResultIdentityFields = {
  toolUseId?: string;
  tool_use_id?: string;
};

type ToolResultContentFields = {
  content?: ToolResultBlock['content'] | null;
};

function getToolResultToolUseId(
  block: ToolResultIdentityFields
): string | undefined {
  return block.toolUseId ?? block.tool_use_id;
}

function getToolResultBlocks(message: {
  content?: FactoryDroidMessage['content'] | string | null;
}): ToolResultBlock[] {
  if (!Array.isArray(message.content)) return [];
  return message.content.filter(
    (block): block is ToolResultBlock =>
      block.type === MessageContentBlockType.ToolResult
  );
}

function isPendingToolResultMarker(block: ToolResultContentFields): boolean {
  return block.content === TOOL_RESULT_PENDING_MARKER;
}

function buildUserMessageContentBlocks({
  text,
  content,
  images,
  files,
  trimText = false,
  includeEmptyText = true,
}: {
  text?: string;
  content?: Array<TextBlock | ImageBlock>;
  images?: Base64ImageSource[];
  files?: DocumentSource[];
  trimText?: boolean;
  includeEmptyText?: boolean;
}): ContentBlock[] {
  const blocks: ContentBlock[] = content?.length ? [...content] : [];
  const hasExplicitContent = blocks.length > 0;
  if (!hasExplicitContent) {
    for (const image of images ?? []) {
      blocks.push({ type: MessageContentBlockType.Image, source: image });
    }
  }
  for (const file of files ?? []) {
    blocks.push({ type: MessageContentBlockType.Document, source: file });
  }
  if (!hasExplicitContent) {
    const value = trimText ? text?.trim() : text;
    if (value !== undefined && (includeEmptyText || value.length > 0)) {
      blocks.push({ type: MessageContentBlockType.Text, text: value });
    }
  }
  return blocks;
}

/**
 * Partitions text into what remains once every complete `startTag`/`endTag`
 * block is cut out, and the bodies of those blocks in order. Neither side is
 * trimmed. Only a complete pair is a block: clients do not escape the text a
 * person types, so a lone opener may be the user's own words and the text
 * after it stays. A block is the innermost pair, because an earlier opener
 * with no closer of its own was typed before the harness appended its block.
 */
export function splitTaggedBlocks(
  text: string,
  startTag: string,
  endTag: string
): { text: string; bodies: string[] } {
  let output = '';
  const bodies: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(startTag, cursor);
    if (start < 0) break;
    const end = text.indexOf(endTag, start + startTag.length);
    if (end < 0) break;
    const blockStart = text.lastIndexOf(startTag, end);
    output += text.slice(cursor, blockStart);
    bodies.push(text.slice(blockStart + startTag.length, end));
    cursor = end + endTag.length;
  }
  return { text: output + text.slice(cursor), bodies };
}

/** Model-only blocks that harnesses and delegation surfaces append to user text. */
const HIDDEN_USER_TEXT_TAGS: ReadonlyArray<readonly [string, string]> = [
  [SYSTEM_REMINDER_START, SYSTEM_REMINDER_END],
  [SYSTEM_NOTIFICATION_START, SYSTEM_NOTIFICATION_END],
  ...[
    'remote-delegation-instructions',
    'user-delegation-instructions',
    'slack-thread',
    'slack-image-manifest',
    'teams-conversation',
  ].map((tag) => [`<${tag}>`, `</${tag}>`] as const),
];

export function stripHiddenUserTextTags(text: string): string {
  return HIDDEN_USER_TEXT_TAGS.reduce(
    (current, [startTag, endTag]) =>
      splitTaggedBlocks(current, startTag, endTag).text,
    text
  );
}

const BASH_RESULT_OPENING = '{"type":"bash_result",';

/**
 * Whether a message is a stored bash-mode result: a user message whose whole
 * content, a string or one text block, opens and closes as the JSON bash mode
 * writes. It shows in the transcript without being a prompt or running a turn.
 * Readers ask on every derivation, so this decodes nothing and its cost does
 * not grow with what the command printed; typed text with the same opening
 * and closing matches too.
 */
export function isBashResultMessage(message: {
  role: string;
  content?: unknown;
}): boolean {
  if (message.role !== MessageRole.User) return false;
  const { content } = message;
  const block: Partial<TextBlock> | null | undefined =
    Array.isArray(content) && content.length === 1 ? content[0] : undefined;
  const text =
    typeof content === 'string'
      ? content
      : block?.type === MessageContentBlockType.Text
        ? block.text
        : undefined;
  return (
    typeof text === 'string' &&
    text.startsWith(BASH_RESULT_OPENING) &&
    text.endsWith('}')
  );
}

function hasHiddenUserTextTag(text: string): boolean {
  for (const [startTag] of HIDDEN_USER_TEXT_TAGS) {
    if (text.includes(startTag)) return true;
  }
  return false;
}

function isPersistedHookMessage(
  message: Pick<
    FactoryDroidMessage,
    'hookEventName' | 'hookCommands' | 'hookStatus'
  >
): boolean {
  return Boolean(
    message.hookEventName && message.hookCommands && message.hookStatus
  );
}

/**
 * The content a user sees for a message: hidden tagged sections removed from
 * user text. Returns `message.content` itself when nothing is hidden. A
 * bash-mode result is not text a person wrote: tags in it are the command's
 * and its output's own, so it shows whole.
 */
export function visibleMessageContent(
  message: FactoryDroidMessage
): ContentBlock[] {
  const { content } = message;
  if (!Array.isArray(content)) return [];
  if (message.role === MessageRole.Assistant || isBashResultMessage(message)) {
    return content;
  }
  let visible: ContentBlock[] | undefined;
  for (let index = 0; index < content.length; index++) {
    const block = content[index]!;
    if (
      block.type !== MessageContentBlockType.Text ||
      !hasHiddenUserTextTag(block.text)
    ) {
      visible?.push(block);
      continue;
    }
    visible ??= content.slice(0, index);
    const text = stripHiddenUserTextTags(block.text).trim();
    if (text) visible.push({ ...block, text });
  }
  return visible ?? content;
}

// Vitest sets NODE_ENV to 'test'. Production skips the freeze: it walks every
// content block on each streamed update, and a mutation no test reaches must
// not start throwing for users.
const freezeMessages =
  typeof process !== 'undefined' && process.env.NODE_ENV === 'test';

/**
 * Under test, freezes a message shared by identity (a stored message or a
 * cached projection) down to its content blocks, so an in-place edit throws
 * instead of leaking into every snapshot and projection that shares it.
 */
export function freezeMessage(
  message: FactoryDroidMessage
): FactoryDroidMessage {
  if (!freezeMessages) return message;
  if (Array.isArray(message.content)) {
    message.content.forEach((block) => Object.freeze(block));
    Object.freeze(message.content);
  }
  return Object.freeze(message);
}

// Keyed by the immutable source message, so a stripped message keeps its
// identity for as long as its source does.
const strippedMessages = new WeakMap<
  FactoryDroidMessage,
  FactoryDroidMessage
>();

function visibleMessage(
  message: FactoryDroidMessage,
  hooks: Pick<FactoryDroidMessage, 'hookCommands' | 'hookResults'>
): FactoryDroidMessage {
  const stripped = strippedMessages.get(message);
  if (stripped) return stripped;
  const content = visibleMessageContent(message);
  const narrowed =
    (hooks.hookResults?.length ?? 0) !== (message.hookResults?.length ?? 0);
  if (content === message.content && !narrowed) return message;
  const visible = freezeMessage({
    ...message,
    content,
    ...(narrowed && {
      hookCommands: hooks.hookCommands,
      hookResults: hooks.hookResults,
    }),
  });
  strippedMessages.set(message, visible);
  return visible;
}

/**
 * The messages a user sees, in order, each hook row as `shownHookRow` shows
 * it. Messages are treated as immutable: one with nothing to hide is returned
 * as is, and a stripped one maps to the same projection for as long as its
 * source object lives, so an unchanged message keeps its identity across calls.
 */
function filterMessagesForUI(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  const visible: FactoryDroidMessage[] = [];
  for (const message of messages) {
    const hooks = isPersistedHookMessage(message)
      ? shownHookRow(message)
      : message;
    if (
      ('hiddenFromUserViews' in message &&
        message.hiddenFromUserViews === true) ||
      (message.visibility ?? MessageVisibility.Both) ===
        MessageVisibility.LLMOnly ||
      hooks === undefined
    ) {
      continue;
    }
    const shown = visibleMessage(message, hooks);
    if (shown.content.length > 0 || isPersistedHookMessage(shown)) {
      visible.push(shown);
    }
  }
  return visible;
}

function sumTokenUsage(values: Iterable<Partial<TokenUsage>>): TokenUsage {
  const total: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    thinkingTokens: 0,
    factoryCredits: 0,
  };
  for (const value of values) {
    total.inputTokens += value.inputTokens ?? 0;
    total.outputTokens += value.outputTokens ?? 0;
    total.cacheCreationTokens += value.cacheCreationTokens ?? 0;
    total.cacheReadTokens += value.cacheReadTokens ?? 0;
    total.thinkingTokens += value.thinkingTokens ?? 0;
    total.factoryCredits =
      (total.factoryCredits ?? 0) + (value.factoryCredits ?? 0);
  }
  return total;
}

function areToolStreamingUpdatesEqual(
  left: ToolStreamingUpdate,
  right: ToolStreamingUpdate
): boolean {
  const { timestamp: _leftTimestamp, ...leftRest } = left;
  const { timestamp: _rightTimestamp, ...rightRest } = right;
  return equal(leftRest, rightRest);
}

function summarizeSessionToolUsage(messages: FactoryDroidMessage[]): {
  toolUseCount: number;
  durationMs?: number;
} {
  let toolUseCount = 0;
  let firstTimestamp: number | undefined;
  let lastTimestamp: number | undefined;
  for (const message of messages) {
    const timestamp = message.updatedAt || message.createdAt;
    if (timestamp) {
      firstTimestamp ??= timestamp;
      lastTimestamp = timestamp;
    }
    if (message.role !== MessageRole.Assistant) continue;
    for (const block of message.content) {
      if (block?.type === MessageContentBlockType.ToolUse) toolUseCount++;
    }
  }
  const durationMs =
    firstTimestamp !== undefined && lastTimestamp !== undefined
      ? lastTimestamp - firstTimestamp
      : undefined;
  return {
    toolUseCount,
    ...(durationMs && durationMs > 0 ? { durationMs } : {}),
  };
}

function hasSubagentSessionTag(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  return tags?.some((tag) => tag.name === SESSION_TAG_SUBAGENT) ?? false;
}

function getSubagentCallingMetadata(tags: SessionTag[] | undefined): {
  callingSessionId?: string;
  callingToolUseId?: string;
} {
  const metadata = tags?.find(
    (tag) => tag.name === SESSION_TAG_SUBAGENT
  )?.metadata;
  return {
    callingSessionId: metadata?.callingSessionId,
    callingToolUseId: metadata?.callingToolUseId,
  };
}

function machineTypeToMachineConnectionType(
  machineType: MachineType
): MachineConnectionType {
  switch (machineType) {
    case MachineType.Computer:
      return MachineConnectionType.Computer;
    case MachineType.Local:
      return MachineConnectionType.TUI;
    case MachineType.Ephemeral:
      return MachineConnectionType.Workspace;
    default: {
      const exhaustive: never = machineType;
      return exhaustive;
    }
  }
}

function hasDecoupledInteractionSettings(settings: {
  interactionMode?: unknown;
  autonomyLevel?: unknown;
}): boolean {
  return (
    settings.interactionMode !== undefined ||
    settings.autonomyLevel !== undefined
  );
}

function getPermissionToolInputForDisplay(tool: {
  confirmationType: string;
  details?: Record<string, unknown>;
  toolInput: Record<string, unknown>;
}): Record<string, unknown> {
  const merge = (fallbacks: Record<string, unknown>) => {
    const result = { ...tool.toolInput };
    for (const [key, value] of Object.entries(fallbacks)) {
      if (
        typeof value === 'string' &&
        value.length > 0 &&
        (typeof result[key] !== 'string' || result[key].length === 0)
      ) {
        result[key] = value;
      }
    }
    return result;
  };
  if (
    tool.confirmationType === ToolConfirmationType.ExitSpecMode &&
    tool.details?.type === ToolConfirmationType.ExitSpecMode
  ) {
    return merge({ plan: tool.details.plan, title: tool.details.title });
  }
  if (
    tool.confirmationType === ToolConfirmationType.ProposeMission &&
    tool.details?.type === ToolConfirmationType.ProposeMission
  ) {
    return merge({
      proposal: tool.details.proposal,
      title: tool.details.title,
    });
  }
  return { ...tool.toolInput };
}

const JsonRpcEnvelopePeekSchema = JsonRpcEnvelopeSchema.partial()
  .extend({
    type: z.nativeEnum(JsonRpcMessageType).optional(),
    method: z.string().optional(),
    id: z.string().nullable().optional(),
  })
  .passthrough();

function inspectJsonRpcEnvelope(message: unknown): {
  envelope: z.infer<typeof JsonRpcEnvelopePeekSchema> | null;
  protocolVersionMismatch: JsonRpcProtocolVersionMismatchErrorData | null;
} {
  const result = JsonRpcEnvelopePeekSchema.safeParse(message);
  if (!result.success) {
    return { envelope: null, protocolVersionMismatch: null };
  }
  const envelope = result.data;
  const protocolVersionMismatch =
    envelope.factoryProtocolVersion !== undefined &&
    envelope.factoryProtocolVersion !== FACTORY_PROTOCOL_VERSION
      ? {
          localFactoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          peerFactoryProtocolVersion: envelope.factoryProtocolVersion,
          messageType: envelope.type,
          method: envelope.method,
          requestId: envelope.id,
        }
      : null;
  return { envelope, protocolVersionMismatch };
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(typeof error === 'string' ? error : JSON.stringify(error));
}

const defaultDaemonHelpers = {
  areToolStreamingUpdatesEqual,
  buildUserMessageContentBlocks,
  filterMessagesForUI,
  getPermissionToolInputForDisplay,
  getSubagentCallingMetadata,
  getToolResultBlocks,
  getToolResultToolUseId,
  hasDecoupledInteractionSettings,
  hasSubagentSessionTag,
  inspectJsonRpcEnvelope,
  isPendingToolResultMarker,
  isPersistedHookMessage,
  machineTypeToMachineConnectionType,
  sumTokenUsage,
  summarizeSessionToolUsage,
  toError,
};
export { defaultDaemonHelpers };
