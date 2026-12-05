import { MissionV2SessionKind } from '../session/tags/enums';
import {
  STORED_TOP_LEVEL_SENDER_HEADER,
  WORK_UPDATE_SENDER_KIND,
} from './constants';
import {
  buildAgentMentionRoster,
  formatMessageAuthorName,
  formatMention,
} from './mentions';
import { MessageContentBlockType } from './messages/enums';
import { isVisibleProgressUpdate } from './messages/schemas';

import type {
  FactoryDroidMessage,
  MessageAuthor,
  MessageSender,
} from './messages/types';
import type { SerializeOptions } from './types';

const MAX_THINKING_CHARS = 500;

const TOP_LEVEL_SENDER_NAME = 'Personal Partner';

/**
 * For a sender kind this build doesn't know, which a reader that skips the
 * message schema (such as a local transcript read) can still pass in.
 */
const UNKNOWN_SENDER_NAME = 'another session';

/** How clients name the mission session that sent a message. */
export function formatMessageSenderName(sender: MessageSender): string {
  switch (sender.kind) {
    case MissionV2SessionKind.Orchestrator:
      return 'orchestrator';
    case MissionV2SessionKind.Agent:
      return sender.title;
    case MissionV2SessionKind.TopLevel:
      return TOP_LEVEL_SENDER_NAME;
    case WORK_UPDATE_SENDER_KIND:
      return sender.sessions.map(({ title }) => title).join(', ');
    default: {
      sender satisfies never;
      return UNKNOWN_SENDER_NAME;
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
    case MissionV2SessionKind.TopLevel:
      return `[From ${TOP_LEVEL_SENDER_NAME}]`;
    case WORK_UPDATE_SENDER_KIND:
      return `[Update from ${sender.sessions
        .map(({ title }) => quoteHeaderName(title))
        .join(', ')}]`;
    default: {
      sender satisfies never;
      return `[From ${UNKNOWN_SENDER_NAME}]`;
    }
  }
}

/**
 * The header written into a stored message for a reader that predates the
 * sender kind. A top-level session keeps the header's earlier name there:
 * older readers recognise only that one, and would otherwise take the message
 * for a person's.
 * TODO(DLG-796): Remove this special case once daemons below protocol 1.372.0
 * age out and every reader recognises '[From Personal Partner]'.
 */
function formatStoredMessageSenderHeader(sender: MessageSender): string {
  return sender.kind === MissionV2SessionKind.TopLevel
    ? STORED_TOP_LEVEL_SENDER_HEADER
    : formatMessageSenderHeader(sender);
}

/**
 * A message's text with its sender's header written in, the form a reader
 * that predates the sender kind stores instead of the sender field.
 */
export function withMessageSenderHeader(
  sender: MessageSender,
  text: string
): string {
  return `${formatStoredMessageSenderHeader(sender)}\n\n${text}`;
}

/**
 * A message's content with its sender's header written into the first text
 * block, or in a text block of its own when the message starts with
 * something else, such as an image.
 */
export function withMessageSenderHeaderInContent<
  Block extends { type: string; text?: unknown },
>(
  sender: MessageSender,
  content: readonly Block[]
): (Block | { type: MessageContentBlockType.Text; text: string })[] {
  const [first, ...rest] = content;
  if (
    first?.type === MessageContentBlockType.Text &&
    typeof first.text === 'string'
  ) {
    return [
      { ...first, text: withMessageSenderHeader(sender, first.text) },
      ...rest,
    ];
  }
  return [
    {
      type: MessageContentBlockType.Text,
      text: formatStoredMessageSenderHeader(sender),
    },
    ...content,
  ];
}

/**
 * The header the model reads at the top of a user message a shared-session
 * member wrote, so it can tell the members of the session apart. A stamped
 * member is named by the mention a reply writes for them (`formatMention`),
 * so two members with one name stay apart in every transcript the model
 * reads, a request or a summarized history alike. Read from the message
 * alone, so a row's header never changes once sent. Never stored with the
 * message.
 */
export function formatMessageAuthorHeader(author: MessageAuthor): string {
  const [member] = author.sharedSessionMember
    ? buildAgentMentionRoster([author]).members
    : [];
  if (member) return `[From member ${formatMention(member)}]`;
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
      // A progress update is text the user read, not reasoning to excerpt.
      if (isVisibleProgressUpdate(block)) return block.thinking;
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
