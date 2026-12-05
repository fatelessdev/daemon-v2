import { isBashResultMessage } from '@factory/daemon-sdk';
import {
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageVisibility,
  formatMessageAuthorName,
  getSessionRename,
  isSystemNotice,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { shouldFilterTextBlock } from '@factory/utils/messages';

import { convertBase64ImagesToAttachments } from '@/exec/imageAttachments';
import { MessageRole, MessageType } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { getI18n } from '@/i18n';
import type { DeriveCliMessagesOptions } from '@/utils/types';

type UiAnnotatedFactoryDroidMessage = FactoryDroidMessage & {
  messageType?: MessageType;
  transient?: boolean;
};

export function textRowIdentity(
  messageId: string,
  ordinal: number
): Pick<HistoryMessage, 'id' | 'sourceMessageId'> {
  return { id: `${messageId}-text-${ordinal}`, sourceMessageId: messageId };
}

export function deriveVisibleTextHistoryMessages(
  msg: UiAnnotatedFactoryDroidMessage,
  renameNoun: DeriveCliMessagesOptions['renameNoun'] = 'session'
): HistoryMessage[] {
  if (msg.role !== 'user' && msg.role !== 'system') {
    return [];
  }

  const visibility = msg.visibility || MessageVisibility.Both;

  const sessionRename = getSessionRename(msg);
  if (sessionRename) {
    const i18n = getI18n();
    return [
      {
        ...textRowIdentity(msg.id, 0),
        role: MessageRole.System,
        content: i18n.t(
          renameNoun === 'workstream'
            ? 'common:conversation.workstreamRenamed'
            : 'common:conversation.sessionRenamed',
          {
            name:
              (msg.author && formatMessageAuthorName(msg.author)) ??
              i18n.t('common:conversation.someone'),
            title: sessionRename.title,
          }
        ),
        messageType: MessageType.SessionRename,
        visibility,
      },
    ];
  }

  const messageType = msg.messageType ?? MessageType.Text;
  const uiRole =
    msg.role === 'system' ||
    isSystemNotice(msg) ||
    visibility === MessageVisibility.UserOnly
      ? MessageRole.System
      : MessageRole.User;

  const images = convertBase64ImagesToAttachments(
    msg.content.flatMap((block) =>
      block.type === MessageContentBlockType.Image ? [block.source] : []
    )
  ).map((image, i) => ({
    ...image,
    id: `${msg.id}-img-${i}`,
    filename: `Image ${i + 1}`,
  }));
  // A bash-mode result's tags are its command's own output, not hidden context.
  const filterHiddenTags = !isBashResultMessage(msg);
  const texts = msg.content.flatMap((block) =>
    block.type === MessageContentBlockType.Text &&
    !(filterHiddenTags && shouldFilterTextBlock(block.text))
      ? [block.text]
      : []
  );
  // Only a user's row draws images in the chat, on its first one, so a
  // prompt with nothing else to show still gets that row.
  if (texts.length === 0 && images.length > 0 && uiRole === MessageRole.User) {
    texts.push('');
  }

  return texts.map((content, ordinal): HistoryMessage => ({
    // Counts emitted rows, not content-block positions, so filtered and
    // non-text blocks do not consume a text-row ordinal.
    ...textRowIdentity(msg.id, ordinal),
    role: uiRole,
    content,
    messageType,
    visibility,
    interactionMode: msg.interactionMode,
    transient: msg.transient,
    ...(msg.sender && { sender: msg.sender }),
    ...(msg.hookRowId !== undefined && { hookRowId: msg.hookRowId }),
    ...(ordinal === 0 && images.length > 0 ? { images } : {}),
  }));
}
