import fs from 'fs/promises';
import path from 'path';

import { logInfo, logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { PendingCommitWithheld } from '@/services/snapshots/enums';
import { createFileReplacer } from '@/services/snapshots/FileSnapshotStore';
import { manifestSchema } from '@/services/snapshots/schemas';
import type {
  FileDeletion,
  FileReplacer,
  FileSnapshot,
  MessageBoundarySnapshot,
  PendingCommitOutcome,
  SessionSnapshotManifestData as ManifestData,
} from '@/services/snapshots/types';

interface ManifestOptions {
  autoSave?: boolean;
}

/**
 * Manages the snapshot manifest for a single session.
 *
 * Tracks which files were modified at each message boundary (rewind point).
 */
export class SessionSnapshotManifest {
  private baseDir: string;

  private sessionId: string;

  private manifestPath: string;

  private data: ManifestData;

  private options: ManifestOptions;

  private initialized = false;

  private writeManifest: FileReplacer;

  constructor(
    baseDir: string,
    sessionId: string,
    options: ManifestOptions = {}
  ) {
    this.baseDir = baseDir;
    this.sessionId = sessionId;
    this.manifestPath = path.join(baseDir, `${sessionId}.snapshots.json`);
    this.writeManifest = createFileReplacer(this.manifestPath);
    this.options = options;
    this.data = this.createEmptyManifest();
  }

  private createEmptyManifest(): ManifestData {
    const now = Date.now();
    return {
      sessionId: this.sessionId,
      version: 1,
      createdAt: now,
      lastAccessedAt: now,
      boundaries: [],
      oldestAvailableBoundaryIndex: 0,
      evictedBoundaryCount: 0,
    };
  }

  /**
   * Initialize the manifest, loading existing data if available. A missing
   * or corrupt file starts fresh; any other read failure rejects, since a
   * fresh manifest would overwrite the session's real one on the next save.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    await fs.mkdir(this.baseDir, { recursive: true });

    let content: string | undefined;
    try {
      content = await fs.readFile(this.manifestPath, 'utf-8');
    } catch (error) {
      if (getErrorCode(error) !== 'ENOENT') throw error;
    }
    if (content !== undefined) {
      try {
        const data: ManifestData = manifestSchema.parse(JSON.parse(content));
        this.data = data;
        logInfo('[SessionSnapshotManifest] Loaded existing manifest', {
          sessionId: this.sessionId,
          count: data.boundaries.length,
        });
      } catch (error) {
        logWarn(
          '[SessionSnapshotManifest] Corrupted manifest, starting fresh',
          { sessionId: this.sessionId, cause: error }
        );
      }
    }

    this.initialized = true;
  }

  /**
   * Get the raw manifest data.
   */
  getData(): ManifestData {
    this.ensureInitialized();
    return this.data;
  }

  /**
   * Add a new boundary to the manifest. Resolves to the index it landed at.
   */
  async addBoundary(boundary: MessageBoundarySnapshot): Promise<number> {
    this.ensureInitialized();

    // Calculate totalSize if not set
    if (boundary.totalSize === undefined) {
      boundary.totalSize = boundary.files.reduce((sum, f) => sum + f.size, 0);
    }

    // Ensure deletions array exists
    if (!boundary.deletions) {
      boundary.deletions = [];
    }

    this.data.lastAccessedAt = Date.now();

    // Under autoSave the boundary joins with its save; a failed save adds none.
    if (this.options.autoSave) {
      return await this.commit([boundary]);
    }
    return this.data.boundaries.push(boundary) - 1;
  }

  /**
   * Get a boundary by message ID.
   */
  getBoundaryByMessageId(
    messageId: string
  ): MessageBoundarySnapshot | undefined {
    this.ensureInitialized();
    return this.data.boundaries.find(
      (b: MessageBoundarySnapshot) => b.messageId === messageId
    );
  }

  /**
   * Get a boundary by index.
   */
  getBoundaryByIndex(index: number): MessageBoundarySnapshot | undefined {
    this.ensureInitialized();
    if (index < 0 || index >= this.data.boundaries.length) {
      return undefined;
    }
    return this.data.boundaries[index];
  }

  /**
   * Commits the pending captures of the boundary `timestamp` identifies at
   * `boundaryIndex` into its eligible lists, resolving to whether rewind now
   * offers them and, when it does not, why; a failed write rejects. Eviction
   * deletes content without touching the manifest, so `retained` is asked
   * whether each pending file's content survives, inside the serialized write
   * and again after it, since eviction can delete it while the write is in
   * flight.
   */
  commitPending(
    boundaryIndex: number,
    timestamp: number,
    retained: (contentHash: string) => Promise<boolean>
  ): Promise<PendingCommitOutcome> {
    this.ensureInitialized();
    const withheld = (reason: PendingCommitWithheld): PendingCommitOutcome => ({
      offered: false,
      withheld: reason,
    });
    return this.writeManifest(async (replace) => {
      const boundary = this.data.boundaries[boundaryIndex];
      if (boundary?.timestamp !== timestamp) {
        return withheld(PendingCommitWithheld.Unidentified);
      }
      const { pending, ...committed } = boundary;
      if (!pending) {
        return withheld(PendingCommitWithheld.Dropped);
      }
      const survives = async () =>
        (
          await Promise.all(pending.files.map((f) => retained(f.contentHash)))
        ).every(Boolean);
      if (!(await survives())) {
        return withheld(PendingCommitWithheld.Evicted);
      }
      committed.files = [...boundary.files, ...pending.files];
      committed.creations = [...boundary.creations, ...pending.creations];
      const boundaries = this.data.boundaries.map((b) =>
        b === boundary ? committed : b
      );
      await replace(JSON.stringify({ ...this.data, boundaries }, null, 2));
      this.data.boundaries = boundaries;
      return (await survives())
        ? { offered: true }
        : withheld(PendingCommitWithheld.Evicted);
    });
  }

  /**
   * Settles the pending captures of the boundary `timestamp` identifies at
   * `boundaryIndex` as a change that did not land: the files they would
   * have created no longer withhold later actions there. The source records
   * stay pending, never offered, so the boundary still reads as a capture,
   * not one an older writer emptied. A boundary that no longer holds them
   * has nothing to cancel; a failed write rejects.
   */
  cancelPending(boundaryIndex: number, timestamp: number): Promise<void> {
    this.ensureInitialized();
    return this.writeManifest(async (replace) => {
      const boundary = this.data.boundaries[boundaryIndex];
      if (
        boundary?.timestamp !== timestamp ||
        !boundary.pending?.creations.length
      ) {
        return;
      }
      const cancelled = {
        ...boundary,
        pending: { files: boundary.pending.files, creations: [] },
      };
      const boundaries = this.data.boundaries.map((b) =>
        b === boundary ? cancelled : b
      );
      await replace(JSON.stringify({ ...this.data, boundaries }, null, 2));
      this.data.boundaries = boundaries;
    });
  }

  /**
   * Get total size across all boundaries.
   */
  getTotalSize(): number {
    this.ensureInitialized();
    return this.data.boundaries.reduce(
      (sum: number, b: MessageBoundarySnapshot) => sum + b.totalSize,
      0
    );
  }

  /**
   * Get total number of boundaries.
   */
  getBoundaryCount(): number {
    this.ensureInitialized();
    return this.data.boundaries.length;
  }

  /**
   * Get all content hashes referenced by this manifest.
   */
  getAllContentHashes(): Set<string> {
    this.ensureInitialized();
    const hashes = new Set<string>();

    for (const boundary of this.data.boundaries) {
      for (const file of [
        ...boundary.files,
        ...(boundary.pending?.files ?? []),
      ]) {
        hashes.add(file.contentHash);
      }
    }

    return hashes;
  }

  /**
   * Get content hashes for a specific boundary.
   */
  getContentHashesForBoundary(boundaryIndex: number): string[] {
    this.ensureInitialized();
    const boundary = this.data.boundaries[boundaryIndex];
    if (!boundary) return [];

    return [...boundary.files, ...(boundary.pending?.files ?? [])].map(
      (f: FileSnapshot) => f.contentHash
    );
  }

  /**
   * Get the file state at a specific boundary.
   * Returns the latest version of each file up to and including that boundary.
   */
  getFileStateAtBoundary(messageId: string): FileSnapshot[] {
    this.ensureInitialized();

    // Find the LAST boundary with this messageId (there may be multiple with immediate writes)
    let targetIndex = -1;
    for (let i = this.data.boundaries.length - 1; i >= 0; i--) {
      if (this.data.boundaries[i].messageId === messageId) {
        targetIndex = i;
        break;
      }
    }
    if (targetIndex === -1) return [];

    // Build map of latest file versions (path -> snapshot)
    const fileMap = new Map<string, FileSnapshot>();

    for (let i = 0; i <= targetIndex; i++) {
      const boundary = this.data.boundaries[i];
      for (const file of boundary.files) {
        fileMap.set(file.filePath, file);
      }
    }

    return Array.from(fileMap.values());
  }

  /**
   * Get deleted files at a specific boundary.
   */
  getDeletedFilesAtBoundary(messageId: string): FileDeletion[] {
    this.ensureInitialized();

    // Find the LAST boundary with this messageId (there may be multiple with immediate writes)
    let targetIndex = -1;
    for (let i = this.data.boundaries.length - 1; i >= 0; i--) {
      if (this.data.boundaries[i].messageId === messageId) {
        targetIndex = i;
        break;
      }
    }
    if (targetIndex === -1) return [];

    const deletions: FileDeletion[] = [];
    for (let i = 0; i <= targetIndex; i++) {
      const boundary = this.data.boundaries[i];
      if (boundary.deletions) {
        deletions.push(...boundary.deletions);
      }
    }

    return deletions;
  }

  /**
   * The boundaries recorded from the first one for `messageId` on, in
   * recording order and evicted ones included: every event a rewind to that
   * message undoes. Empty for an unknown message.
   */
  getBoundariesFromMessage(messageId: string): MessageBoundarySnapshot[] {
    this.ensureInitialized();
    const start = this.data.boundaries.findIndex(
      (b) => b.messageId === messageId
    );
    return start === -1 ? [] : this.data.boundaries.slice(start);
  }

  /**
   * Save the manifest to disk.
   */
  async save(): Promise<void> {
    await this.commit([]);
  }

  /**
   * Writes the manifest with `added` appended and resolves to the index
   * `added` starts at once the write has landed. The append happens inside
   * the serialized write, so the next queued write sees it; a failed write
   * rejects only its own caller and adds nothing.
   */
  private commit(added: MessageBoundarySnapshot[]): Promise<number> {
    this.ensureInitialized();

    return this.writeManifest(async (replace) => {
      const boundaries = [...this.data.boundaries, ...added];
      await replace(JSON.stringify({ ...this.data, boundaries }, null, 2));
      this.data.boundaries.push(...added);
      return boundaries.length - added.length;
    });
  }

  private ensureInitialized(): void {
    if (!this.initialized) {
      throw new Error(
        'SessionSnapshotManifest not initialized. Call initialize() first.'
      );
    }
  }
}
