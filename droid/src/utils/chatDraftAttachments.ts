import type {
  ChatDraftAttachments,
  ChatSubmitOptions,
  ImageAttachment,
} from '@/types/types';

import type { DocumentSource } from '@factory/droid-sdk-core/protocol/sessionV2';

export function createEmptyChatDraftAttachments(): ChatDraftAttachments {
  return {
    images: [],
    files: [],
  };
}

function normalizeImageDisplayIndexes(
  images: ImageAttachment[]
): ImageAttachment[] {
  return images.map((image, index) => ({
    ...image,
    displayIndex: index + 1,
  }));
}

export function buildChatDraftAttachments({
  images = [],
  files = [],
}: {
  images?: ImageAttachment[];
  files?: DocumentSource[];
} = {}): ChatDraftAttachments {
  return {
    images: normalizeImageDisplayIndexes(images),
    files,
  };
}

export function replaceDraftImages(
  attachments: ChatDraftAttachments,
  images: ImageAttachment[]
): ChatDraftAttachments {
  return {
    ...attachments,
    images: normalizeImageDisplayIndexes(images),
  };
}

export function hasChatDraftAttachments(
  attachments: ChatDraftAttachments
): boolean {
  return attachments.images.length > 0 || attachments.files.length > 0;
}

export function withDraftAttachmentFiles(
  options: ChatSubmitOptions | undefined,
  attachments: ChatDraftAttachments
): ChatSubmitOptions | undefined {
  if (attachments.files.length === 0) {
    return options;
  }

  return {
    ...options,
    files: attachments.files,
  };
}
