import * as fs from 'fs';
import * as path from 'path';

import { getErrorCode } from '@factory/utils/errors/errorCode';

import {
  LocalCopyGap,
  LocalCopyKind,
  TranscriptSyncOutcome,
} from '@/services/space-sync/enums';
import {
  CopyGapTracker,
  ensureDirectory,
  ensurePrivateDirectory,
  listTempFiles,
  makeWritable,
  permissionBits,
  readJsonFile,
  removeAll,
  removeTempFiles,
  withFileLock,
  writeFileAtomic,
  writeJsonFile,
} from '@/services/space-sync/files';
import { getSpaceLayout, isContextId } from '@/services/space-sync/layout';
import {
  type MirrorState,
  MirrorStateSchema,
} from '@/services/space-sync/schema';
import type {
  CopyGapCounts,
  MirrorSyncResult,
  SpaceLayout,
  SpaceSyncApi,
} from '@/services/space-sync/types';

import type { ContextSession } from '@factory/droid-sdk-core/protocol/context';

const READ_ONLY_MODE = 0o444;

const DEFAULT_LOCK_WAIT_MS = 0;

/**
 * Read-only local copy of a space's session transcripts, shared by every
 * session on the machine attached to the space. Transcripts are append-only on the server, so each
 * sync reads only records after the last mirrored sequence.
 */
export class SpaceMirror {
  readonly layout: SpaceLayout;

  private queue: Promise<unknown> = Promise.resolve();

  private readonly gaps: CopyGapTracker;

  constructor(
    readonly spaceId: string,
    private readonly api: SpaceSyncApi,
    root?: string
  ) {
    this.layout = getSpaceLayout(spaceId, root);
    this.gaps = new CopyGapTracker(spaceId, LocalCopyKind.Transcripts);
  }

  private get statePath(): string {
    return path.join(this.layout.syncDir, 'sessions.json');
  }

  transcriptPath(sessionId: string): string {
    return path.join(this.layout.sessionsDir, `${sessionId}.jsonl`);
  }

  private get lockPath(): string {
    return path.join(this.layout.syncDir, 'sessions.lock');
  }

  /** Serializes operations on this copy within the process. */
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /**
   * Deletes the transcript copies and their state under the copy's lock, so
   * no sync in any process writes into it meanwhile. False when another
   * process held the lock for the whole wait.
   */
  async clear(lockWaitMs = DEFAULT_LOCK_WAIT_MS): Promise<boolean> {
    return await this.enqueue(async () => {
      const outcome = await withFileLock(this.lockPath, lockWaitMs, () =>
        removeAll([this.layout.sessionsDir, this.statePath])
      );
      return outcome !== undefined;
    });
  }

  async sync(lockWaitMs = DEFAULT_LOCK_WAIT_MS): Promise<MirrorSyncResult> {
    return await this.enqueue(async () => {
      await ensurePrivateDirectory(this.layout.spaceDir);
      const outcome = await withFileLock(this.lockPath, lockWaitMs, () =>
        this.syncLocked()
      );
      return outcome?.value ?? { updated: [], redownloaded: [], locked: true };
    });
  }

  private async syncLocked(): Promise<MirrorSyncResult> {
    const result: MirrorSyncResult = {
      updated: [],
      redownloaded: [],
      locked: false,
    };
    const state = (await readJsonFile(this.statePath, MirrorStateSchema)) ?? {
      version: 1,
      sessions: {},
    };
    const sessions: ContextSession[] = [];
    let omittedSessions = 0;
    let cursor: string | undefined;
    do {
      const page = await this.api.listSessions(cursor);
      sessions.push(...page.items);
      omittedSessions += page.omittedItems ?? 0;
      cursor = page.nextCursor;
    } while (cursor);

    await ensureDirectory(this.layout.sessionsDir);
    // Another process may have crashed mid-write since the last pass.
    const temps = await removeTempFiles(
      this.spaceId,
      await listTempFiles(this.layout.sessionsDir)
    );
    if (temps > 0) result.orphanTempsRemoved = temps;
    await writeFileAtomic(
      path.join(this.layout.sessionsDir, 'index.json'),
      `${JSON.stringify(
        sessions
          .map((session) => ({
            sessionId: session.sessionId,
            parentSessionId: session.parentSessionId,
            ownerKind: session.ownerKind,
            ownerId: session.ownerId,
            lastSequence: session.lastSequence,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
          }))
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
        null,
        2
      )}\n`,
      READ_ONLY_MODE
    );

    let invalidSessionIds = 0;
    for (const session of sessions) {
      if (!isContextId(session.sessionId)) {
        invalidSessionIds++;
        continue;
      }
      const outcome = await this.syncSession(session, state);
      if (outcome === TranscriptSyncOutcome.Redownloaded)
        result.redownloaded.push(session.sessionId);
      if (outcome !== TranscriptSyncOutcome.Unchanged) {
        result.updated.push(session.sessionId);
        await writeJsonFile(this.statePath, state);
      }
    }
    if (invalidSessionIds > 0) result.invalidSessionIds = invalidSessionIds;
    if (omittedSessions > 0) result.omittedSessions = omittedSessions;
    this.reportGaps(invalidSessionIds, omittedSessions);
    return result;
  }

  /** Logs the pass's gaps, by count only, when they changed since the last pass logged. */
  private reportGaps(invalidSessionIds: number, omittedSessions: number): void {
    const counts: CopyGapCounts = {};
    if (invalidSessionIds > 0) {
      counts[LocalCopyGap.InvalidSessionId] = invalidSessionIds;
    }
    if (omittedSessions > 0) {
      counts[LocalCopyGap.OmittedListingEntries] = omittedSessions;
    }
    this.gaps.report(counts, invalidSessionIds);
  }

  private async syncSession(
    session: ContextSession,
    state: MirrorState
  ): Promise<TranscriptSyncOutcome> {
    const filePath = this.transcriptPath(session.sessionId);
    const mirrored = state.sessions[session.sessionId];
    const stats = await fs.promises.lstat(filePath).catch((error: unknown) => {
      if (getErrorCode(error) === 'ENOENT') return undefined;
      throw error;
    });
    const intact =
      mirrored !== undefined &&
      stats !== undefined &&
      stats.isFile() &&
      stats.size === mirrored.size &&
      stats.mtimeMs === mirrored.mtimeMs &&
      BigInt(session.lastSequence) >= BigInt(mirrored.syncedSequence);
    const fromSequence = intact ? mirrored.syncedSequence : '0';
    if (intact && permissionBits(stats.mode) !== READ_ONLY_MODE) {
      await fs.promises.chmod(filePath, READ_ONLY_MODE);
    }
    if (intact && session.lastSequence === fromSequence) {
      return TranscriptSyncOutcome.Unchanged;
    }
    if (
      !intact &&
      session.lastSequence === '0' &&
      stats?.isFile() &&
      stats.size === 0
    ) {
      if (permissionBits(stats.mode) !== READ_ONLY_MODE) {
        await fs.promises.chmod(filePath, READ_ONLY_MODE);
      }
      return TranscriptSyncOutcome.Unchanged;
    }

    const chunks: string[] = [];
    let afterSequence = fromSequence;
    for (;;) {
      const page = await this.api.readSessionRecords(
        session.sessionId,
        afterSequence
      );
      chunks.push(page.contentJsonl);
      if (!page.hasMore || page.nextCursor === afterSequence) {
        afterSequence = page.nextCursor;
        break;
      }
      afterSequence = page.nextCursor;
    }
    const content = chunks.join('');

    if (intact) {
      await makeWritable(filePath);
      try {
        await fs.promises.appendFile(filePath, content);
      } finally {
        await fs.promises.chmod(filePath, READ_ONLY_MODE);
      }
    } else {
      await writeFileAtomic(filePath, content, READ_ONLY_MODE);
    }
    const updated = await fs.promises.stat(filePath);
    state.sessions[session.sessionId] = {
      syncedSequence: afterSequence,
      size: updated.size,
      mtimeMs: updated.mtimeMs,
    };
    if (!intact && mirrored !== undefined) {
      return TranscriptSyncOutcome.Redownloaded;
    }
    return TranscriptSyncOutcome.Appended;
  }
}
