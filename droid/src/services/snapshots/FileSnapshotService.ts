import fs from 'fs/promises';
import path from 'path';

import { logInfo, logWarn } from '@factory/logging';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { DEFAULT_SNAPSHOT_SETTINGS } from '@/services/snapshots/constants';
import { FileSnapshotStore } from '@/services/snapshots/FileSnapshotStore';
import { SessionSnapshotManifest } from '@/services/snapshots/SessionSnapshotManifest';
import { SnapshotEvictionManager } from '@/services/snapshots/SnapshotEvictionManager';
import type {
  BoundaryQueueEntry,
  BoundaryRestoreInfo,
  FileCreation,
  FileDeletion,
  FileSnapshot,
  RestoreResult,
  SnapshotSettings,
} from '@/services/snapshots/types';

interface FileSnapshotServiceConfig {
  baseDir?: string;
  settings?: SnapshotSettings;
}

interface SharedSnapshotStorage {
  contentStore: FileSnapshotStore;
  evictionManager: SnapshotEvictionManager;
  ready?: Promise<void>;
  loaded: boolean;
}

const storageByDirectory = new Map<string, SharedSnapshotStorage>();

/**
 * High-level service for capturing and restoring file snapshots.
 *
 * Orchestrates the content store, session manifests, and eviction manager
 * to provide file state restoration for /rewind-conversation.
 *
 * Snapshots are written immediately when tool changes are captured.
 */
export class FileSnapshotService {
  private baseDir: string;

  private settings: SnapshotSettings;

  private contentStore: FileSnapshotStore;

  private evictionManager: SnapshotEvictionManager;

  private sharedStorage: SharedSnapshotStorage;

  private currentSession: { sessionId: string } | null = null;

  private initialized = false;

  // Current message context for associating snapshots with user messages
  private currentMessageContext: {
    messageId: string;
    messageIndex: number;
  } | null = null;

  constructor(config: FileSnapshotServiceConfig = {}) {
    this.baseDir =
      config.baseDir ??
      path.join(getFactoryHome(), getFactoryDirName(), 'snapshots');
    this.settings = config.settings ?? DEFAULT_SNAPSHOT_SETTINGS;

    let shared = storageByDirectory.get(this.baseDir);
    if (!shared) {
      const contentStore = new FileSnapshotStore(
        path.join(this.baseDir, 'content')
      );
      const evictionManager = new SnapshotEvictionManager({
        indexDir: this.baseDir,
        contentStore,
        manifestDir: path.join(this.baseDir, 'manifests'),
        settings: this.settings,
      });
      shared = { contentStore, evictionManager, loaded: false };
      storageByDirectory.set(this.baseDir, shared);
    }
    this.sharedStorage = shared;
    this.contentStore = shared.contentStore;
    this.evictionManager = shared.evictionManager;
  }

  /**
   * Check if service is initialized.
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Initialize the service.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    if (!this.settings.enabled) return;

    // Storage loads off the session-initialize path; the first capture or
    // rewind joins the same promise, so nothing observes a half-loaded store.
    void this.ensureStorageReady().catch((error: unknown) => {
      logWarn('[FileSnapshotService] Deferred storage initialization failed', {
        cause: error,
      });
    });
  }

  private async ensureStorageReady(): Promise<void> {
    this.ensureInitialized();
    if (!this.sharedStorage.ready) {
      this.sharedStorage.ready = (async () => {
        try {
          await fs.mkdir(path.join(this.baseDir, 'manifests'), {
            recursive: true,
          });
          const loaded = await this.contentStore.initialize();
          await this.evictionManager.initialize({ discardQueue: !loaded });
          this.sharedStorage.loaded = true;
          logInfo('[FileSnapshotService] Initialized', {
            path: this.baseDir,
            size: this.settings.storageLimitMB,
          });
        } catch (error) {
          this.sharedStorage.ready = undefined;
          throw error;
        }
      })();
    }
    await this.sharedStorage.ready;
  }

  /**
   * Start tracking snapshots for a session.
   */
  async startSession(sessionId: string): Promise<void> {
    this.ensureInitialized();

    if (!this.settings.enabled) return;

    this.currentSession = { sessionId };
  }

  /**
   * Get the current session ID.
   */
  getCurrentSessionId(): string | null {
    return this.currentSession?.sessionId ?? null;
  }

  /**
   * Set the current message context for associating snapshots.
   * Call this when starting to process a user message.
   */
  setMessageContext(messageId: string, messageIndex: number): void {
    this.currentMessageContext = { messageId, messageIndex };
  }

  /**
   * Clear the current message context.
   */
  clearMessageContext(): void {
    this.currentMessageContext = null;
  }

  /**
   * Capture a file change from a tool execution (Create/Edit/ApplyPatch).
   * Writes immediately to the manifest (fire-and-forget for performance).
   * Uses the current message context set via setMessageContext().
   *
   * For 'create' operations, we track the creation (for deletion on rewind).
   * For 'edit'/'apply-patch', we store the OLD content (for restoration on rewind).
   */
  async captureToolFileChange(params: {
    filePath: string;
    content: string | Buffer;
    toolCallId: string;
    operation: 'create' | 'edit' | 'apply-patch';
  }): Promise<void> {
    if (!this.settings.enabled) return;
    // Silently skip if no session or no message context (fire-and-forget pattern)
    if (
      !this.initialized ||
      !this.currentSession ||
      !this.currentMessageContext
    ) {
      logInfo(
        '[FileSnapshotService] Skipping capture - not initialized, no session, or no message context',
        {
          path: params.filePath,
        }
      );
      return;
    }

    const { sessionId } = this.currentSession;
    const { messageId, messageIndex } = this.currentMessageContext;

    try {
      await this.ensureStorageReady();
      const { filePath, content, toolCallId, operation } = params;
      const absolutePath = path.resolve(filePath);
      const timestamp = Date.now();

      // For 'create' operations, track the creation (no content to store)
      if (operation === 'create') {
        const creation: FileCreation = {
          filePath: absolutePath,
          createdAt: timestamp,
          toolCallId,
        };

        const boundary = {
          messageId,
          messageIndex,
          timestamp,
          files: [],
          deletions: [],
          creations: [creation],
          totalSize: 0,
        };

        const boundaryIndex = await this.evictionManager.withManifest(
          sessionId,
          (manifest) => manifest.addBoundary(boundary)
        );

        // Register with eviction manager (no content to track)
        const queueEntry: BoundaryQueueEntry = {
          sessionId,
          boundaryIndex,
          timestamp,
          sizeBytes: 0,
          contentHashes: [],
        };
        await this.evictionManager.addBoundary(queueEntry);

        logInfo('[FileSnapshotService] File creation tracked', {
          sessionId,
          messageId,
          path: absolutePath,
        });
        return;
      }

      // For edit/apply-patch operations, store the OLD content
      const contentHash = await this.contentStore.storeContent(content);
      const size = Buffer.isBuffer(content)
        ? content.length
        : Buffer.byteLength(content);

      // Capture the original file mode so rewind doesn't widen permissions.
      let mode: number | undefined;
      try {
        mode = (await fs.stat(absolutePath)).mode;
      } catch {
        // File may no longer exist or be stat-able; skip mode preservation.
      }

      const snapshot: FileSnapshot = {
        filePath: absolutePath,
        contentHash,
        size,
        capturedAt: timestamp,
        toolCallId,
        ...(mode !== undefined ? { mode } : {}),
      };

      // Write immediately to manifest as a single-file boundary
      const boundary = {
        messageId,
        messageIndex,
        timestamp,
        files: [snapshot],
        deletions: [],
        creations: [],
        totalSize: size,
      };

      const boundaryIndex = await this.evictionManager.withManifest(
        sessionId,
        (manifest) => manifest.addBoundary(boundary)
      );

      // Register with eviction manager
      const queueEntry: BoundaryQueueEntry = {
        sessionId,
        boundaryIndex,
        timestamp,
        sizeBytes: size,
        contentHashes: [contentHash],
      };
      await this.evictionManager.addBoundary(queueEntry);

      logInfo('[FileSnapshotService] Snapshot captured', {
        sessionId,
        messageId,
        path: absolutePath,
        size,
      });
    } catch (error) {
      logWarn('[FileSnapshotService] Failed to capture tool file change', {
        path: params.filePath,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Get snapshot information for a specific boundary.
   */
  async getSnapshotsForBoundary(
    sessionId: string,
    messageId: string
  ): Promise<BoundaryRestoreInfo> {
    this.ensureInitialized();

    const emptyResult: BoundaryRestoreInfo = {
      messageId,
      availableFiles: [],
      evictedFiles: [],
      createdFiles: [],
      hasEvictedContent: false,
    };

    if (!this.settings.enabled) return emptyResult;

    try {
      await this.ensureStorageReady();
      // Load manifest for the session
      const manifest = new SessionSnapshotManifest(
        path.join(this.baseDir, 'manifests'),
        sessionId
      );
      await manifest.initialize();

      // Get file state at boundary
      const files = manifest.getFileStateAtBoundary(messageId);

      // Check which files are still available in content store
      const availableFiles: FileSnapshot[] = [];
      const evictedFiles: Array<{ filePath: string; reason: string }> = [];

      for (const file of files) {
        const hasContent = await this.contentStore.hasContent(file.contentHash);
        if (hasContent) {
          availableFiles.push(file);
        } else {
          evictedFiles.push({
            filePath: file.filePath,
            reason: 'Content evicted due to storage limits',
          });
        }
      }

      return {
        messageId,
        availableFiles,
        evictedFiles,
        createdFiles: [], // Not applicable for single boundary query
        hasEvictedContent: evictedFiles.length > 0,
      };
    } catch (error) {
      logWarn('[FileSnapshotService] Failed to get snapshots for boundary', {
        sessionId,
        messageId,
        cause: error,
      });
      return emptyResult;
    }
  }

  /**
   * Get files that were modified AFTER a specific message boundary.
   * Used for rewind: when rewinding to message A, we want to show files
   * that were changed in messages B, C, etc. (after A) that would be undone.
   */
  async getSnapshotsAfterBoundary(
    sessionId: string,
    messageId: string
  ): Promise<BoundaryRestoreInfo> {
    this.ensureInitialized();

    const emptyResult: BoundaryRestoreInfo = {
      messageId,
      availableFiles: [],
      evictedFiles: [],
      createdFiles: [],
      hasEvictedContent: false,
    };

    if (!this.settings.enabled) return emptyResult;

    try {
      await this.ensureStorageReady();
      // Load manifest for the session
      const manifest = new SessionSnapshotManifest(
        path.join(this.baseDir, 'manifests'),
        sessionId
      );
      await manifest.initialize();

      // Get files changed after boundary (edits with previous content to restore)
      const files = manifest.getFilesChangedAfterBoundary(messageId);

      // Get files created after boundary (to delete on rewind)
      const createdFiles = manifest.getFilesCreatedAfterBoundary(messageId);

      // Build a set of created file paths for quick lookup
      // Files that were created in this scope should NOT be shown as "restore"
      // because they didn't exist before - they should only be shown as "delete"
      const createdFilePaths = new Set(
        createdFiles.map((creation) => creation.filePath)
      );

      // Check which files are still available in content store
      // Exclude files that were also created (those should only show as "delete")
      const availableFiles: FileSnapshot[] = [];
      const evictedFiles: Array<{ filePath: string; reason: string }> = [];

      for (const file of files) {
        // Skip files that were created in this scope - they should only be deleted
        if (createdFilePaths.has(file.filePath)) {
          continue;
        }

        const hasContent = await this.contentStore.hasContent(file.contentHash);
        if (hasContent) {
          availableFiles.push(file);
        } else {
          evictedFiles.push({
            filePath: file.filePath,
            reason: 'Content evicted due to storage limits',
          });
        }
      }

      return {
        messageId,
        availableFiles,
        evictedFiles,
        createdFiles,
        hasEvictedContent: evictedFiles.length > 0,
      };
    } catch (error) {
      logWarn('[FileSnapshotService] Failed to get snapshots after boundary', {
        sessionId,
        messageId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return emptyResult;
    }
  }

  /**
   * Get deleted files for a specific boundary.
   */
  async getDeletedFilesForBoundary(
    sessionId: string,
    messageId: string
  ): Promise<FileDeletion[]> {
    this.ensureInitialized();

    if (!this.settings.enabled) return [];

    try {
      const manifest = new SessionSnapshotManifest(
        path.join(this.baseDir, 'manifests'),
        sessionId
      );
      await manifest.initialize();

      return manifest.getDeletedFilesAtBoundary(messageId);
    } catch {
      return [];
    }
  }

  /**
   * Get content for a snapshot by hash.
   */
  async getSnapshotContent(contentHash: string): Promise<string | null> {
    this.ensureInitialized();

    if (!this.settings.enabled) return null;

    await this.ensureStorageReady();
    return await this.contentStore.getContent(contentHash);
  }

  /**
   * Restore files to disk.
   */
  async restoreFiles(
    snapshots: FileSnapshot[],
    options?: { dryRun?: boolean }
  ): Promise<RestoreResult> {
    this.ensureInitialized();

    const result: RestoreResult = {
      restored: [],
      failed: [],
      skipped: [],
    };

    if (!this.settings.enabled) {
      return result;
    }

    await this.ensureStorageReady();
    for (const snapshot of snapshots) {
      if (options?.dryRun) {
        result.skipped.push({
          filePath: snapshot.filePath,
          reason: 'Dry run mode',
        });
        continue;
      }

      try {
        // Get raw content from store
        const content = await this.contentStore.getContentBuffer(
          snapshot.contentHash
        );

        if (content === null) {
          result.failed.push({
            filePath: snapshot.filePath,
            error: 'Content not found in store',
          });
          continue;
        }

        // Ensure parent directory exists
        const parentDir = path.dirname(snapshot.filePath);
        await fs.mkdir(parentDir, { recursive: true });

        // Write file
        await fs.writeFile(snapshot.filePath, content);

        // Restore original permissions (best-effort; no-op where the platform
        // ignores chmod, e.g. Windows or /mnt/c on WSL).
        if (snapshot.mode !== undefined) {
          try {
            await fs.chmod(snapshot.filePath, snapshot.mode);
          } catch (error) {
            logWarn('[FileSnapshotService] Failed to restore file mode', {
              cause: error,
            });
          }
        }

        result.restored.push({
          filePath: snapshot.filePath,
          size: snapshot.size,
        });
      } catch (error) {
        result.failed.push({
          filePath: snapshot.filePath,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }

    if (result.restored.length > 0) {
      logInfo('[FileSnapshotService] Files restored', {
        count: result.restored.length,
        errorCount: result.failed.length,
      });
    }

    return result;
  }

  /**
   * Delete files that were created (for rewind).
   */
  async deleteCreatedFiles(
    creations: FileCreation[],
    options?: { dryRun?: boolean }
  ): Promise<{
    deleted: string[];
    failed: Array<{ filePath: string; error: string }>;
  }> {
    this.ensureInitialized();

    const result: {
      deleted: string[];
      failed: Array<{ filePath: string; error: string }>;
    } = {
      deleted: [],
      failed: [],
    };

    if (!this.settings.enabled) {
      return result;
    }

    for (const creation of creations) {
      if (options?.dryRun) {
        continue;
      }

      try {
        await fs.unlink(creation.filePath);
        result.deleted.push(creation.filePath);
      } catch (error) {
        // ENOENT is ok - file already doesn't exist
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          result.failed.push({
            filePath: creation.filePath,
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }
    }

    if (result.deleted.length > 0) {
      logInfo('[FileSnapshotService] Files deleted', {
        count: result.deleted.length,
        errorCount: result.failed.length,
      });
    }

    return result;
  }

  /**
   * Clean up stale snapshots older than retention period.
   */
  async cleanupStaleSnapshots(retentionDays: number): Promise<void> {
    this.ensureInitialized();

    if (!this.settings.enabled) return;

    // TODO: Implement stale snapshot cleanup
    // This would scan manifest files, find sessions with lastAccessedAt
    // older than retention period, and clean them up
    logInfo('[FileSnapshotService] Stale snapshot cleanup', {
      days: retentionDays,
    });
  }

  /**
   * Get storage statistics.
   */
  getStorageStats(): {
    totalSizeBytes: number;
    totalBoundaries: number;
    uniqueContents: number;
  } {
    this.ensureInitialized();

    if (!this.settings.enabled) {
      return { totalSizeBytes: 0, totalBoundaries: 0, uniqueContents: 0 };
    }

    if (!this.sharedStorage.loaded) {
      return { totalSizeBytes: 0, totalBoundaries: 0, uniqueContents: 0 };
    }
    return {
      totalSizeBytes: this.evictionManager.getTotalSize(),
      totalBoundaries: this.evictionManager.getQueueLength(),
      uniqueContents: 0, // Would need to query content store
    };
  }

  private ensureInitialized(): void {
    if (!this.initialized) {
      throw new Error(
        'FileSnapshotService not initialized. Call initialize() first.'
      );
    }
  }
}

// Singleton instance
let serviceInstance: FileSnapshotService | null = null;
const fileSnapshotServiceDescriptor = createAgentServiceDescriptor({
  name: 'FileSnapshotService',
  lifecycle: 'agent',
  create: () => new FileSnapshotService(),
});

/**
 * Get the singleton FileSnapshotService instance.
 */
export function getFileSnapshotService(): FileSnapshotService {
  const scoped = getAgentScopedService(fileSnapshotServiceDescriptor);
  if (scoped) {
    return scoped;
  }
  if (!serviceInstance) {
    serviceInstance = new FileSnapshotService();
  }
  return serviceInstance;
}
