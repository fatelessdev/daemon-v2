import { MAX_MESSAGE_REACTION_EMOJI } from './constants';
import {
  MessageContentBlockType,
  MessageReactionAction,
  MessageRole,
  MessageVisibility,
} from './messages/enums';
import { isSystemNotice } from './messages/schemas';

import type {
  FactoryDroidMessage,
  MessageReaction,
  MessageReactionChange,
} from './messages/types';

/**
 * Whether people may react to a stored message: a message someone sent, with
 * text or an attachment, or a Droid reply with text. Tool calls and results,
 * thinking, hook rows, harness notices, rename notices, messages another
 * mission session sent, and anything hidden from people are not. Only stored messages qualify, so a reply still streaming and a prompt
 * still queued wait until they are stored.
 */
export function isReactableMessage(
  message: Pick<
    FactoryDroidMessage,
    | 'role'
    | 'content'
    | 'visibility'
    | 'hookEventName'
    | 'hiddenFromUserViews'
    | 'sender'
    | 'sessionRename'
  > &
    Parameters<typeof isSystemNotice>[0]
): boolean {
  if (
    message.visibility === MessageVisibility.LLMOnly ||
    isSystemNotice(message) ||
    message.hookEventName !== undefined ||
    message.hiddenFromUserViews ||
    message.sessionRename !== undefined
  ) {
    return false;
  }
  const hasText = message.content.some(
    (block) =>
      block.type === MessageContentBlockType.Text && block.text.trim() !== ''
  );
  if (message.role === MessageRole.Assistant) return hasText;
  return (
    message.role === MessageRole.User &&
    message.sender === undefined &&
    (hasText ||
      message.content.some(
        (block) =>
          block.type === MessageContentBlockType.Image ||
          block.type === MessageContentBlockType.Document
      ))
  );
}

function isSameReaction(a: MessageReaction, b: MessageReaction): boolean {
  return (
    a.messageId === b.messageId && a.emoji === b.emoji && a.userId === b.userId
  );
}

/**
 * Whether `messageId` already carries {@link MAX_MESSAGE_REACTION_EMOJI}
 * different emoji and `emoji` is not one of them. An emoji already on the
 * message can always gain people.
 */
export function isMessageReactionEmojiLimitReached(
  reactions: readonly MessageReaction[],
  messageId: string,
  emoji: string
): boolean {
  const emojis = new Set(
    reactions
      .filter((reaction) => reaction.messageId === messageId)
      .map((reaction) => reaction.emoji)
  );
  return !emojis.has(emoji) && emojis.size >= MAX_MESSAGE_REACTION_EMOJI;
}

/**
 * The reactions after `change`, in the order they were added, or undefined
 * when it changes nothing: adding a reaction the person already has, or
 * taking back one they do not. A re-added reaction keeps the name it was
 * first added with.
 */
export function applyMessageReactionChange(
  reactions: readonly MessageReaction[],
  { action, messageId, emoji, userId, name }: MessageReactionChange
): MessageReaction[] | undefined {
  // Built field by field: a transcript entry passed as the change carries its
  // own type, id and timestamp, which are not part of the reaction.
  const reaction: MessageReaction = {
    messageId,
    emoji,
    userId,
    ...(name !== undefined && { name }),
  };
  const existing = reactions.some((current) =>
    isSameReaction(current, reaction)
  );
  if (action === MessageReactionAction.Add) {
    return existing ? undefined : [...reactions, reaction];
  }
  return existing
    ? reactions.filter((current) => !isSameReaction(current, reaction))
    : undefined;
}

/** The reactions a sequence of changes leaves, in the order they were added. */
export function foldMessageReactionChanges(
  changes: Iterable<MessageReactionChange>
): MessageReaction[] {
  let reactions: MessageReaction[] = [];
  for (const change of changes) {
    reactions = applyMessageReactionChange(reactions, change) ?? reactions;
  }
  return reactions;
}
