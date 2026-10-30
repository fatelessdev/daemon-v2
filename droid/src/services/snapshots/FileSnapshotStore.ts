import crypto, { randomUUID } from 'crypto';
import fs from 'fs/promises';
import path from 'path';

import { z } from 'zod';

import { decodeBufferWithMetadata } from '@factory/droid-core/tools/utils';
import { logInfo, logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { renameWithRetry } from '@/agent/file-edit/utils';
import {
  CONTENT_HASH,
  PERSISTED_COUNT,
  PERSISTED_NUMBER,
} from '@/services/snapshots/constants';
import type {
  ContentStoreMetadata,
  ContentStoreStats,
  FileReplacer,
} from '@/services/snapshots/types';

const METADATA_FILENAME = '.metadata.json';

const metadataSchema = z.object({
  version: z.literal(1),
  refCounts: z.record(z.string().regex(CONTENT_HASH), PERSISTED_COUNT),
  totalSizeBytes: PERSISTED_NUMBER.nonnegative(),
  lastGCAt: PERSISTED_NUMBER,
});

function hashOf(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') throw error;
    return [];
  }
}

/**
 * Serializes replacements of one file. Each queued task runs after every
 * earlier task has settled and serializes its data only then, so the newest
 * state is what lands; `replace` writes through a sibling temp file and a
 * rename, so the file is never torn. A failed task rejects only its caller.
 */
export function createFileReplacer(file: string): FileReplacer {
  let queue: Promise<unknown> = Promise.resolve();
  const replace = async (data: string): Promise<void> => {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, data);
      await renameWithRetry(temp, file);
    } catch (error) {
      await fs.rm(temp, { force: true });
      throw error;
    }
  };
  return (task) => {
    const result = queue.then(() => task(replace));
    queue = result.catch(() => undefined);
    return result;
  };
}

/**
 * Content-addressable storage for file snapshots.
 *
 * Files are stored by their SHA-256 hash in a sharded directory structure
 * (first 2 characters of hash as subdirectory) for efficient filesystem access.
 *
 * Reference counting enables safe garbage collection of unreferenced content.
 */
export class FileSnapshotStore {
  private baseDir: string;

  private metadata: ContentStoreMetadata;

  private metadataPath: string;

  private writeMetadata: FileReplacer;

  private initialized = false;

  private loaded = false;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
    this.metadataPath = path.join(baseDir, METADATA_FILENAME);
    this.writeMetadata = createFileReplacer(this.metadataPath);
    this.metadata = this.createEmptyMetadata();
  }

  private createEmptyMetadata(): ContentStoreMetadata {
    return {
      version: 1,
      refCounts: {},
      totalSizeBytes: 0,
      lastGCAt: Date.now(),
    };
  }

  /**
   * Initialize the store, creating directories and loading existing metadata.
   * Resolves to whether valid metadata was loaded. A missing or corrupt file
   * starts from the content on disk instead (see pinExistingContent), while
   * any other read failure rejects, since fresh refcounts would later
   * overwrite the real ones.
   */
  async initialize(): Promise<boolean> {
    if (this.initialized) return this.loaded;

    await fs.mkdir(this.baseDir, { recursive: true });

    let content: string | undefined;
    try {
      content = await fs.readFile(this.metadataPath, 'utf-8');
    } catch (error) {
      if (getErrorCode(error) !== 'ENOENT') throw error;
    }
    if (content !== undefined) {
      try {
        this.metadata = metadataSchema.parse(JSON.parse(content));
        this.loaded = true;
        logInfo('[FileSnapshotStore] Loaded existing metadata', {
          fileCount: Object.keys(this.metadata.refCounts).length,
        });
      } catch (error) {
        logWarn('[FileSnapshotStore] Corrupted metadata, starting fresh', {
          cause: error,
        });
      }
    }
    if (!this.loaded) {
      await this.pinExistingContent();
    }

    this.initialized = true;
    return this.loaded;
  }

  /**
   * Without metadata, every file in the store belongs to manifests whose
   * references were never counted. Each gets one reference that nothing
   * releases, so a reset leaks their bytes rather than freeing them under a
   * holder. Only a file whose bytes hash to its name is pinned: a torn file
   * left by a failed write is not, so the next storeContent of that hash
   * writes the bytes again instead of deduplicating against it. The pins
   * persist with the first commit; until then a restart scans again. Only a
   * missing directory or file means nothing to pin: any other failure
   * rejects, since an omitted owner is an undercount.
   */
  private async pinExistingContent(): Promise<void> {
    const metadata = this.createEmptyMetadata();
    let mismatched = 0;
    for (const shard of await listDir(this.baseDir)) {
      if (!/^[a-f0-9]{2}$/.test(shard)) continue;
      for (const name of await listDir(path.join(this.baseDir, shard))) {
        const hash = shard + name;
        if (!CONTENT_HASH.test(hash)) continue;
        let bytes: Buffer;
        try {
          bytes = await fs.readFile(this.contentPath(hash));
        } catch (error) {
          if (getErrorCode(error) === 'ENOENT') continue;
          throw error;
        }
        if (hashOf(bytes) !== hash) {
          mismatched++;
          continue;
        }
        metadata.refCounts[hash] = 1;
        metadata.totalSizeBytes += bytes.length;
      }
    }
    const fileCount = Object.keys(metadata.refCounts).length;
    if (fileCount > 0 || mismatched > 0) {
      logWarn('[FileSnapshotStore] Pinned stored content without metadata', {
        fileCount,
        skippedCount: mismatched,
      });
    }
    this.metadata = metadata;
  }

  /**
   * Store content and return its SHA-256 hash.
   * Automatically deduplicates identical content.
   */
  async storeContent(content: string | Buffer): Promise<string> {
    this.ensureInitialized();

    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const hash = hashOf(buffer);

    return this.commit(async (next) => {
      const count = next.refCounts[hash];
      // A zero count may have lost its bytes to a cleanup whose metadata
      // write failed, so they are written again.
      if (!count) {
        const filePath = this.contentPath(hash);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, buffer);
      }
      if (count === undefined) {
        next.totalSizeBytes += buffer.length;
      }
      next.refCounts[hash] = (count ?? 0) + 1;
      return hash;
    });
  }

  /**
   * Retrieve content by its hash.
   * Returns null if content doesn't exist.
   */
  async getContent(hash: string): Promise<string | null> {
    const buffer = await this.getContentBuffer(hash);
    if (buffer === null) {
      return null;
    }
    // BOM-aware decode (UTF-16LE/BE and UTF-8) so non-UTF-8 snapshots aren't
    // corrupted when previewed/diffed. Raw restores use getContentBuffer().
    return (await decodeBufferWithMetadata(buffer)).content;
  }

  /**
   * Retrieve content by its hash as raw bytes.
   * Returns null if content doesn't exist.
   */
  async getContentBuffer(hash: string): Promise<Buffer | null> {
    this.ensureInitialized();

    if (!CONTENT_HASH.test(hash)) {
      return null;
    }

    try {
      return await fs.readFile(this.contentPath(hash));
    } catch {
      return null;
    }
  }

  /**
   * Check if content exists in the store.
   */
  async hasContent(hash: string): Promise<boolean> {
    this.ensureInitialized();

    if (!CONTENT_HASH.test(hash)) {
      return false;
    }

    try {
      await fs.access(this.contentPath(hash));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Get the reference count for a content hash.
   */
  async getRefCount(hash: string): Promise<number> {
    this.ensureInitialized();
    return this.metadata.refCounts[hash] ?? 0;
  }

  /**
   * Decrement the reference count for a content hash, never below zero.
   * Does not delete the content - use cleanup() for that.
   */
  async decrementRef(hash: string): Promise<void> {
    this.ensureInitialized();

    await this.commit((next) => {
      const count = next.refCounts[hash];
      if (count !== undefined) {
        next.refCounts[hash] = Math.max(0, count - 1);
      }
    });
  }

  /**
   * Garbage collect content with zero references.
   * Returns the number of files deleted and bytes freed.
   */
  async cleanup(): Promise<{ deletedCount: number; freedBytes: number }> {
    this.ensureInitialized();

    const result = await this.commit(async (next) => {
      let deletedCount = 0;
      let freedBytes = 0;
      for (const [hash, refCount] of Object.entries(next.refCounts)) {
        if (refCount !== 0) continue;
        const filePath = this.contentPath(hash);
        let size = 0;
        try {
          ({ size } = await fs.stat(filePath));
          await fs.unlink(filePath);
          await this.removeEmptyDir(path.dirname(filePath));
        } catch (error) {
          // The entry stays until its bytes are gone, so a later run retries.
          if (getErrorCode(error) !== 'ENOENT') {
            logWarn('[FileSnapshotStore] Failed to delete content', {
              key: hash,
              cause: error,
            });
            continue;
          }
        }
        delete next.refCounts[hash];
        deletedCount++;
        freedBytes += size;
      }
      next.totalSizeBytes = Math.max(0, next.totalSizeBytes - freedBytes);
      next.lastGCAt = Date.now();
      return { deletedCount, freedBytes };
    });

    if (result.deletedCount > 0) {
      logInfo('[FileSnapshotStore] Garbage collection completed', {
        count: result.deletedCount,
        size: result.freedBytes,
      });
    }

    return result;
  }

  /**
   * Get storage statistics.
   */
  async getStats(): Promise<ContentStoreStats> {
    this.ensureInitialized();

    const uniqueHashes = Object.keys(this.metadata.refCounts).length;

    return {
      totalSizeBytes: this.metadata.totalSizeBytes,
      fileCount: uniqueHashes,
      uniqueHashes,
    };
  }

  private contentPath(hash: string): string {
    return path.join(this.baseDir, hash.slice(0, 2), hash.slice(2));
  }

  private async removeEmptyDir(dir: string): Promise<void> {
    try {
      await fs.rmdir(dir);
    } catch (error) {
      if (getErrorCode(error) !== 'ENOTEMPTY') {
        logWarn('[FileSnapshotStore] Failed to remove empty subdirectory', {
          path: dir,
          cause: error,
        });
      }
    }
  }

  /**
   * Applies `change` to a copy of the metadata, persists the copy, then
   * publishes it. Every mutation goes through here, so the replacer queue is
   * the one critical section: a storeContent cannot interleave between a
   * cleanup's zero-ref decision and its unlink, and a failed write leaves
   * memory as it was and rejects only its caller.
   */
  private commit<T>(
    change: (next: ContentStoreMetadata) => Promise<T> | T
  ): Promise<T> {
    return this.writeMetadata(async (replace) => {
      const next = structuredClone(this.metadata);
      const result = await change(next);
      await replace(JSON.stringify(next, null, 2));
      this.metadata = next;
      return result;
    });
  }

  private ensureInitialized(): void {
    if (!this.initialized) {
      throw new Error(
        'FileSnapshotStore not initialized. Call initialize() first.'
      );
    }
  }
}
