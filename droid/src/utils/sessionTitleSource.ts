import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  type FactoryDroidMessage,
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

function getVisibleUserText(
  message: Pick<FactoryDroidMessage, 'role' | 'visibility' | 'content'>
): string | null {
  if (!isVisibleUserMessage(message)) {
    return null;
  }

  if (typeof message.content === 'string') {
    const cleanedContent = cleanMessage(message.content).trim();
    return cleanedContent.length > 0 ? cleanedContent : null;
  }

  if (!Array.isArray(message.content)) {
    return null;
  }

  const cleanedTextParts: string[] = [];
  for (const block of message.content) {
    if (block.type !== MessageContentBlockType.Text) {
      continue;
    }

    const cleanedBlockText = cleanMessage(block.text).trim();
    if (cleanedBlockText.length > 0) {
      cleanedTextParts.push(cleanedBlockText);
    }
  }

  const cleanedContent = cleanedTextParts.join('\n').trim();
  return cleanedContent.length > 0 ? cleanedContent : null;
}

export function getFirstVisibleUserText(
  messages: Array<Pick<FactoryDroidMessage, 'role' | 'visibility' | 'content'>>
): string | null {
  for (const message of messages) {
    const text = getVisibleUserText(message);
    if (text) {
      return text;
    }
  }

  return null;
}
