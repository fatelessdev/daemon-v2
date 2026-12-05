import fs from 'fs/promises';
import path from 'path';

import { logInfo, logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import type { FileObservation } from '@/services/types';

interface FileTimestampEntry {
  mtime: Date;
  /** The position `mark()` gave this entry when it was recorded. */
  accessSeq: number;
  toolCallId: string;
  operation: 'read' | 'edit' | 'create';
}

interface RecentFileOperation {
  filePath: string;
  toolCallId: string;
  operation: 'read' | 'edit' | 'create';
  timestamp: Date;
}

/**
 * Service to track file modification timestamps and detect external changes.
 * Helps prevent editing conflicts when files are modified outside the LLM session.
 */
export class FileTimestampTracker {
  // eslint-disable-next-line no-use-before-define
  private static instance: FileTimestampTracker | undefined;

  // Map of absolute file paths to their last-seen timestamps
  private fileTimestamps: Map<string, FileTimestampEntry> = new Map();

  // Circular buffer of recent file operations (last N operations)
  private recentOperations: RecentFileOperation[] = [];

  private readonly maxRecentOperations = 10;

  // Each path's latest position in the order `mark()` hands out. An
  // observation commits only if no tracking op or untrack on its path took a
  // later position; a superseded one records and logs nothing, and a committed
  // baseline stays until a later one commits or an untrack removes it.
  private operations: Map<string, number> = new Map();

  private lastOperation = 0;

  private clearedAt = 0;

  // Each recent context row's position in the same order: an access
  // recorded at a later position followed the row.
  private contextRowSeqs = new Map<string, number>();

  static getInstance(): FileTimestampTracker {
    if (!FileTimestampTracker.instance) {
      FileTimestampTracker.instance = new FileTimestampTracker();
    }
    return FileTimestampTracker.instance;
  }

  /**
   * Track a file operation and record its modification time, unless superseded.
   */
  private async trackFileOperation(
    filePath: string,
    toolCallId: string,
    operation: 'read' | 'edit' | 'create',
    observed?: FileObservation
  ): Promise<boolean> {
    const absolutePath = path.resolve(filePath);
    const observedAt = observed?.observedAt ?? this.mark();
    if (this.superseded(absolutePath, observedAt)) return false;
    this.operations.set(absolutePath, observedAt);

    try {
      const stats = observed ?? (await fs.stat(absolutePath));
      if (this.superseded(absolutePath, observedAt)) return false;
      this.fileTimestamps.set(absolutePath, {
        mtime: stats.mtime,
        // Recorded, not observed: an access whose stat began before a context
        // row and finished after it still followed that row.
        accessSeq: this.mark(),
        toolCallId,
        operation,
      });

      this.addToRecentOperations({
        filePath: absolutePath,
        toolCallId,
        operation,
        timestamp: new Date(),
      });
      return true;
    } catch (error) {
      if (this.superseded(absolutePath, observedAt)) return false;
      logWarn('[FileTimestampTracker] Failed to track file operation', {
        path: absolutePath,
        error: error instanceof Error ? error.message : 'Unknown error',
        value: `operation: ${operation}`,
      });
      return false;
    }
  }

  private superseded(absolutePath: string, observedAt: number): boolean {
    return (this.operations.get(absolutePath) ?? this.clearedAt) > observedAt;
  }

  /** The next position in the order of tracking operations. */
  mark(): number {
    return ++this.lastOperation;
  }

  /**
   * Track a file read operation and record its modification time
   */
  async trackFileRead(
    filePath: string,
    toolCallId: string,
    observed?: FileObservation
  ): Promise<boolean> {
    return this.trackFileOperation(filePath, toolCallId, 'read', observed);
  }

  /**
   * Track a file write operation and update its modification time
   */
  async trackFileWrite(
    filePath: string,
    toolCallId: string,
    operation: 'edit' | 'create',
    observed?: FileObservation
  ): Promise<boolean> {
    return this.trackFileOperation(filePath, toolCallId, operation, observed);
  }

  /**
   * Drop all tracking for a file that no longer exists on disk (deleted or
   * renamed away), superseding any observation of it still pending, so no
   * stale entry vouches for a file recreated at the path. A no-op when a
   * tracking op started after `observedAt`, the mark taken before the look
   * that found the file gone: that op saw the path later.
   */
  untrackFile(filePath: string, observedAt: number): boolean {
    const absolutePath = path.resolve(filePath);
    if (this.superseded(absolutePath, observedAt)) {
      return false;
    }
    this.fileTimestamps.delete(absolutePath);
    this.operations.set(absolutePath, observedAt);
    this.recentOperations = this.recentOperations.filter(
      (operation) => operation.filePath !== absolutePath
    );
    return true;
  }

  /**
   * Check if a file has been modified externally since last tracked
   * @returns true if file was modified externally, false otherwise
   */
  async hasFileChangedExternally(filePath: string): Promise<boolean> {
    return (await this.inspect(path.resolve(filePath))) !== undefined;
  }

  /**
   * Compares a tracked file on disk against the entry current when the stat
   * finishes, returning it when changed: untracked meanwhile gives none, and
   * a baseline replaced meanwhile is inspected again (the stat may predate it).
   */
  private async inspect(
    absolutePath: string
  ): Promise<FileTimestampEntry | undefined> {
    const trackedEntry = this.fileTimestamps.get(absolutePath);

    if (!trackedEntry) {
      return undefined;
    }

    let current: Date | 'missing' | undefined;
    let failure: unknown;
    try {
      current = (await fs.stat(absolutePath)).mtime;
    } catch (error) {
      failure = error;
    }

    if (this.fileTimestamps.get(absolutePath) !== trackedEntry) {
      return this.inspect(absolutePath);
    }

    if (current === undefined) {
      // Missing means deleted, a change; other stat failures read as unchanged.
      if (getErrorCode(failure) !== 'ENOENT') {
        logWarn('[FileTimestampTracker] Failed to check file changes', {
          path: absolutePath,
          error: failure instanceof Error ? failure.message : 'Unknown error',
        });
        return undefined;
      }
      current = 'missing';
    }

    if (
      current !== 'missing' &&
      current.getTime() === trackedEntry.mtime.getTime()
    ) {
      return undefined;
    }

    logInfo('[FileTimestampTracker] External file change detected', {
      path: absolutePath,
      toolCallId: trackedEntry.toolCallId,
      value: `${trackedEntry.operation} - tracked: ${trackedEntry.mtime.toISOString()}, current: ${current === 'missing' ? current : current.toISOString()}`,
    });
    return trackedEntry;
  }

  /**
   * Get list of recently accessed files that have been modified externally
   * @returns Array of file paths that were recently accessed and have external changes
   */
  async getRecentlyChangedFiles(): Promise<string[]> {
    const uniqueRecentFiles = new Set(
      this.recentOperations.map((op) => op.filePath)
    );

    const checkPromises = Array.from(uniqueRecentFiles).map(
      async (filePath) => {
        const changedAgainst = await this.inspect(filePath);
        return { filePath, changedAgainst };
      }
    );

    const results = await Promise.all(checkPromises);
    return results.flatMap(({ filePath, changedAgainst }) =>
      changedAgainst && this.fileTimestamps.get(filePath) === changedAgainst
        ? [filePath]
        : []
    );
  }

  /**
   * Get the last tracked timestamp for a file
   */
  getTrackedTimestamp(filePath: string): FileTimestampEntry | undefined {
    const absolutePath = path.resolve(filePath);
    return this.fileTimestamps.get(absolutePath);
  }

  /** Records that a context row was written after every operation marked so far. */
  recordContextRow(rowId: string): void {
    // A missing entry already reads as "before every operation".
    if (this.lastOperation === 0) return;
    this.contextRowSeqs.set(rowId, this.lastOperation);
    if (this.contextRowSeqs.size > this.maxRecentOperations) {
      this.contextRowSeqs.delete(this.contextRowSeqs.keys().next().value!);
    }
  }

  /** True if access `accessSeq` followed `rowId`; unrecorded rows predate it. */
  accessFollowsContextRow(accessSeq: number, rowId: string): boolean {
    return accessSeq > (this.contextRowSeqs.get(rowId) ?? 0);
  }

  /** Clear tracked timestamps and context rows, never the operation order. */
  clearAll(): void {
    this.fileTimestamps.clear();
    this.operations.clear();
    this.clearedAt = this.mark();
    this.recentOperations = [];
    this.contextRowSeqs.clear();
    logInfo('[FileTimestampTracker] Cleared all tracked timestamps', {});
  }

  private addToRecentOperations(operation: RecentFileOperation): void {
    this.recentOperations.push(operation);

    // Keep only the last N operations
    if (this.recentOperations.length > this.maxRecentOperations) {
      this.recentOperations.shift();
    }
  }
}

const fileTimestampTrackerDescriptor = createAgentServiceDescriptor({
  name: 'FileTimestampTracker',
  lifecycle: 'agent',
  create: () => new FileTimestampTracker(),
});

// Export singleton instance getter
export function getFileTimestampTracker(): FileTimestampTracker {
  const scoped = getAgentScopedService(fileTimestampTrackerDescriptor);
  if (scoped) {
    return scoped;
  }
  return FileTimestampTracker.getInstance();
}
