/**
 * Hook for managing image attachments in chat
 */

import { useState, useCallback, useRef } from 'react';

import { getI18n } from '@/i18n';
import { getTuiModelConfig, modelSupportsImages } from '@/models/config';
import { getImageStorage } from '@/services/imageStorage';
import type { ChatDraftAttachments, ImageAttachment } from '@/types/types';
import {
  buildChatDraftAttachments,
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
  draftAttachments?: ChatDraftAttachments;
  setDraftAttachments?: (value: SetStateAction<ChatDraftAttachments>) => void;
}

export function useImageAttachments(options: UseImageAttachmentsOptions = {}) {
  const {
    currentModel,
    onWarning,
    draftAttachments: controlledDraftAttachments,
    setDraftAttachments: setControlledDraftAttachments,
  } = options;
  const [localDraftAttachments, setLocalDraftAttachments] =
    useState<ChatDraftAttachments>(() => createEmptyChatDraftAttachments());
  const [isProcessingImage, setIsProcessingImage] = useState(false);
  const draftAttachments = controlledDraftAttachments ?? localDraftAttachments;
  const draftImages = draftAttachments.images;
  // Counts changes as they are requested, so a caller can tell the draft
  // changed even before React re-renders with the new attachments.
  const draftRevisionRef = useRef(0);
  const getDraftRevision = useCallback(() => draftRevisionRef.current, []);

  const setDraftAttachments = useCallback(
    (value: SetStateAction<ChatDraftAttachments>) => {
      draftRevisionRef.current += 1;
      const normalize = (next: ChatDraftAttachments) =>
        buildChatDraftAttachments({
          images: next.images,
          files: next.files,
        });

      if (setControlledDraftAttachments) {
        setControlledDraftAttachments((prev) => {
          const next = typeof value === 'function' ? value(prev) : value;
          return normalize(next);
        });
        return;
      }

      setLocalDraftAttachments((prev) => {
        const next = typeof value === 'function' ? value(prev) : value;
        return normalize(next);
      });
    },
    [setControlledDraftAttachments]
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
   * Handle image paste from clipboard
   */
  const handleImagePaste = useCallback(async (): Promise<boolean> => {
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

      // Extract and save the image
      const result = await pasteImageFromClipboard();

      if (result.success && result.image) {
        const image = result.image;
        setImageAttachments((prev) => [...prev, image]);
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
      setIsProcessingImage(false);
    }
  }, [currentModel, onWarning, setImageAttachments]);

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

  const clearDraftAttachments = useCallback(async () => {
    await deleteDraftImageFiles(draftImages);
    clearDraftAttachmentsStateOnly();
  }, [deleteDraftImageFiles, draftImages, clearDraftAttachmentsStateOnly]);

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
    async (text: string): Promise<boolean> => {
      // Check if current model supports images
      if (currentModel && !modelSupportsImages(currentModel)) {
        return false; // Don't interfere with text paste
      }

      setIsProcessingImage(true);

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

        const loadedImages: ImageAttachment[] = [];

        for (const detection of detections) {
          const result = await loadImageFromFile(detection.path!);

          if (result.success && result.image) {
            loadedImages.push(result.image);
            continue;
          }

          await Promise.all(
            loadedImages.map((image) => getImageStorage().removeImage(image.id))
          );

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

        setImageAttachments((prev) => [...prev, ...loadedImages]);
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
        setIsProcessingImage(false);
      }
    },
    [currentModel, onWarning, setImageAttachments]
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
    getDraftRevision,
    getImageDisplayText,
  };
}
