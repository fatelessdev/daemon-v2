import fs from 'fs/promises';
import path from 'path';

import { logInfo, logWarn } from '@factory/logging';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

import { replaceEntry } from '@/agent/file-edit/utils';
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
  FileSnapshot,
  PendingCommitOutcome,
  RestoreResult,
  SnapshotSettings,
  ToolFileCapture,
  ToolFileChange,
} from '@/services/snapshots/types';

import type {
  ExecuteRewindRequest,
  ExecuteRewindResult,
} from '@factory/droid-sdk-core/protocol/droid';

interface FileSnapshotServiceConfig {
  baseDir?: string;
  settings?: SnapshotSettings;
}

interface SharedSnapshotStorage {
  contentStore: FileSnapshotStore;
  evictionManager: SnapshotEvictionManager;
  manifests: Map<
    string,
    { ready: Promise<SessionSnapshotManifest>; users: number }
  >;
  ready?: Promise<void>;
  loaded: boolean;
}

const storageByDirectory = new Map<string, SharedSnapshotStorage>();

/**
 * The actions a rewind offers, keyed by the entry each acts on, each after
 * the sources it depends on. A source removed from `offered` keeps its
 * destinations offered until `withholdOrphans` runs.
 */
interface RewindPlan {
  offered: Map<string, FileSnapshot | FileCreation>;
  withholdOrphans: () => void;
  evictedFiles: () => Array<{ filePath: string; reason: string }>;
}

/**
 * The entry a record's replay acts on: the one its tool recorded. A record
 * without one, as an older CLI wrote or saved it back, is keyed by its path
 * and never replayed. One offered action per entry, so it is also the key a
 * rewind client selects an offered action by.
 */
export function recordedEntry({
  filePath,
  target,
}: FileSnapshot | FileCreation): string {
  return target ?? filePath;
}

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
        settings: this.settings,
      });
      shared = {
        contentStore,
        evictionManager,
        manifests: new Map(),
        loaded: false,
      };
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
          await this.evictionManager.initialize();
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
   * A `pending` content capture, with the creation of `createsPath` when the
   * change also produces that file, is kept from rewind until its change is
   * settled (commitToolFileChange or cancelToolFileChange). Resolves to the
   * capture's identity, or undefined when nothing was recorded.
   */
  async captureToolFileChange(
    params: ToolFileChange
  ): Promise<ToolFileCapture | undefined> {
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
      const { filePath, target, toolCallId } = params;
      const absolutePath = path.resolve(filePath);
      const timestamp = Date.now();

      // For 'create' operations, track the creation (no content to store)
      if (params.operation === 'create') {
        const creation: FileCreation = {
          filePath: absolutePath,
          createdAt: timestamp,
          toolCallId,
          target,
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

        const boundaryIndex = await this.withManifest(sessionId, (manifest) =>
          manifest.addBoundary(boundary)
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
        return { sessionId, boundaryIndex, timestamp };
      }

      // For edit/apply-patch operations, store the OLD content
      const { content, pending } = params;
      const contentHash = await this.contentStore.storeContent(content);
      const size = Buffer.isBuffer(content)
        ? content.length
        : Buffer.byteLength(content);

      // Capture the original file mode so rewind doesn't widen permissions.
      let mode: number | undefined;
      try {
        mode = (await fs.stat(target)).mode;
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
        target,
      };
      const creations: FileCreation[] = pending?.createsPath
        ? [
            {
              filePath: path.resolve(pending.createsPath),
              createdAt: timestamp,
              toolCallId,
              target: pending.createsPath,
            },
          ]
        : [];

      // Write immediately to manifest as a single-file boundary
      const boundary = {
        messageId,
        messageIndex,
        timestamp,
        files: pending ? [] : [snapshot],
        deletions: [],
        creations: [],
        totalSize: size,
        ...(pending ? { pending: { files: [snapshot], creations } } : {}),
      };

      const boundaryIndex = await this.withManifest(sessionId, (manifest) =>
        manifest.addBoundary(boundary)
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
      return { sessionId, boundaryIndex, timestamp };
    } catch (error) {
      logWarn('[FileSnapshotService] Failed to capture tool file change', {
        path: params.filePath,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Commits a pending capture once its destructive change has landed.
   * Resolves to whether rewind now offers it, with the reason when it does
   * not (its content evicted, or dropped by an older writer); rejects when
   * the commit did not reach disk.
   */
  commitToolFileChange({
    sessionId,
    boundaryIndex,
    timestamp,
  }: ToolFileCapture): Promise<PendingCommitOutcome> {
    return this.withManifest(sessionId, (manifest) =>
      manifest.commitPending(boundaryIndex, timestamp, (contentHash) =>
        this.contentStore.hasContent(contentHash)
      )
    );
  }

  /**
   * Settles a pending capture whose destructive change definitely did not
   * land, so the file it would have created withholds nothing recorded
   * after it; rejects when the settlement did not reach disk.
   */
  cancelToolFileChange({
    sessionId,
    boundaryIndex,
    timestamp,
  }: ToolFileCapture): Promise<void> {
    return this.withManifest(sessionId, (manifest) =>
      manifest.cancelPending(boundaryIndex, timestamp)
    );
  }

  /**
   * Runs `use` with the one in-memory manifest for a session in this snapshot
   * directory. Concurrent captures share the instance, so neither publishes a
   * copy missing the other's boundary; the instance is dropped when its last
   * user leaves, so idle sessions are not kept resident.
   */
  private async withManifest<T>(
    sessionId: string,
    use: (manifest: SessionSnapshotManifest) => Promise<T>
  ): Promise<T> {
    const { manifests } = this.sharedStorage;
    let entry = manifests.get(sessionId);
    if (!entry) {
      const manifest = new SessionSnapshotManifest(
        path.join(this.baseDir, 'manifests'),
        sessionId,
        { autoSave: true }
      );
      entry = { ready: manifest.initialize().then(() => manifest), users: 0 };
      manifests.set(sessionId, entry);
    }
    entry.users++;
    try {
      return await use(await entry.ready);
    } finally {
      if (--entry.users === 0) {
        manifests.delete(sessionId);
      }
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
   * What a rewind to `messageId` undoes: files changed at or after it, with
   * the content to restore, and files created there, to delete. Each file
   * gets the action its first recorded event implies, a preimage to restore
   * or a creation to delete, whichever path its records name it by; a
   * moved-to file holds its sources' only copy, so it is touched only
   * together with, and after, the undo of every source recorded with it. A
   * cycle of moves, such as a swap, has no such order and is not undone.
   * Actions withheld, including any `selected` rejects, are reported in
   * `evictedFiles` with the reason; there, and in a reason, a path is the
   * recorded entry (see `recordedEntry`), as clients select actions by it.
   */
  async getSnapshotsAfterBoundary(
    sessionId: string,
    messageId: string,
    selected: (action: FileSnapshot | FileCreation) => boolean = () => true
  ): Promise<BoundaryRestoreInfo> {
    const plan = await this.planRewind(sessionId, messageId, selected);
    const availableFiles: FileSnapshot[] = [];
    const createdFiles: FileCreation[] = [];
    for (const action of plan.offered.values()) {
      if ('contentHash' in action) availableFiles.push(action);
      else createdFiles.push(action);
    }
    const evictedFiles = plan.evictedFiles();
    return {
      messageId,
      availableFiles,
      evictedFiles,
      createdFiles,
      hasEvictedContent: evictedFiles.length > 0,
    };
  }

  private async planRewind(
    sessionId: string,
    messageId: string,
    selected: (action: FileSnapshot | FileCreation) => boolean
  ): Promise<RewindPlan> {
    this.ensureInitialized();

    const emptyPlan: RewindPlan = {
      offered: new Map(),
      withholdOrphans: () => {},
      evictedFiles: () => [],
    };

    if (!this.settings.enabled) return emptyPlan;

    try {
      await this.ensureStorageReady();
      // Load manifest for the session
      const manifest = new SessionSnapshotManifest(
        path.join(this.baseDir, 'manifests'),
        sessionId
      );
      await manifest.initialize();

      // Records name a file by the path its tool was given, so one file can
      // be recorded under several paths through symlinks, and replaying an
      // action under one path would undo the action under another. Actions
      // are keyed by the entry their replay changes.
      const actions = new Map<string, FileSnapshot | FileCreation>();
      const sourcesOf = new Map<string, string[]>();
      // Where the content now at an entry started, before moves brought it.
      const originOf = new Map<string, string>();
      const uncommittedDestinations = new Set<string>();
      let incomplete = false;
      for (const {
        files,
        creations,
        pending,
      } of manifest.getBoundariesFromMessage(messageId)) {
        const restores = files.map(
          (file) => [recordedEntry(file), file] as const
        );
        const deletes = creations.map(
          (creation) => [recordedEntry(creation), creation] as const
        );
        for (const [entry, event] of [...restores, ...deletes]) {
          if (!actions.has(entry)) actions.set(entry, event);
        }
        const origins = restores.map(
          ([source]) => [source, originOf.get(source) ?? source] as const
        );
        for (const [entry] of deletes) {
          // Content moved back to where it started is the entry's own, so
          // replacing or removing it waits for no other undo.
          sourcesOf.set(entry, [
            ...(sourcesOf.get(entry) ?? []),
            ...origins.flatMap(([source, origin]) =>
              origin === entry ? [] : [source]
            ),
          ]);
          // A record of several sources does not say which one the content
          // came from; the entry, whose sources stay recorded, stands for it.
          originOf.set(entry, origins.length === 1 ? origins[0][1] : entry);
        }
        // A rename may have landed without its record being committed; an
        // earlier action at its destination would then undo the wrong file.
        for (const creation of pending?.creations ?? []) {
          uncommittedDestinations.add(recordedEntry(creation));
        }
        // Every capture records a file or a creation, so a boundary with
        // neither and no pending record may be one an older writer saved
        // after dropping the pending record it could not read. It may also
        // be a genuinely empty placeholder; nothing in the record tells the
        // two apart, so the range is withheld rather than guessed at.
        incomplete ||= !pending && files.length === 0 && creations.length === 0;
      }

      // Sources come before the entries that depend on them.
      const offered = new Map<string, FileSnapshot | FileCreation>();
      const visited = new Set<string>();
      const visit = (entry: string) => {
        if (visited.has(entry)) return;
        visited.add(entry);
        for (const source of sourcesOf.get(entry) ?? []) visit(source);
        offered.set(entry, actions.get(entry)!);
      };
      for (const entry of actions.keys()) visit(entry);
      const onCycle = (entry: string) => {
        const upstream = new Set(sourcesOf.get(entry));
        for (const source of upstream) {
          for (const next of sourcesOf.get(source) ?? []) upstream.add(next);
        }
        return upstream.has(entry);
      };
      const reasons = new Map<string, string>();
      const withhold = (entry: string, reason: string) => {
        if (offered.delete(entry)) reasons.set(entry, reason);
      };
      // Withholding a source orphans its destinations in turn.
      const withholdOrphans = () => {
        for (let changed = true; changed;) {
          changed = false;
          for (const [entry, sources] of sourcesOf) {
            const missing =
              offered.has(entry) && sources.find((s) => !offered.has(s));
            if (missing) {
              withhold(entry, `Kept because ${missing} cannot be undone`);
              changed = true;
            }
          }
        }
      };
      for (const [entry, action] of actions) {
        if (
          'contentHash' in action &&
          !(await this.contentStore.hasContent(action.contentHash))
        ) {
          withhold(entry, 'Content evicted due to storage limits');
        } else if (action.target === undefined) {
          // The path its tool was given may have led to another file then,
          // or lead to another one now; the record does not say which.
          withhold(entry, 'Recorded before this version; restore it by hand');
        } else if (incomplete) {
          withhold(entry, 'A recovery record in this range is incomplete');
        } else if (uncommittedDestinations.has(entry)) {
          withhold(
            entry,
            'A later change to it has no committed recovery record'
          );
        } else if (onCycle(entry)) {
          // Each action of a cycle waits for another's undo, so none can
          // run first.
          withhold(entry, 'Part of a cycle of moves that cannot be undone');
        } else if (!selected(action)) {
          withhold(entry, 'Not selected');
        }
      }
      withholdOrphans();
      return {
        offered,
        withholdOrphans,
        evictedFiles: () =>
          [...actions.keys()].flatMap((entry) => {
            const reason = reasons.get(entry);
            return reason ? [{ filePath: entry, reason }] : [];
          }),
      };
    } catch (error) {
      logWarn('[FileSnapshotService] Failed to get snapshots after boundary', {
        sessionId,
        messageId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return emptyPlan;
    }
  }

  /**
   * Replays what a rewind to `messageId` offers of what a client selects,
   * each action by the entry it acts on (see `recordedEntry`), a restore
   * also by its content. The selection is planned like the offer and
   * replayed one action at a time in its order, so a moved-to file is
   * restored or deleted only once the undo of every source recorded with it
   * has succeeded, never removing the moved content's only copy. Actions
   * kept for that, and a selection no longer offered, count as failed.
   */
  async rewindFiles(
    sessionId: string,
    {
      messageId,
      filesToRestore,
      filesToDelete,
    }: Pick<
      ExecuteRewindRequest['params'],
      'messageId' | 'filesToRestore' | 'filesToDelete'
    >
  ): Promise<Omit<ExecuteRewindResult, 'newSessionId'>> {
    const plan = await this.planRewind(sessionId, messageId, (action) =>
      'contentHash' in action
        ? filesToRestore.some(
            (file) =>
              file.filePath === recordedEntry(action) &&
              file.contentHash === action.contentHash
          )
        : filesToDelete.some((file) => file.filePath === recordedEntry(action))
    );
    const counts = {
      restoredCount: 0,
      deletedCount: 0,
      failedRestoreCount: filesToRestore.length,
      failedDeleteCount: filesToDelete.length,
    };
    // A failed action's dependents leave `offered` before the loop reaches
    // them. A deletion of an already absent file neither deletes nor fails.
    for (const [entry, action] of plan.offered) {
      if ('contentHash' in action) {
        if ((await this.restoreFiles([action])).restored.length > 0) {
          counts.restoredCount++;
          counts.failedRestoreCount--;
          continue;
        }
      } else {
        const { deleted, failed } = await this.deleteCreatedFiles([action]);
        if (failed.length === 0) {
          counts.deletedCount += deleted.length;
          counts.failedDeleteCount--;
          continue;
        }
      }
      plan.offered.delete(entry);
      plan.withholdOrphans();
    }
    return counts;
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

        // The recorded entry is replaced, a symlink there included, by a
        // file no more readable than the one restored: private when its
        // mode is unknown.
        const target = recordedEntry(snapshot);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await replaceEntry(target, content, snapshot.mode ?? 0o600);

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
        await fs.unlink(recordedEntry(creation));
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
