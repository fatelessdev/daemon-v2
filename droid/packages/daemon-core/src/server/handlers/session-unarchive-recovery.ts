import fs from 'fs';

import {
  type SessionSettings,
  type SessionWorktreeMetadata,
} from '@factory/common/session/settings';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  findSessionFilePath,
  SessionPathReadError,
} from '@factory/runtime/session-paths';
import { rewriteSessionSummaryLineAsync } from '@factory/runtime/session-paths/summary';
import { getFactoryDirName } from '@factory/utils/environment';

import { sessionIndexCache } from './session-index-cache';
import { isWorktreeCheckoutMissing } from './worktree/lifecycle-manager';

import type { DroidRegistry } from '../../droid/droid-registry';

type SessionUnarchiveRegistry = Pick<
  DroidRegistry,
  | 'broadcastSessionArchiveStateChanged'
  | 'endSessionLifetime'
  | 'moveSessionToRepoRoot'
  | 'setSessionArchivedAt'
  | 'unregisterDroidClient'
>;

interface SessionUnarchiveRecoveryDeps {
  mutateSessionSettings: (
    settingsPath: string,
    mutator: (settings: SessionSettings) => SessionSettings
  ) => SessionSettings;
  readSessionSettings: (settingsPath: string) => SessionSettings | null;
  registry: SessionUnarchiveRegistry;
  /**
   * `recoveredSettings` is set when a missing worktree was recovered.
   * `wasArchived` is false when the session was already open, as with a
   * client's unarchive-before-load on a live session: the cloud record is
   * still synced, but nothing was restored.
   */
  syncUnarchivedSessionToBackend: (
    sessionId: string,
    recoveredSettings: SessionSettings | undefined,
    wasArchived: boolean
  ) => Promise<void>;
}

interface UnarchiveSessionWithRecoveryOptions {
  sessionId: string;
  settingsPath: string;
  deps: SessionUnarchiveRecoveryDeps;
}

function getMissingWorktree(
  settings: SessionSettings | null
): SessionWorktreeMetadata | undefined {
  const worktree = settings?.worktree;
  return worktree?.path && isWorktreeCheckoutMissing(worktree.path)
    ? worktree
    : undefined;
}

async function moveSessionCwdToRepoRoot(
  sessionId: string,
  repoRoot: string
): Promise<string> {
  const sessionPath = findSessionFilePath({
    factoryHome: getFactoryHome(),
    factoryDirName: getFactoryDirName(),
    sessionId,
  });
  if (!sessionPath) {
    throw new MetaError('Session file not found', { sessionId });
  }

  let title: string | undefined;
  try {
    await rewriteSessionSummaryLineAsync(
      sessionPath,
      (sessionSummary) => {
        title = sessionSummary.title;
        const nextLastCwd =
          repoRoot === sessionSummary.cwd ? undefined : repoRoot;
        if (sessionSummary.lastCwd === nextLastCwd) {
          return undefined;
        }
        if (nextLastCwd) {
          sessionSummary.lastCwd = nextLastCwd;
        } else {
          delete sessionSummary.lastCwd;
        }
        return sessionSummary;
      },
      {
        afterWrite: (_summary, stats) => {
          if (stats) fs.utimesSync(sessionPath, stats.atime, stats.mtime);
        },
      }
    );
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof SessionPathReadError) {
      throw new MetaError('Invalid session file: invalid session summary', {
        sessionId,
        cause: error,
      });
    }
    throw error;
  }
  if (title === undefined) {
    throw new MetaError('Invalid session file: missing session summary', {
      sessionId,
    });
  }
  return title;
}

/**
 * Unarchives a persisted daemon session, recovering a missing managed
 * worktree to its repository root before clearing local archive state. Use
 * this from the daemon unarchive handler so transcript, settings, registry,
 * index, and client notifications stay coordinated before best-effort cloud
 * sync.
 */
export async function unarchiveSessionWithRecovery({
  sessionId,
  settingsPath,
  deps,
}: UnarchiveSessionWithRecoveryOptions): Promise<void> {
  const existingSettings = deps.readSessionSettings(settingsPath);
  const wasArchived = existingSettings?.archivedAt !== undefined;
  const missingWorktree = getMissingWorktree(existingSettings);
  let recoveredTitle: string | undefined;
  if (missingWorktree) {
    // A child loaded before the session was archived still serves its cwd
    // from memory, and the close that retires it can delete an empty draft.
    // Remove it while the archived setting continues to block new loads,
    // and only then look the transcript up: a deleted draft ends the restore
    // there, before the transcript or the settings are written.
    const removedClient = await deps.registry.unregisterDroidClient(sessionId);
    recoveredTitle = await moveSessionCwdToRepoRoot(
      sessionId,
      missingWorktree.repoRoot
    );
    if (!removedClient) {
      deps.registry.moveSessionToRepoRoot(sessionId, missingWorktree.repoRoot);
    }
  }

  // With the worker kept (no missing worktree), nothing has awaited since the
  // caller stopped waiting for an unload ask, and nothing awaits before
  // `setSessionArchivedAt` below re-arms the session as restored. An await on
  // this path would let the archive's timer send an ask the restore no longer
  // waits for.
  const restore = { removedArchive: false };
  const nextSettings = deps.mutateSessionSettings(
    settingsPath,
    ({ archivedAt: removedArchivedAt, ...settingsWithoutArchivedAt }) => {
      restore.removedArchive = removedArchivedAt !== undefined;
      if (!missingWorktree) {
        return settingsWithoutArchivedAt;
      }
      return {
        ...settingsWithoutArchivedAt,
        worktree: {
          ...missingWorktree,
          removedAt: missingWorktree.removedAt ?? new Date().toISOString(),
        },
      };
    }
  );
  void sessionIndexCache.invalidate(sessionId);

  // A restored session starts unrestricted, and only a restore whose locked
  // write removed an archive the file still held restores it: the unlocked
  // read above, which a concurrent restore can leave stale, decides nothing.
  if (restore.removedArchive) deps.registry.endSessionLifetime(sessionId);
  deps.registry.setSessionArchivedAt(sessionId, null);
  deps.registry.broadcastSessionArchiveStateChanged({
    sessionId,
    ...(missingWorktree
      ? {
          title: recoveredTitle,
          cwd: missingWorktree.repoRoot,
          repoRoot: missingWorktree.repoRoot,
          worktreeRemoved: true,
        }
      : {}),
  });

  void deps.syncUnarchivedSessionToBackend(
    sessionId,
    missingWorktree ? nextSettings : undefined,
    wasArchived
  );
}
