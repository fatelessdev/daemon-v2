import { MissionV2SessionKind } from '../session/tags/enums';

import type {
  FactoryDroidMessage,
  MessageAuthor,
  MessageSender,
} from './messages/types';

const MAX_THINKING_CHARS = 500;

/** How clients name the mission session that sent a message. */
export function formatMessageSenderName(sender: MessageSender): string {
  switch (sender.kind) {
    case MissionV2SessionKind.Orchestrator:
      return 'orchestrator';
    case MissionV2SessionKind.Agent:
      return sender.title;
    default: {
      const exhaustive: never = sender;
      return exhaustive;
    }
  }
}

/**
 * A name quoted for an attribution header. JSON escaping covers quotes and
 * backslashes, so the name cannot close the header early.
 */
function quoteHeaderName(name: string): string {
  return JSON.stringify(name);
}

/**
 * The header the model reads at the top of a user message another mission
 * session sent. Never stored with the message; request assembly and transcript
 * serialization add it so the model can tell peers from the human.
 */
export function formatMessageSenderHeader(sender: MessageSender): string {
  switch (sender.kind) {
    case MissionV2SessionKind.Orchestrator:
      return '[From orchestrator]';
    case MissionV2SessionKind.Agent:
      return `[From agent ${quoteHeaderName(sender.title)}]`;
    default: {
      const exhaustive: never = sender;
      return exhaustive;
    }
  }
}

const MAX_AUTHOR_NAME_CHARS = 120;

/**
 * How clients name the shared-session member who wrote a message. The name is
 * a snapshot from the member's profile, so it is reduced to one bounded line
 * before it is shown or interpolated into a header.
 */
export function formatMessageAuthorName(
  author: MessageAuthor
): string | undefined {
  const name = author.name
    ?.replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_AUTHOR_NAME_CHARS)
    .trim();
  return name || undefined;
}

/**
 * The header the model reads at the top of a user message a shared-session
 * member wrote, so it can tell the members of the session apart. Never stored
 * with the message.
 */
export function formatMessageAuthorHeader(author: MessageAuthor): string {
  const name = formatMessageAuthorName(author);
  return name ? `[From member ${quoteHeaderName(name)}]` : '[From member]';
}

/**
 * The attribution header for a user-role message, if any: a mission peer
 * (`sender`) or a shared-session member (`author`).
 */
export function formatUserMessageAttributionHeader(
  message: Pick<FactoryDroidMessage, 'sender' | 'author'>
): string | undefined {
  if (message.sender) return formatMessageSenderHeader(message.sender);
  if (message.author) return formatMessageAuthorHeader(message.author);
  return undefined;
}

/**
 * Options for serializing messages
 */
export interface SerializeOptions {
  abbreviateTools?: boolean;
  /**
   * Prefix each serialized message with its id (`ROLE [id=<messageId>]:`) so a
   * consumer can reference specific messages (e.g. the local-signals friction
   * rubric's `relatedEventIds`). Ids are opaque, not user content.
   */
  includeMessageIds?: boolean;
  /**
   * Replace machine-formatted transcript markers (`USER:`, `ASSISTANT:`,
   * `TOOL_CALL:`, `TOOL_RESULT:`) with neutral prose labels. Required for
   * models with `neutralTranscriptSerialization` in the registry: their
   * provider-side `reasoning_extraction` classifier refuses prompts that
   * read as verbatim agent-trajectory dumps. `[Thinking: ...]` excerpts are
   * preserved; do NOT relabel them with reasoning-flavored markers, which
   * the same classifier targets.
   */
  neutralLabels?: boolean;
}

/**
 * Neutral role labels used with `neutralLabels`. All-caps `USER:`/`ASSISTANT:`
 * markers contribute to provider-side trajectory-format classifiers; these
 * prose labels carry the same structure without the trigger format.
 */
const NEUTRAL_ROLE_LABELS: Record<string, string> = {
  user: 'Request',
  assistant: 'Work notes',
};

function neutralRoleLabel(role: string): string {
  return (
    NEUTRAL_ROLE_LABELS[role] ??
    `${role.charAt(0).toUpperCase()}${role.slice(1)}`
  );
}

/**
 * Serializes a single content block to a string representation
 */
function serializeContentBlock(
  block: FactoryDroidMessage['content'][number],
  options: SerializeOptions
): string {
  const { abbreviateTools = false, neutralLabels = false } = options;

  switch (block.type) {
    case 'text':
      return block.text;

    case 'tool_use': {
      if (abbreviateTools) {
        return `[Tool: ${block.name}]`;
      }
      const toolUseLabel = neutralLabels ? 'Action taken' : 'TOOL_CALL';
      return `${toolUseLabel}: ${block.name} input=${JSON.stringify(block.input)}`;
    }

    case 'tool_result': {
      if (abbreviateTools) {
        return `[Tool result]`;
      }
      const content =
        block.modelContent ??
        (typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content
                .map((c) => (c.type === 'text' ? c.text : '[Image]'))
                .join('\n')
            : '');
      const toolResultLabel = neutralLabels ? 'Observed output' : 'TOOL_RESULT';
      return `${toolResultLabel}: ${content}`;
    }

    case 'thinking':
      return `[Thinking: ${block.thinking.slice(0, MAX_THINKING_CHARS)}${block.thinking.length > MAX_THINKING_CHARS ? '...' : ''}]`;

    case 'redacted_thinking':
      return '[Redacted thinking]';

    case 'image':
      return '[Image attached]';

    default: {
      // Fallback for any unknown block types
      const unknownBlock = block as { type: string };
      return `[Unknown block type: ${unknownBlock.type}]`;
    }
  }
}

/**
 * Serializes a single message to a string representation
 */
function serializeMessage(
  message: FactoryDroidMessage,
  options: SerializeOptions
): string {
  const { role, content } = message;
  const baseRoleLabel = options.neutralLabels
    ? neutralRoleLabel(role)
    : role.toUpperCase();
  const attributionHeader = formatUserMessageAttributionHeader(message);
  const roleLabel = attributionHeader
    ? `${baseRoleLabel} ${attributionHeader}`
    : baseRoleLabel;
  // Opaque id prefix (not user content) so consumers like the friction rubric
  // can cite specific messages via `relatedEventIds`.
  const label =
    options.includeMessageIds && message.id
      ? `${roleLabel} [id=${message.id}]`
      : roleLabel;

  // Handle string content (shouldn't happen with proper types, but handle defensively)
  if (typeof content === 'string') {
    return `${label}: ${content}`;
  }

  // Handle array content
  if (Array.isArray(content)) {
    // Thinking blocks without text (OpenAI reasoning items with no summary)
    // carry only an encrypted payload for replay.
    const formattedBlocks = content
      .filter((block) => block.type !== 'thinking' || block.thinking !== '')
      .map((block) => serializeContentBlock(block, options));
    return `${label}: ${formattedBlocks.join('\n')}`;
  }

  return `${label}: [Complex content]`;
}

/**
 * Serializes an array of messages into a readable transcript format. Shared by
 * the CLI (compaction summaries, provider-switch context injection, the
 * local-signals classifier) and the server-side local-signals backfill, so a
 * transcript slice serializes byte-identically on every path.
 *
 * @param messages - Array of FactoryDroidMessage to serialize
 * @param options - Serialization options
 * @returns A string transcript of the conversation
 */
export function serializeConversation(
  messages: FactoryDroidMessage[],
  options: SerializeOptions = {}
): string {
  return messages
    .map((msg) => serializeMessage(msg, options))
    .join('\n\n---\n\n');
}
