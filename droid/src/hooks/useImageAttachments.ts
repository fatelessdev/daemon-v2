/**
 * Hook for managing image attachments in chat
 */

import { useState, useCallback, useRef } from 'react';

import {
  selectComposerAttachments,
  useComposerDraftField,
} from '@/hooks/composerStore';
import type { ComposerStore } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getTuiModelConfig, modelSupportsImages } from '@/models/config';
import { getImageStorage } from '@/services/imageStorage';
import type { ChatDraftAttachments, ImageAttachment } from '@/types/types';
import {
  createEmptyChatDraftAttachments,
  replaceDraftImages,
} from '@/utils/chatDraftAttachments';
import {
  checkClipboardForImage,
  pasteImageFromClipboard,
  detectImageFilePaths,
  loadImageFromFile,
} from '@/utils/clipboard';

import type { SetStateAction } from 'react';

interface UseImageAttachmentsOptions {
  currentModel?: string;
  onWarning?: (message: string) => void;
  /**
   * Owner of the draft's attachments. An image load lands in the draft it
   * started in, even if that draft has been parked since.
   */
  composerStore: ComposerStore;
}

export function useImageAttachments({
  currentModel,
  onWarning,
  composerStore: store,
}: UseImageAttachmentsOptions) {
  const [isProcessingImage, setIsProcessingImage] = useState(false);
  const draftAttachments = useComposerDraftField(
    store,
    selectComposerAttachments
  );
  const draftImages = draftAttachments.images;
  // Counts the attachment values the store has held, so a caller can tell
  // the draft changed even before React re-renders. Read from the store, so
  // a write that skips this hook, such as a parent filling the draft, counts.
  const draftRevisionRef = useRef({
    count: 0,
    attachments: store.getState().active.attachments,
  });
  const getDraftRevision = useCallback(() => {
    const revision = draftRevisionRef.current;
    const { attachments } = store.getState().active;
    if (attachments !== revision.attachments) {
      revision.attachments = attachments;
      revision.count += 1;
    }
    return revision.count;
  }, [store]);

  // Key handlers read this, never a render's copy: a key handled before the
  // next render may have changed the attachments.
  const getDraftAttachments = useCallback(
    () => store.getState().active.attachments,
    [store]
  );

  const setDraftAttachments = useCallback(
    (value: SetStateAction<ChatDraftAttachments>) => {
      store.setAttachments(value);
    },
    [store]
  );

  const setImageAttachments = useCallback(
    (value: SetStateAction<ImageAttachment[]>) => {
      setDraftAttachments((prev) => {
        const nextImages =
          typeof value === 'function' ? value(prev.images) : value;
        return replaceDraftImages(prev, nextImages);
      });
    },
    [setDraftAttachments]
  );

  /**
   * Deletes the on-disk draft copies of `images` only. The agent saves its
   * own copy of every sent image in the same storage, and that copy's path is
   * the one the model is told about (and that compaction preserves), so
   * clearing all of storage would delete earlier turns' images out from under
   * the model.
   */
  const deleteDraftImageFiles = useCallback(
    async (images: ImageAttachment[]) => {
      const storage = getImageStorage();
      await Promise.all(images.map((image) => storage.removeImage(image.id)));
    },
    []
  );

  const addImagesToDraft = useCallback(
    async (draftId: number, images: ImageAttachment[]) => {
      const add = (prev: ChatDraftAttachments) =>
        replaceDraftImages(prev, [...prev.images, ...images]);
      // Not found when the draft left this composer (another conversation
      // took it over), so the images belong nowhere on screen.
      if (!store.setAttachmentsOf(store.liveIdOf(draftId), add)) {
        await deleteDraftImageFiles(images);
      }
    },
    [deleteDraftImageFiles, store]
  );

  /**
   * Handle image paste from clipboard
   */
  const handleImagePaste = useCallback(
    async (draftId: number): Promise<boolean> => {
      let releaseDraft: (() => void) | undefined;
      try {
        // Check if clipboard contains an image before showing any processing UI.
        // This avoids a brief "Processing image..." flash when pasting text.
        const clipboardInfo = await checkClipboardForImage();

        if (!clipboardInfo.hasImage) {
          if (clipboardInfo.error) {
            onWarning?.(
              getI18n().t('common:imageAttachment.failedClipboard', {
                error: clipboardInfo.error,
              })
            );
          }
          return false; // No image in clipboard
        }

        setIsProcessingImage(true);

        // Check if current model supports images
        if (currentModel && !modelSupportsImages(currentModel)) {
          const config = getTuiModelConfig(currentModel);
          onWarning?.(
            getI18n().t('common:imageAttachment.modelNoImageSupport', {
              model: config.shortDisplayName,
            })
          );
          return false;
        }

        releaseDraft = store.holdForLoad(store.liveIdOf(draftId));
        // Extract and save the image
        const result = await pasteImageFromClipboard();

        if (result.success && result.image) {
          await addImagesToDraft(draftId, [result.image]);
          return true; // Image successfully pasted
        }

        if (!result.success && result.error) {
          onWarning?.(
            getI18n().t('common:imageAttachment.failedClipboard', {
              error: result.error,
            })
          );
        }

        return false;
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : getI18n().t('common:imageAttachment.unknownPasteError');
        onWarning?.(
          getI18n().t('common:imageAttachment.failedClipboard', {
            error: message,
          })
        );
        return false;
      } finally {
        releaseDraft?.();
        setIsProcessingImage(false);
      }
    },
    [currentModel, onWarning, addImagesToDraft]
  );

  /**
   * Remove an attached image
   */
  const removeImage = useCallback(
    async (imageId: string) => {
      // Remove from storage
      await getImageStorage().removeImage(imageId);

      setImageAttachments((prev) => prev.filter((img) => img.id !== imageId));
    },
    [setImageAttachments]
  );

  /**
   * Clear image state without touching on-disk storage. This is used when a
   * message is submitted so the UI immediately reflects that images were
   * sent, while the agent can continue reading from temp files.
   */
  const clearDraftAttachmentsStateOnly = useCallback(() => {
    setDraftAttachments(createEmptyChatDraftAttachments());
  }, [setDraftAttachments]);

  // A key handled before the next render may have added an image, and a
  // send right after this must not carry what it removed, so the draft is
  // read as it is now and cleared before the slow file deletion.
  const clearDraftAttachments = useCallback(async () => {
    const { images } = getDraftAttachments();
    clearDraftAttachmentsStateOnly();
    await deleteDraftImageFiles(images);
  }, [
    getDraftAttachments,
    clearDraftAttachmentsStateOnly,
    deleteDraftImageFiles,
  ]);

  /**
   * Get formatted display text for images
   */
  const getImageDisplayText = useCallback((): string => {
    if (draftImages.length === 0) return '';

    const t = getI18n().t;
    if (draftImages.length === 1) {
      return t('common:imageAttachment.imageLabel', { index: 1 });
    }

    return draftImages
      .map((img) =>
        t('common:imageAttachment.imageLabel', { index: img.displayIndex })
      )
      .join(' ');
  }, [draftImages]);

  /**
   * Handle image file path paste (drag-and-drop)
   * Returns true if the text was an image file and was processed
   */
  const handleImageFilePathPaste = useCallback(
    async (text: string, draftId: number): Promise<boolean> => {
      // Check if current model supports images
      if (currentModel && !modelSupportsImages(currentModel)) {
        return false; // Don't interfere with text paste
      }

      setIsProcessingImage(true);
      let releaseDraft: (() => void) | undefined;

      try {
        // Check if this is one or more valid image file paths
        const detections = await detectImageFilePaths(text);

        if (!detections.every((detection) => detection.isImageFile)) {
          return false; // Not an image file, handle as normal text
        }

        const detectionError = detections.find((detection) => detection.error);
        if (detectionError?.error) {
          onWarning?.(detectionError.error);
          return false; // Error with file, insert as text
        }

        releaseDraft = store.holdForLoad(store.liveIdOf(draftId));
        const loadedImages: ImageAttachment[] = [];

        for (const detection of detections) {
          const result = await loadImageFromFile(detection.path!);

          if (result.success && result.image) {
            loadedImages.push(result.image);
            continue;
          }

          await deleteDraftImageFiles(loadedImages);

          if (!result.success && result.error) {
            const target = detection.path || text;
            onWarning?.(
              getI18n().t('common:imageAttachment.failedAttachFile', {
                path: target,
                error: result.error,
              })
            );
          }

          return false; // Failed to load, insert path as text
        }

        await addImagesToDraft(draftId, loadedImages);
        return true; // Image(s) successfully loaded
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : getI18n().t('common:imageAttachment.unknownLoadError');
        onWarning?.(
          getI18n().t('common:imageAttachment.failedAttachFile', {
            path: text,
            error: message,
          })
        );
        return false;
      } finally {
        releaseDraft?.();
        setIsProcessingImage(false);
      }
    },
    [currentModel, onWarning, addImagesToDraft, deleteDraftImageFiles]
  );

  return {
    draftAttachments,
    isProcessingImage,
    handleImagePaste,
    handleImageFilePathPaste,
    removeImage,
    clearDraftAttachments,
    clearDraftAttachmentsStateOnly,
    deleteDraftImageFiles,
    setDraftAttachments,
    getDraftAttachments,
    getDraftRevision,
    getImageDisplayText,
  };
}
