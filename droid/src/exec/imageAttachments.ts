import { promises as fs } from 'fs';
import path from 'path';

import { normalizeImageMediaType } from '@factory/droid-core/messages/utils';

import { getImageStorage, ImageStorageService } from '@/services/imageStorage';
import type { ImageAttachment } from '@/types/types';
import { generateUUID } from '@/utils/uuid';

import type { Base64ImageSource } from '@factory/droid-sdk-core/protocol/sessionV2';

function convertAttachmentsToBase64ImagesWithData(
  images: ImageAttachment[] | undefined,
  getData: (image: ImageAttachment) => string
): Base64ImageSource[] | undefined {
  const base64Images = images
    ?.filter((image) => image.base64Data)
    .map((image) => ({
      type: 'base64' as const,
      data: getData(image),
      mediaType: normalizeImageMediaType(image.mimeType) ?? 'image/png',
    }));

  return base64Images && base64Images.length > 0 ? base64Images : undefined;
}

export function convertAttachmentsToBase64Images(
  images?: ImageAttachment[]
): Base64ImageSource[] | undefined {
  return convertAttachmentsToBase64ImagesWithData(
    images,
    (image) => image.base64Data ?? ''
  );
}

export function getImageMediaTypeFromPath(
  imagePath: string
): Base64ImageSource['mediaType'] {
  const extension = path.extname(imagePath).toLowerCase();
  if (extension === '.jpg' || extension === '.jpeg') {
    return 'image/jpeg';
  }
  if (extension === '.gif') {
    return 'image/gif';
  }
  if (extension === '.webp') {
    return 'image/webp';
  }
  return 'image/png';
}

/**
 * Read local image files into inline base64 image sources. Used when the
 * receiving daemon is not on this machine, so path-based attachments would
 * not resolve on its filesystem.
 */
export async function loadImagePathsAsBase64Images(
  imagePaths?: string[]
): Promise<Base64ImageSource[] | undefined> {
  if (!imagePaths?.length) {
    return undefined;
  }
  return Promise.all(
    imagePaths.map(async (imagePath) => ({
      type: 'base64' as const,
      data: (await fs.readFile(imagePath)).toString('base64'),
      mediaType: getImageMediaTypeFromPath(imagePath),
    }))
  );
}

export function convertAttachmentsToPlaceholderBase64Images(
  images?: ImageAttachment[]
): Base64ImageSource[] | undefined {
  return convertAttachmentsToBase64ImagesWithData(images, () => '');
}

export function convertBase64ImagesToAttachments(
  images: Base64ImageSource[]
): ImageAttachment[] {
  if (!images || images.length === 0) {
    return [];
  }

  return images.map((img, index) => ({
    id: generateUUID(),
    filename: `image-${index + 1}`,
    path: '',
    size: Math.ceil((img.data.length * 3) / 4),
    mimeType: img.mediaType,
    base64Data: img.data,
    displayIndex: index + 1,
  }));
}

export async function convertBase64ImagesToStoredAttachments(
  images: Base64ImageSource[]
): Promise<ImageAttachment[]> {
  if (!images || images.length === 0) {
    return [];
  }

  const imageStorage = getImageStorage();
  return Promise.all(
    images.map(async (img, index) => {
      const extension =
        ImageStorageService.getExtensionFromMimeType(img.mediaType) ?? 'png';
      const attachment = await imageStorage.saveImage(
        Buffer.from(img.data, 'base64'),
        `image-${index + 1}.${extension}`,
        img.mediaType
      );
      return {
        ...attachment,
        displayIndex: index + 1,
      };
    })
  );
}
