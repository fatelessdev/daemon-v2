import crypto, { randomUUID } from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';

import { z } from 'zod';

import { decodeBufferWithMetadata } from '@factory/droid-core/tools/utils';
import { logInfo, logWarn } from '@factory/logging';
import {
  PublishingRename,
  withFileLockSyncSection,
  type HeldFileLock,
} from '@factory/runtime/file-lock';
import { renameStoreSync, renameWithRetry } from '@factory/runtime/json-store';
import { getErrorCode } from '@factory/utils/errors/errorCode';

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

function parseMetadata(content: string): ContentStoreMetadata | undefined {
  try {
    return metadataSchema.parse(JSON.parse(content));
  } catch (error) {
    logWarn('[FileSnapshotStore] Corrupted metadata, starting fresh', {
      cause: error,
    });
    return undefined;
  }
}

function removeEmptyDir(dir: string): void {
  try {
    fsSync.rmdirSync(dir);
  } catch (error) {
    if (getErrorCode(error) !== 'ENOTEMPTY') {
      logWarn('[FileSnapshotStore] Failed to remove empty subdirectory', {
        path: dir,
        cause: error,
      });
    }
  }
}

/** The text of `file`, or `undefined` when it does not exist. */
export function readFileIfExistsSync(file: string): string | undefined {
  try {
    return fsSync.readFileSync(file, 'utf-8');
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') throw error;
    return undefined;
  }
}

/**
 * Replaces `file` with `data` through a sibling temp file and a rename, so a
 * lockless reader never sees it torn. Synchronous because its callers hold a
 * cross-process file lock whose section must not yield.
 */
export function replaceFileSync(file: string, data: string | Buffer): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fsSync.writeFileSync(temp, data);
    renameStoreSync(temp, file, data, PublishingRename.SnapshotFile);
  } catch (error) {
    fsSync.rmSync(temp, { force: true });
    throw error;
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
      await renameWithRetry(temp, file, data, PublishingRename.SnapshotFile);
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

function countOf(hashes: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const hash of hashes) {
    counts.set(hash, (counts.get(hash) ?? 0) + 1);
  }
  return counts;
}

/**
 * Content-addressable storage for file snapshots.
 *
 * Files are stored by their SHA-256 hash in a sharded directory structure
 * (first 2 characters of hash as subdirectory) for efficient filesystem access.
 *
 * Reference counting enables safe garbage collection of unreferenced content.
 * Every CLI process on the machine shares the counts in `.metadata.json`, so
 * each change re-reads the file under a cross-process lock, applies itself,
 * and writes the result; no process writes back a copy it holds in memory.
 * A hash starts being counted only while its bytes are absent, so bytes found
 * on disk without a count, which includes everything a lost metadata file
 * counted, are never collected: nothing that began before the loss can
 * release them.
 */
export class FileSnapshotStore {
  readonly baseDir: string;

  private metadataPath: string;

  /**
   * The lock every metadata change runs under. `initialize` and
   * `releaseRefs` take the held locks of a caller's section that includes
   * it, so that caller can change its own file in the same transition.
   */
  readonly lockPath: string;

  private initialized = false;

  /**
   * The metadata as this store last read or wrote it, with that exact text.
   * Reused only while the file still holds the same text, so it skips a
   * parse, never a change another process made.
   */
  private lastSeen?: { text: string; metadata: ContentStoreMetadata };

  constructor(baseDir: string) {
    this.baseDir = baseDir;
    this.metadataPath = path.join(baseDir, METADATA_FILENAME);
    this.lockPath = `${this.metadataPath}.lock`;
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
   * Opens the store against the hashes its holders name, once per holder.
   * `lock` holds `lockPath` along with the holders' own lock, so the caller
   * decides from both files at once. A count shorter than its holders is
   * raised to them: writers before #27856 could lose an increment to a
   * concurrent metadata write, and releasing those holders would collect
   * bytes that a surviving holder, or a capture stored but not yet held,
   * still needs. A held hash with no count is counted only when its bytes are
   * absent, so a store that writes them back counts on top of its holders.
   * Missing or corrupt metadata starts empty, counting nothing on disk. Any
   * read failure other than absence throws, since fresh counts would
   * overwrite the real ones.
   */
  initialize(lock: HeldFileLock, held: readonly string[]): void {
    const text = readFileIfExistsSync(this.metadataPath);
    const loaded = text === undefined ? undefined : parseMetadata(text);
    const metadata = loaded ?? this.createEmptyMetadata();
    let changed = loaded === undefined;
    for (const [hash, count] of countOf(held)) {
      const stored = metadata.refCounts[hash];
      if (stored === undefined ? this.isOnDisk(hash) : stored >= count) {
        continue;
      }
      metadata.refCounts[hash] = count;
      changed = true;
    }
    if (loaded) {
      logInfo('[FileSnapshotStore] Loaded existing metadata', {
        fileCount: Object.keys(loaded.refCounts).length,
      });
    }
    if (changed) {
      this.write(lock, metadata);
    } else if (text !== undefined) {
      this.lastSeen = { text, metadata };
    }
    this.initialized = true;
  }

  /**
   * Store content and return its SHA-256 hash.
   * Identical content shares one file. Every store replaces that file with
   * its own buffer, under the lock that records the reference, because
   * neither a count nor a size proves the bytes already there are the
   * hash's: a count raised from the queue at load, or damage after a write,
   * leaves the wrong bytes under any count at the right size. A failed
   * replacement leaves the file and the counts as they were. Bytes found on
   * disk without a count stay uncounted: a holder the counts do not show
   * may name them, and counting them would let a release collect bytes that
   * holder needs.
   */
  async storeContent(content: string | Buffer): Promise<string> {
    this.ensureInitialized();

    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const hash = hashOf(buffer);
    const file = this.contentPath(hash);
    await this.commit((metadata) => {
      const found = this.isOnDisk(hash);
      fsSync.mkdirSync(path.dirname(file), { recursive: true });
      replaceFileSync(file, buffer);
      const count = metadata.refCounts[hash];
      if (count === undefined) {
        if (found) return false;
        metadata.totalSizeBytes += buffer.length;
      }
      metadata.refCounts[hash] = (count ?? 0) + 1;
      return true;
    });
    return hash;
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
   * Get the reference count for a content hash, as the metadata on disk has
   * it now.
   */
  async getRefCount(hash: string): Promise<number> {
    this.ensureInitialized();
    return this.read().refCounts[hash] ?? 0;
  }

  /**
   * Release one reference to each hash, never below zero, in one metadata
   * write. `lock` holds `lockPath` along with the holders' own lock, so the
   * holders leave and their references go in one transition. A hash
   * listed twice is released twice, as two holds on it are; an uncounted
   * hash releases nothing. Does not delete the content - use cleanup() for
   * that.
   */
  releaseRefs(lock: HeldFileLock, hashes: readonly string[]): void {
    this.ensureInitialized();
    if (hashes.length === 0) return;

    this.apply(lock, (metadata) => {
      let released = false;
      for (const hash of hashes) {
        const count = metadata.refCounts[hash];
        if (count === undefined) continue;
        metadata.refCounts[hash] = Math.max(0, count - 1);
        released = true;
      }
      return released;
    });
  }

  /**
   * Garbage collect content with zero references.
   * Returns the number of files deleted and bytes freed.
   */
  async cleanup(): Promise<{ deletedCount: number; freedBytes: number }> {
    this.ensureInitialized();

    let deletedCount = 0;
    let freedBytes = 0;
    await this.commit((metadata) => {
      for (const [hash, refCount] of Object.entries(metadata.refCounts)) {
        if (refCount !== 0) continue;
        const filePath = this.contentPath(hash);
        let size = 0;
        try {
          ({ size } = fsSync.statSync(filePath));
          fsSync.unlinkSync(filePath);
          removeEmptyDir(path.dirname(filePath));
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
        delete metadata.refCounts[hash];
        deletedCount++;
        freedBytes += size;
      }
      metadata.totalSizeBytes = Math.max(
        0,
        metadata.totalSizeBytes - freedBytes
      );
      metadata.lastGCAt = Date.now();
      return true;
    });

    if (deletedCount > 0) {
      logInfo('[FileSnapshotStore] Garbage collection completed', {
        count: deletedCount,
        size: freedBytes,
      });
    }

    return { deletedCount, freedBytes };
  }

  /**
   * Get storage statistics, as the metadata on disk has them now.
   */
  async getStats(): Promise<ContentStoreStats> {
    this.ensureInitialized();

    const metadata = this.read();
    const uniqueHashes = Object.keys(metadata.refCounts).length;

    return {
      totalSizeBytes: metadata.totalSizeBytes,
      fileCount: uniqueHashes,
      uniqueHashes,
    };
  }

  private contentPath(hash: string): string {
    return path.join(this.baseDir, hash.slice(0, 2), hash.slice(2));
  }

  private isOnDisk(hash: string): boolean {
    return fsSync.existsSync(this.contentPath(hash));
  }

  /**
   * The metadata on disk now. Missing or unreadable metadata throws rather
   * than starting over, since counts rebuilt from nothing would release bytes
   * that holders still need; the next start begins empty, and the bytes
   * already on disk stay uncounted, so none of them is collected.
   */
  private read(): ContentStoreMetadata {
    const text = fsSync.readFileSync(this.metadataPath, 'utf-8');
    if (this.lastSeen?.text === text) return this.lastSeen.metadata;
    const metadata = metadataSchema.parse(JSON.parse(text));
    this.lastSeen = { text, metadata };
    return metadata;
  }

  /**
   * Replaces the metadata file with `metadata`, once `lock` is confirmed
   * still held, since the write cannot be taken back.
   */
  private write(lock: HeldFileLock, metadata: ContentStoreMetadata): void {
    lock.assertHeld();
    const text = JSON.stringify(metadata, null, 2);
    replaceFileSync(this.metadataPath, text);
    this.lastSeen = { text, metadata };
  }

  /**
   * Applies `change` under the cross-process lock and writes the result when
   * `change` reports one. The lock's section is synchronous, so no commit in
   * this process or another lands between the read and the write.
   */
  private commit(
    change: (metadata: ContentStoreMetadata) => boolean
  ): Promise<void> {
    return withFileLockSyncSection(this.lockPath, (lock) =>
      this.apply(lock, change)
    );
  }

  /**
   * Reads the metadata, applies `change`, and writes it back when `change`
   * reports a change, under `lock`. `change` mutates the object it is
   * given, so that object stands for the file again only once written.
   */
  private apply(
    lock: HeldFileLock,
    change: (metadata: ContentStoreMetadata) => boolean
  ): void {
    const metadata = this.read();
    const seen = this.lastSeen;
    this.lastSeen = undefined;
    if (change(metadata)) {
      this.write(lock, metadata);
    } else {
      this.lastSeen = seen;
    }
  }

  private ensureInitialized(): void {
    if (!this.initialized) {
      throw new Error(
        'FileSnapshotStore not initialized. Call initialize() first.'
      );
    }
  }
}
