/**
 * Temporary image storage service for CLI chat
 */

import * as fs from 'fs';
import * as path from 'path';

import { v4 as uuidv4 } from 'uuid';

import { logWarn } from '@factory/logging';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';

import { ImageAttachment } from '@/types/types';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { compressImageForLLM } from '@/utils/images/compressForLLM';
import { MAX_LLM_IMAGE_SIZE_BYTES } from '@/utils/images/constants';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

/** Longest prompt-derived slug allowed in a generated-image filename. */
const GENERATED_IMAGE_SLUG_MAX_LENGTH = 48;

/**
 * Reduce a free-form name hint (the generation prompt) to a short filesystem-
 * and shell-safe slug: ASCII lowercase words joined by hyphens. Returns an
 * empty string when nothing usable remains.
 */
function slugifyImageName(nameHint: string): string {
  return nameHint
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, GENERATED_IMAGE_SLUG_MAX_LENGTH)
    .replace(/-+$/, '');
}

class ImageStorageService {
  static readonly MAX_RAW_IMAGE_SIZE_BYTES = 20 * 1024 * 1024;

  private tempDir: string;

  private images: Map<string, ImageAttachment> = new Map();

  constructor() {
    // Create a unique temp directory for this session
    const sessionId = uuidv4().substring(0, 8);
    this.tempDir = getFactoryHomeOperationalPath('temp', 'images', sessionId);
    this.ensureTempDir();
  }

  private ensureTempDir(): void {
    try {
      if (!fs.existsSync(this.tempDir)) {
        fs.mkdirSync(this.tempDir, { recursive: true });
      }
    } catch (error) {
      // Log error but don't throw - allow service to initialize
      // Image features may not work, but CLI won't crash on startup
      logWarn('Failed to create temp directory for images', {
        directory: this.tempDir,
        cause: error,
      });
    }
  }

  private getGeneratedImagesDir(): string {
    return getFactoryHomeOperationalPath('generated-images');
  }

  /**
   * Save image data to temporary storage
   */
  async saveImage(
    data: Buffer,
    originalFilename?: string,
    mimeType?: string
  ): Promise<ImageAttachment> {
    // Compress image client-side before persisting to disk to avoid
    // exceeding provider / transport limits when sending to the LLM.
    const compressed = await compressImageForLLM(data, mimeType || 'image/png');

    const finalMimeType = compressed.contentType || mimeType || 'image/jpeg';
    const id = uuidv4();
    const extension =
      ImageStorageService.getExtensionFromMimeType(finalMimeType) || 'jpg';
    const filename =
      originalFilename || `pasted-image-${Date.now()}.${extension}`;
    const filepath = path.join(this.tempDir, `${id}.${extension}`);

    // Another droid process's exit-time temp cleanup can delete this directory
    // while a long-lived process such as the daemon is still using it.
    await fs.promises.mkdir(this.tempDir, { recursive: true });
    await fs.promises.writeFile(filepath, compressed.buffer);

    // Get file stats
    const stats = await fs.promises.stat(filepath);

    // Convert to base64 for API transmission
    const base64Data = compressed.buffer.toString('base64');

    const image: ImageAttachment = {
      id,
      filename,
      path: filepath,
      size: stats.size,
      mimeType: finalMimeType,
      base64Data,
    };

    this.images.set(id, image);
    return image;
  }

  /**
   * Persist a model-generated image so the user can open it after the turn.
   * Written outside the session temp dir (which is deleted on shutdown) and
   * not tracked in the attachment map, so it survives CLI exit. The filename
   * is a readable slug of `nameHint` (the generation prompt): the path is
   * echoed to the user and passed back to the LLM when iterating on the
   * image, so it should say what the image is. Returns the absolute path.
   */
  async saveGeneratedImage(
    data: Buffer,
    mimeType: string,
    nameHint?: string
  ): Promise<string> {
    const dir = this.getGeneratedImagesDir();
    await fs.promises.mkdir(dir, { recursive: true });
    const extension =
      ImageStorageService.getExtensionFromMimeType(mimeType) || 'png';
    const baseName =
      (nameHint && slugifyImageName(nameHint)) || 'generated-image';
    // Readable names recur across turns ("a cat" twice), so suffix a counter
    // rather than overwrite; a unique id caps a pathological pile-up.
    let filepath = path.join(dir, `${baseName}.${extension}`);
    for (let attempt = 2; fs.existsSync(filepath); attempt += 1) {
      if (attempt > 100) {
        filepath = path.join(
          dir,
          `${baseName}-${uuidv4().substring(0, 8)}.${extension}`
        );
        break;
      }
      filepath = path.join(dir, `${baseName}-${attempt}.${extension}`);
    }
    await fs.promises.writeFile(filepath, data);
    return filepath;
  }

  /**
   * Get image by ID
   */
  getImage(id: string): ImageAttachment | undefined {
    return this.images.get(id);
  }

  /**
   * Get all stored images
   */
  getAllImages(): ImageAttachment[] {
    return Array.from(this.images.values());
  }

  /**
   * Remove an image from storage
   */
  async removeImage(id: string): Promise<boolean> {
    const image = this.images.get(id);
    if (!image) return false;

    try {
      await fs.promises.unlink(image.path);
      this.images.delete(id);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Clear all stored images
   */
  async clearAll(): Promise<void> {
    const promises = Array.from(this.images.values()).map(async (image) => {
      try {
        await fs.promises.unlink(image.path);
      } catch (error) {
        logWarn('Failed to clear stored image', { path: image.path, error });
      }
    });
    await Promise.all(promises);
    this.images.clear();
  }

  /**
   * Clean up temp directory on exit
   */
  async cleanup(): Promise<void> {
    await this.clearAll();
    try {
      await fs.promises.rmdir(this.tempDir);
    } catch {
      // Ignore cleanup errors
    }
  }

  static getExtensionFromMimeType(mimeType?: string): string | null {
    if (!mimeType) return null;
    const parts = mimeType.split('/');
    if (parts.length !== 2) return null;
    // Structured-syntax suffixes name the encoding, not the format:
    // image/svg+xml is an .svg file.
    return parts[1].toLowerCase().split('+')[0];
  }

  /**
   * Validate **compressed** image size for LLM usage.
   */
  static validateImageSize(sizeInBytes: number): boolean {
    return sizeInBytes <= MAX_LLM_IMAGE_SIZE_BYTES;
  }

  /**
   * Validate raw image size before attempting compression. This guards
   * against extremely large files that would be slow to process.
   */
  static validateRawImageSize(sizeInBytes: number): boolean {
    return sizeInBytes <= ImageStorageService.MAX_RAW_IMAGE_SIZE_BYTES;
  }

  /**
   * Get human-readable file size
   */
  static formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
}

// Lazy singleton instance
let imageStorageInstance: ImageStorageService | null = null;
let shutdownHookRegistered = false;

function ensureShutdownHookRegistered(): void {
  if (shutdownHookRegistered) {
    return;
  }
  shutdownHookRegistered = true;

  const shutdownCoordinator = getShutdownCoordinator();
  shutdownCoordinator.registerHook(
    'image-storage',
    async () => {
      if (imageStorageInstance) {
        await imageStorageInstance.cleanup();
      }
    },
    { priority: SHUTDOWN_HOOK_PRIORITY.ImageStorage }
  );
}

/**
 * Gets the singleton ImageStorageService instance.
 * Creates the instance and temp directories only when first accessed.
 */
export function getImageStorage(): ImageStorageService {
  if (!imageStorageInstance) {
    imageStorageInstance = new ImageStorageService();
  }
  ensureShutdownHookRegistered();
  return imageStorageInstance;
}

// Export the class for static methods
export { ImageStorageService };
