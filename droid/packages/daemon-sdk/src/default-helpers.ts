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

/** The content a user sees for a message: hidden tagged sections removed from user text. */
export function visibleMessageContent(
  message: FactoryDroidMessage
): ContentBlock[] {
  if (!Array.isArray(message.content)) return [];
  if (message.role === MessageRole.Assistant) return message.content;
  return message.content
    .map((block) => {
      if (
        block.type === MessageContentBlockType.Text &&
        HIDDEN_USER_TEXT_TAGS.some(([startTag]) =>
          block.text.includes(startTag)
        )
      ) {
        const text = stripHiddenUserTextTags(block.text).trim();
        return text ? { ...block, text } : null;
      }
      return block;
    })
    .filter((block): block is ContentBlock => block !== null);
}

function filterMessagesForUI(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  return messages
    .filter((message) => {
      if (
        'hiddenFromUserViews' in message &&
        message.hiddenFromUserViews === true
      ) {
        return false;
      }
      return (
        (message.visibility ?? MessageVisibility.Both) !==
        MessageVisibility.LLMOnly
      );
    })
    .map((message) => ({
      ...message,
      content: visibleMessageContent(message),
    }))
    .filter(
      (message) => message.content.length > 0 || isPersistedHookMessage(message)
    );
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

export const defaultDaemonHelpers = {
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
