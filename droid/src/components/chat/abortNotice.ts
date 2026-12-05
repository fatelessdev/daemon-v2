import {
  ABORT_NOTICE_DISPLAY_TEXT,
  ABORT_NOTICE_TEXT,
  LEGACY_ABORT_NOTICE_TEXT,
} from '@/components/chat/constants';
import type { HistoryMessage } from '@/hooks/types';

function isAbortNoticeText(text: string): boolean {
  return text === ABORT_NOTICE_TEXT || text === LEGACY_ABORT_NOTICE_TEXT;
}

/**
 * Whether a message is the notice an interrupted turn leaves, in every view:
 * it reads as the notice, no other session sent it, and it is not a reply
 * still streaming, whose text so far may only begin as the notice does.
 */
export function isAbortNoticeMessage(
  message: Pick<HistoryMessage, 'content'> &
    Partial<Pick<HistoryMessage, 'sender' | 'isStreaming'>>
): boolean {
  return (
    !message.sender &&
    !message.isStreaming &&
    typeof message.content === 'string' &&
    isAbortNoticeText(message.content)
  );
}

export function getAbortNoticeDisplayText(text: string): string {
  return isAbortNoticeText(text) ? ABORT_NOTICE_DISPLAY_TEXT : text;
}
