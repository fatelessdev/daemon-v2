import fs from 'fs/promises';
import path from 'path';

import { z } from 'zod';

import { logException, logInfo, logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import {
  CONTENT_HASH,
  DEFAULT_SNAPSHOT_SETTINGS,
  PERSISTED_COUNT,
  PERSISTED_NUMBER,
} from '@/services/snapshots/constants';
import {
  createFileReplacer,
  FileSnapshotStore,
} from '@/services/snapshots/FileSnapshotStore';
import { SessionSnapshotManifest } from '@/services/snapshots/SessionSnapshotManifest';
import type {
  BoundaryQueueEntry,
  EvictionResult,
  FileReplacer,
  GlobalSnapshotIndex,
  SnapshotSettings,
} from '@/services/snapshots/types';

const INDEX_FILENAME = '.index.json';

// Eviction thresholds
const EVICTION_TRIGGER_THRESHOLD = 0.9; // Start evicting at 90%
const EVICTION_TARGET_THRESHOLD = 0.7; // Evict down to 70%

/** The boundary an entry names; one release permission per boundary. */
const boundaryKey = ({
  sessionId,
  boundaryIndex,
  timestamp,
}: BoundaryQueueEntry): string =>
  `${sessionId}\0${boundaryIndex}\0${timestamp}`;

const indexSchema = z.object({
  version: z.literal(1),
  lastCleanupAt: PERSISTED_NUMBER,
  totalSizeBytes: PERSISTED_NUMBER.nonnegative(),
  boundaryQueue: z
    .array(
      z.object({
        sessionId: z.string(),
        boundaryIndex: PERSISTED_COUNT,
        timestamp: PERSISTED_NUMBER,
        sizeBytes: PERSISTED_NUMBER.nonnegative(),
        contentHashes: z.array(z.string().regex(CONTENT_HASH)),
      })
    )
    .refine(
      (queue) => new Set(queue.map(boundaryKey)).size === queue.length,
      'a boundary is queued twice'
    ),
});

interface EvictionManagerConfig {
  indexDir: string;
  contentStore: FileSnapshotStore;
  manifestDir: string;
  settings?: SnapshotSettings;
}

/**
 * Manages FIFO eviction of snapshot boundaries across all sessions.
 *
 * Maintains a global queue of boundaries ordered by timestamp (oldest first).
 * When storage limits are reached, evicts oldest boundaries while protecting
 * the active session and maintaining minimum boundaries per session.
 */
export class SnapshotEvictionManager {
  private indexDir: string;

  private indexPath: string;

  private contentStore: FileSnapshotStore;

  private manifestDir: string;

  private settings: SnapshotSettings;

  private index: GlobalSnapshotIndex;

  private initialized = false;

  private writeIndex: FileReplacer;

  private manifests = new Map<
    string,
    { ready: Promise<SessionSnapshotManifest>; users: number }
  >();

  constructor(config: EvictionManagerConfig) {
    this.indexDir = config.indexDir;
    this.indexPath = path.join(config.indexDir, INDEX_FILENAME);
    this.writeIndex = createFileReplacer(this.indexPath);
    this.contentStore = config.contentStore;
    this.manifestDir = config.manifestDir;
    this.settings = config.settings ?? DEFAULT_SNAPSHOT_SETTINGS;
    this.index = this.createEmptyIndex();
  }

  private createEmptyIndex(): GlobalSnapshotIndex {
    return {
      version: 1,
      lastCleanupAt: Date.now(),
      totalSizeBytes: 0,
      boundaryQueue: [],
    };
  }

  /**
   * Initialize the eviction manager, loading the existing index if available.
   * A missing or corrupt index starts empty; any other read failure rejects.
   * `discardQueue` starts empty even from a valid index and persists that:
   * when the content store did not load its metadata, each stored file holds
   * one pinned reference for all of its manifests, and the queued entries
   * would release that pin.
   */
  async initialize({ discardQueue }: { discardQueue: boolean }): Promise<void> {
    if (this.initialized) return;

    await fs.mkdir(this.indexDir, { recursive: true });

    let content: string | undefined;
    try {
      content = await fs.readFile(this.indexPath, 'utf-8');
    } catch (error) {
      if (getErrorCode(error) !== 'ENOENT') throw error;
    }
    if (content !== undefined && discardQueue) {
      logWarn('[SnapshotEvictionManager] Discarding index: no metadata');
      await this.writeIndex((replace) =>
        replace(JSON.stringify(this.index, null, 2))
      );
    } else if (content !== undefined) {
      try {
        this.index = indexSchema.parse(JSON.parse(content));
        logInfo('[SnapshotEvictionManager] Loaded existing index', {
          count: this.index.boundaryQueue.length,
          size: this.index.totalSizeBytes,
        });
      } catch (error) {
        logWarn('[SnapshotEvictionManager] Corrupted index, starting fresh', {
          cause: error,
        });
      }
    }

    this.initialized = true;
  }

  /**
   * Get the global index data.
   */
  getGlobalIndex(): GlobalSnapshotIndex {
    this.ensureInitialized();
    return this.index;
  }

  /**
   * Get total size of all tracked boundaries.
   */
  getTotalSize(): number {
    this.ensureInitialized();
    return this.index.totalSizeBytes;
  }

  /**
   * Get number of boundaries in the queue.
   */
  getQueueLength(): number {
    this.ensureInitialized();
    return this.index.boundaryQueue.length;
  }

  /**
   * Get number of boundaries for a specific session.
   */
  getSessionBoundaryCount(sessionId: string): number {
    this.ensureInitialized();
    return this.index.boundaryQueue.filter((e) => e.sessionId === sessionId)
      .length;
  }

  /**
   * Add a new boundary to the eviction queue, as one writeIndex task: the
   * entry is inserted and, if storage is then over its trigger, victims are
   * selected with the entry protected and removed in the same write. The
   * entry is protected exactly until this task ends, which is when its
   * capture is acknowledged; a later pass may evict it (FIFO). A failure to
   * persist the admission rejects; a failure while releasing victims after
   * the admission is on disk leaks space, not the capture.
   */
  async addBoundary(entry: BoundaryQueueEntry): Promise<void> {
    this.ensureInitialized();

    await this.commitIndex(
      (next) => {
        const at = next.boundaryQueue.findIndex(
          (e) => e.timestamp > entry.timestamp
        );
        next.boundaryQueue.splice(
          at === -1 ? next.boundaryQueue.length : at,
          0,
          entry
        );
        next.totalSizeBytes += entry.sizeBytes;
        return this.selectVictims(next, { admitted: entry });
      },
      (victims) =>
        this.release(victims).catch((error: unknown) => {
          logException(error, '[SnapshotEvictionManager] Eviction failed');
        })
    );
  }

  /**
   * Check storage and evict oldest boundaries if needed.
   * @param activeSessionId - Session ID to protect from eviction (optional)
   */
  async checkAndEvict(activeSessionId?: string): Promise<EvictionResult> {
    this.ensureInitialized();

    const evicted = await this.commitIndex(
      (next) => this.selectVictims(next, { activeSessionId }),
      (victims) => this.release(victims)
    );
    return {
      evictedCount: evicted.length,
      freedBytes: evicted.reduce((sum, e) => sum + e.sizeBytes, 0),
      affectedSessions: [...new Set(evicted.map((e) => e.sessionId))],
    };
  }

  /**
   * Removes the oldest boundaries from `next` until storage is under its
   * target, when it is over its trigger. `admitted` is the boundary whose
   * capture the caller is acknowledging and is never a victim.
   */
  private selectVictims(
    next: GlobalSnapshotIndex,
    {
      activeSessionId,
      admitted,
    }: { activeSessionId?: string; admitted?: BoundaryQueueEntry }
  ): BoundaryQueueEntry[] {
    const limitBytes = this.settings.storageLimitMB * 1024 * 1024;
    const targetBytes = limitBytes * EVICTION_TARGET_THRESHOLD;
    if (next.totalSizeBytes <= limitBytes * EVICTION_TRIGGER_THRESHOLD) {
      return [];
    }
    const admittedKey = admitted && boundaryKey(admitted);
    const queue = next.boundaryQueue;
    const victims = new Set<BoundaryQueueEntry>();
    const sessionBoundaryCounts = new Map<string, number>();
    for (const entry of queue) {
      const count = sessionBoundaryCounts.get(entry.sessionId) ?? 0;
      sessionBoundaryCounts.set(entry.sessionId, count + 1);
    }
    for (const entry of queue) {
      if (next.totalSizeBytes <= targetBytes) break;
      if (boundaryKey(entry) === admittedKey) continue;
      // Skip active session unless it's the only option
      if (
        entry.sessionId === activeSessionId &&
        queue.some((e) => e.sessionId !== activeSessionId && !victims.has(e))
      ) {
        continue;
      }
      // Keep the minimum per session while other sessions have more
      const sessionCount = sessionBoundaryCounts.get(entry.sessionId) ?? 0;
      if (
        sessionCount <= this.settings.minBoundariesPerSession &&
        [...sessionBoundaryCounts].some(
          ([sessionId, count]) =>
            sessionId !== entry.sessionId &&
            count > this.settings.minBoundariesPerSession
        )
      ) {
        continue;
      }
      victims.add(entry);
      sessionBoundaryCounts.set(entry.sessionId, sessionCount - 1);
      next.totalSizeBytes -= entry.sizeBytes;
    }
    if (victims.size > 0) {
      next.boundaryQueue = queue.filter((e) => !victims.has(e));
      next.lastCleanupAt = Date.now();
    }
    return [...victims];
  }

  /**
   * Releases boundaries whose removal is already on disk. Runs inside the
   * writeIndex task that removed them, so passes retire in queue order and
   * manifest marks stay contiguous; it never enqueues on writeIndex itself.
   */
  private async release(evicted: BoundaryQueueEntry[]): Promise<void> {
    if (evicted.length === 0) return;
    for (const entry of evicted) {
      for (const hash of entry.contentHashes) {
        await this.contentStore.decrementRef(hash);
      }
      await this.updateManifestEviction(entry);
    }
    await this.contentStore.cleanup();
    logInfo('[SnapshotEvictionManager] Eviction completed', {
      count: evicted.length,
      size: evicted.reduce((sum, e) => sum + e.sizeBytes, 0),
      sessionIds: [...new Set(evicted.map((e) => e.sessionId))],
    });
  }

  /**
   * Runs `use` with the one in-memory manifest for a session in this snapshot
   * directory. Concurrent users share the instance, so capture and eviction
   * never publish a copy missing the other's state; the instance is dropped
   * when its last user leaves, so idle sessions are not kept resident.
   */
  async withManifest<T>(
    sessionId: string,
    use: (manifest: SessionSnapshotManifest) => Promise<T>
  ): Promise<T> {
    let entry = this.manifests.get(sessionId);
    if (!entry) {
      const manifest = new SessionSnapshotManifest(
        this.manifestDir,
        sessionId,
        { autoSave: true }
      );
      entry = { ready: manifest.initialize().then(() => manifest), users: 0 };
      this.manifests.set(sessionId, entry);
    }
    entry.users++;
    try {
      return await use(await entry.ready);
    } finally {
      if (--entry.users === 0) {
        this.manifests.delete(sessionId);
      }
    }
  }

  /**
   * Applies `change` to a copy of the index, persists the copy, publishes
   * it, then runs `afterPublish` in the same task. A failed write leaves
   * memory as it was and rejects only its caller; removals are therefore
   * durable before `afterPublish` can release anything, so a crash can only
   * leak content, never free it while a boundary still needs it.
   */
  private commitIndex<T>(
    change: (next: GlobalSnapshotIndex) => T,
    afterPublish?: (result: T) => Promise<void>
  ): Promise<T> {
    return this.writeIndex(async (replace) => {
      const next = structuredClone(this.index);
      const result = change(next);
      await replace(JSON.stringify(next, null, 2));
      this.index = next;
      await afterPublish?.(result);
      return result;
    });
  }

  private async updateManifestEviction({
    sessionId,
    boundaryIndex,
    timestamp,
  }: BoundaryQueueEntry): Promise<void> {
    try {
      await this.withManifest(sessionId, async (manifest) => {
        manifest.markBoundaryEvicted(boundaryIndex, timestamp);
        await manifest.save();
      });
    } catch (error) {
      logWarn('[SnapshotEvictionManager] Failed to update manifest eviction', {
        sessionId,
        index: boundaryIndex,
        errorMessage: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  private ensureInitialized(): void {
    if (!this.initialized) {
      throw new Error(
        'SnapshotEvictionManager not initialized. Call initialize() first.'
      );
    }
  }
}
