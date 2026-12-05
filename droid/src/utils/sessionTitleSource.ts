import { isBashResultMessage } from '@factory/daemon-sdk';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  isSystemNotice,
  type FactoryDroidMessage,
  type SystemNoticeMarker,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { cleanMessage } from '@factory/utils/messages';

export function isVisibleUserMessage(message: {
  role: string;
  visibility?: string;
  isUserVisible?: boolean;
}): boolean {
  if (message.isUserVisible === false) {
    return false;
  }

  return (
    message.role === MessageRole.User &&
    (message.visibility ?? MessageVisibility.Both) === MessageVisibility.Both
  );
}

export function hasVisibleUserMessage(
  messages: Array<{
    role: string;
    visibility?: string;
    isUserVisible?: boolean;
  }>
): boolean {
  return messages.some(isVisibleUserMessage);
}

type TitleSourceMessage = Pick<
  FactoryDroidMessage,
  'role' | 'visibility' | 'content' | 'literalText'
> &
  SystemNoticeMarker;

interface VisibleUserTurn {
  /** The text a user sees, with hidden blocks removed. */
  visibleText: string;
  /**
   * The same turn's text as sent, hidden blocks included. A delegated turn's
   * thread lives in those blocks, and the title model reads it as context.
   */
  rawText: string;
}

function getVisibleUserTurn(
  message: TitleSourceMessage
): VisibleUserTurn | null {
  if (
    !isVisibleUserMessage(message) ||
    isSystemNotice(message) ||
    message.literalText === true ||
    isBashResultMessage(message)
  ) {
    return null;
  }

  if (typeof message.content === 'string') {
    const cleanedContent = cleanMessage(message.content).trim();
    return cleanedContent.length > 0
      ? { visibleText: cleanedContent, rawText: message.content }
      : null;
  }

  if (!Array.isArray(message.content)) {
    return null;
  }

  const cleanedTextParts: string[] = [];
  const rawTextParts: string[] = [];
  for (const block of message.content) {
    if (block.type !== MessageContentBlockType.Text) {
      continue;
    }

    rawTextParts.push(block.text);
    const cleanedBlockText = cleanMessage(block.text).trim();
    if (cleanedBlockText.length > 0) {
      cleanedTextParts.push(cleanedBlockText);
    }
  }

  const cleanedContent = cleanedTextParts.join('\n').trim();
  return cleanedContent.length > 0
    ? { visibleText: cleanedContent, rawText: rawTextParts.join('\n') }
    : null;
}

export function getFirstVisibleUserTurn(
  messages: TitleSourceMessage[]
): VisibleUserTurn | null {
  for (const message of messages) {
    const turn = getVisibleUserTurn(message);
    if (turn) {
      return turn;
    }
  }

  return null;
}

export function getFirstVisibleUserText(
  messages: TitleSourceMessage[]
): string | null {
  return getFirstVisibleUserTurn(messages)?.visibleText ?? null;
}
