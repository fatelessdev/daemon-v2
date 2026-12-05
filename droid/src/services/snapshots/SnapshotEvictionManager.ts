import fs from 'fs/promises';
import path from 'path';

import { z } from 'zod';

import { logException, logInfo, logWarn } from '@factory/logging';
import {
  withFileLockSyncSection,
  type HeldFileLock,
} from '@factory/runtime/file-lock';

import {
  CONTENT_HASH,
  DEFAULT_SNAPSHOT_SETTINGS,
  EVICTION_TARGET_THRESHOLD,
  EVICTION_TRIGGER_THRESHOLD,
  INDEX_VERSION,
  PERSISTED_COUNT,
  PERSISTED_NUMBER,
} from '@/services/snapshots/constants';
import {
  readFileIfExistsSync,
  replaceFileSync,
  type FileSnapshotStore,
} from '@/services/snapshots/FileSnapshotStore';
import type {
  BoundaryQueueEntry,
  EvictionResult,
  GlobalSnapshotIndex,
  SnapshotSettings,
} from '@/services/snapshots/types';

const INDEX_FILENAME = '.index.json';

// Read tolerantly: every CLI version loads this file and writes it back
// whole. Indexes that CLIs before #27856 left on disk can hold entries
// sharing one (sessionId, boundaryIndex, timestamp) key, because those
// writers read the boundary count after appending without serializing
// concurrent captures; each such entry still owns its own content
// references. The current writer assigns the index inside the manifest's
// serialized write, so one CLI process cannot produce a shared key.
const indexSchema = z
  .object({
    version: z.literal(INDEX_VERSION),
    lastCleanupAt: PERSISTED_NUMBER,
    totalSizeBytes: PERSISTED_NUMBER.nonnegative(),
    boundaryQueue: z.array(
      z
        .object({
          sessionId: z.string(),
          boundaryIndex: PERSISTED_COUNT,
          timestamp: PERSISTED_NUMBER,
          sizeBytes: PERSISTED_NUMBER.nonnegative(),
          contentHashes: z.array(z.string().regex(CONTENT_HASH)),
        })
        .passthrough()
    ),
  })
  .passthrough();

interface EvictionManagerConfig {
  indexDir: string;
  contentStore: FileSnapshotStore;
  settings?: SnapshotSettings;
}

/**
 * Manages FIFO eviction of snapshot boundaries across all sessions.
 *
 * Maintains a global queue of boundaries ordered by timestamp (oldest first).
 * When storage limits are reached, evicts oldest boundaries while protecting
 * the active session and maintaining minimum boundaries per session. Every
 * CLI process on the machine shares the queue in `.index.json`, so each
 * change re-reads it under a cross-process lock; `index` is only the last
 * queue this process read.
 */
export class SnapshotEvictionManager {
  private indexDir: string;

  private indexPath: string;

  private contentStore: FileSnapshotStore;

  private settings: SnapshotSettings;

  private index: GlobalSnapshotIndex;

  /**
   * The exact text of the index file when this process last read or wrote
   * `index`, or `undefined` when the file was absent. A commit that finds
   * the same text reuses `index` instead of parsing it again.
   */
  private indexText?: string;

  private initialized = false;

  private lockPath: string;

  /** The settling of the last pass this process removed from the queue. */
  private settled: Promise<unknown> = Promise.resolve();

  constructor(config: EvictionManagerConfig) {
    this.indexDir = config.indexDir;
    this.indexPath = path.join(config.indexDir, INDEX_FILENAME);
    this.lockPath = `${this.indexPath}.lock`;
    this.contentStore = config.contentStore;
    this.settings = config.settings ?? DEFAULT_SNAPSHOT_SETTINGS;
    this.index = this.createEmptyIndex();
  }

  private createEmptyIndex(): GlobalSnapshotIndex {
    return {
      version: INDEX_VERSION,
      lastCleanupAt: Date.now(),
      totalSizeBytes: 0,
      boundaryQueue: [],
    };
  }

  /**
   * Initialize the eviction manager and the content store it releases into,
   * in one transition holding the index and metadata locks together (see
   * `transition`), so the outcome follows from both files as they are, not
   * from what another step saw earlier. A missing, torn, unsupported, or
   * invalid index starts empty; any other read failure rejects. The store
   * raises each hash the loaded queue names to at least one reference per
   * naming entry (see `FileSnapshotStore.initialize`), so a release can
   * decrement plainly.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    // Created before the locks, which would create them owner-only.
    await Promise.all(
      [this.indexDir, this.contentStore.baseDir].map((dir) =>
        fs.mkdir(dir, { recursive: true })
      )
    );
    await this.transition((lock) => {
      const text = readFileIfExistsSync(this.indexPath);
      const loaded =
        text === undefined ? undefined : this.readPersistedIndex(text);
      this.contentStore.initialize(
        lock,
        loaded?.boundaryQueue.flatMap((entry) => entry.contentHashes) ?? []
      );
      if (loaded) {
        this.index = loaded;
        this.indexText = text;
        logInfo('[SnapshotEvictionManager] Loaded existing index', {
          count: loaded.boundaryQueue.length,
          size: loaded.totalSizeBytes,
        });
      }
    });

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
   * Add a new boundary to the eviction queue, as one locked transition (see
   * `commitIndex`): the entry is inserted and, if storage is then over its
   * trigger, victims are selected with the entry protected, removed, and
   * their references released. The capture is acknowledged once that
   * transition lands, without waiting for the victims' bytes to be
   * deleted; from then on a later pass, in this
   * process or another, may evict it like any boundary (FIFO). A failure to
   * persist the admission rejects; a failure while settling the victims
   * leaks space, not the capture.
   */
  async addBoundary(entry: BoundaryQueueEntry): Promise<void> {
    this.ensureInitialized();

    const victims = await this.commitIndex((next) => {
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
    });
    void this.settleInOrder(victims).catch((error: unknown) => {
      logException(error, '[SnapshotEvictionManager] Eviction failed');
    });
  }

  /**
   * Check storage and evict oldest boundaries if needed. Resolves once this
   * pass, and every earlier one in this process, has settled its victims.
   * @param activeSessionId - Session ID to protect from eviction (optional)
   */
  async checkAndEvict(activeSessionId?: string): Promise<EvictionResult> {
    this.ensureInitialized();

    const evicted = await this.commitIndex((next) =>
      this.selectVictims(next, { activeSessionId })
    );
    await this.settleInOrder(evicted);
    return {
      evictedCount: evicted.length,
      freedBytes: evicted.reduce((sum, e) => sum + e.sizeBytes, 0),
      affectedSessions: [...new Set(evicted.map((e) => e.sessionId))],
    };
  }

  /**
   * Removes the oldest boundaries from `next` until storage is under its
   * target, when it is over its trigger. `admitted` is the boundary whose
   * capture the caller is acknowledging and is never a victim. Protection is
   * by object identity, not by key: `addBoundary` splices the caller's own
   * entry into the queue, and every other entry there was parsed from the
   * file or admitted by an earlier call, so an entry already on disk that
   * happens to share the admitted entry's key stays a candidate.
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
    const queue = next.boundaryQueue;
    const victims = new Set<BoundaryQueueEntry>();
    const sessionBoundaryCounts = new Map<string, number>();
    for (const entry of queue) {
      const count = sessionBoundaryCounts.get(entry.sessionId) ?? 0;
      sessionBoundaryCounts.set(entry.sessionId, count + 1);
    }
    for (const entry of queue) {
      if (next.totalSizeBytes <= targetBytes) break;
      if (entry === admitted) continue;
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
   * Deletes the bytes whose persisted count is zero once the boundaries
   * that held them are gone from the index and their references released,
   * both in the transition that removed them. Idempotent and read from the
   * files alone, so a process that exits first leaves the bytes for the next
   * pass in any process. No manifest changes: rewind reads whether a
   * boundary's files survive from the content store.
   */
  private async settle(evicted: BoundaryQueueEntry[]): Promise<void> {
    if (evicted.length === 0) return;
    await this.contentStore.cleanup();
    logInfo('[SnapshotEvictionManager] Eviction completed', {
      count: evicted.length,
      size: evicted.reduce((sum, e) => sum + e.sizeBytes, 0),
      sessionIds: [...new Set(evicted.map((e) => e.sessionId))],
    });
  }

  /**
   * Runs `section` holding the index lock and then the metadata lock. Both
   * are taken before anything is read or written, and the wait for either
   * happens between attempts that hold neither, so a busy lock never blocks
   * the event loop and never fails a transition after its first write.
   * `section` gets the held locks, which the store's steps require.
   */
  private transition<T>(section: (lock: HeldFileLock) => T): Promise<T> {
    return withFileLockSyncSection(
      [this.lockPath, this.contentStore.lockPath],
      section
    );
  }

  /**
   * Re-reads the index, applies `change`, which returns the entries it
   * removed, writes the result, and releases those entries' references, in
   * one transition. An entry leaves the index in the same transition that
   * releases its references, index first, so no process ever holds a release
   * the files do not show, and a crash between the two writes can only leak
   * references. `change` gets a copy, so a failed write leaves memory as it
   * was and rejects only its caller. A missing, torn, unsupported, or invalid
   * index reads as empty, as it does at startup.
   */
  private commitIndex(
    change: (next: GlobalSnapshotIndex) => BoundaryQueueEntry[]
  ): Promise<BoundaryQueueEntry[]> {
    return this.transition((lock) => {
      const text = readFileIfExistsSync(this.indexPath);
      const current =
        text === this.indexText
          ? this.index
          : ((text === undefined ? undefined : this.readPersistedIndex(text)) ??
            this.createEmptyIndex());
      // Entries are never changed in place, so copying the queue suffices.
      const next = { ...current, boundaryQueue: [...current.boundaryQueue] };
      const removed = change(next);
      this.publish(next);
      this.contentStore.releaseRefs(
        lock,
        removed.flatMap((entry) => entry.contentHashes)
      );
      return removed;
    });
  }

  /** Writes `index` as the file and as this process's view of it. */
  private publish(index: GlobalSnapshotIndex): void {
    const text = JSON.stringify(index, null, 2);
    replaceFileSync(this.indexPath, text);
    this.index = index;
    this.indexText = text;
  }

  /**
   * Settles `evicted` after this process's earlier passes have settled
   * theirs.
   */
  private settleInOrder(evicted: BoundaryQueueEntry[]): Promise<void> {
    const settled = this.settled.then(() => this.settle(evicted));
    this.settled = settled.catch(() => undefined);
    return settled;
  }

  /**
   * Reads a persisted index, or `undefined` when this CLI must start fresh.
   * A newer writer's index parses but is a version this CLI cannot read; a
   * torn or invalid one is damage. Both start empty, which can only leak
   * references, so the distinction is diagnostic, not behavioral.
   */
  private readPersistedIndex(content: string): GlobalSnapshotIndex | undefined {
    try {
      const parsed = JSON.parse(content) as unknown;
      const version = (parsed as { version?: unknown } | null)?.version;
      if (typeof version === 'number' && version > INDEX_VERSION) {
        logWarn(
          '[SnapshotEvictionManager] Unsupported index version, starting fresh',
          { version }
        );
        return undefined;
      }
      return indexSchema.parse(parsed);
    } catch (error) {
      logWarn('[SnapshotEvictionManager] Corrupted index, starting fresh', {
        cause: error,
      });
      return undefined;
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
