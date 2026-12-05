import type { ComposerStore, RestorablePrompt } from '@/hooks/types';
import type {
  ChatDraftAttachments,
  ChatSubmitOptions,
  ImageAttachment,
} from '@/types/types';
import { isQueuedPromptContentEmpty } from '@/utils/queuedPromptContent';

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

interface ChatDraft {
  text: string;
  attachments: ChatDraftAttachments;
}

/**
 * A prompt handed back to the composer was written before anything the user
 * has typed since, so it goes in front of that draft rather than over it, as
 * on web and desktop. Its images lead the draft's for the same reason.
 */
export function prependPromptToChatDraft(
  draft: ChatDraft,
  prompt: RestorablePrompt
): ChatDraft {
  const promptHasText = prompt.text.trim().length > 0;
  const draftHasText = draft.text.trim().length > 0;
  const text =
    promptHasText && draftHasText
      ? `${prompt.text}\n\n${draft.text}`
      : promptHasText
        ? prompt.text
        : draft.text;
  const images = prompt.images ?? [];
  return {
    text,
    attachments:
      images.length > 0
        ? buildChatDraftAttachments({
            images: [...images, ...draft.attachments.images],
            files: draft.attachments.files,
          })
        : draft.attachments,
  };
}

/**
 * Takes `prompt` back out of a draft {@link prependPromptToChatDraft} put it
 * ahead of, keeping what was typed after it. A prompt edited since stays.
 */
export function withdrawPromptFromChatDraft(
  draft: ChatDraft,
  prompt: { text: string; images?: readonly { id: string }[] },
  draftHadText: boolean
): ChatDraft {
  const prefix =
    prompt.text.trim().length === 0
      ? ''
      : draftHadText
        ? `${prompt.text}\n\n`
        : prompt.text;
  const text = draft.text.startsWith(prefix)
    ? draft.text.slice(prefix.length)
    : draft.text;
  const promptImageIds = new Set((prompt.images ?? []).map(({ id }) => id));
  return {
    text,
    attachments:
      promptImageIds.size > 0
        ? buildChatDraftAttachments({
            images: draft.attachments.images.filter(
              ({ id }) => !promptImageIds.has(id)
            ),
            files: draft.attachments.files,
          })
        : draft.attachments,
  };
}

/**
 * Puts `prompt` ahead of what `store`'s draft holds, and returns what takes
 * it back out of that draft, parked or not, now or once the store holds it
 * again.
 */
export function prependPromptToComposerStore(
  store: ComposerStore,
  prompt: RestorablePrompt
): () => void {
  if (isQueuedPromptContentEmpty(prompt)) {
    return () => undefined;
  }
  const before = store.getState().active;
  const draftHadText = before.text.trim().length > 0;
  const next = prependPromptToChatDraft(before, prompt);
  store.setText(next.text, next.text.length);
  store.setAttachments(next.attachments);
  const { id } = store.getState().active;
  // The take-back can wait for a draft that is gone for good; it keeps the
  // image ids, not the images.
  const taken = {
    text: prompt.text,
    images: prompt.images?.map((image) => ({ id: image.id })),
  };
  return () => {
    store.updateDraftWhenHeld(id, (draft) => {
      const back = withdrawPromptFromChatDraft(draft, taken, draftHadText);
      return { ...draft, ...back, cursor: back.text.length };
    });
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
