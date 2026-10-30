import fs from 'fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'path';

import {
  SessionSettingsSchema,
  type SessionSettings,
  type TokenUsage,
} from '@factory/common/session/settings';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorKind } from '@factory/utils/errors';
import {
  computeSessionInclusiveTokenUsage,
  mergeSessionTokenUsage,
  normalizeSessionTokenUsage,
} from '@factory/utils/session';
import { mergeSessionArtifacts } from '@factory/utils/sessionArtifacts';

import { withFileLockSync, withFileLockSyncSection } from '../../auth/src';
import { saveJsonFileAtomic } from '../../json-store/src';

type UpdateOutcome = 'created' | 'repaired' | 'updated' | 'unchanged';

interface UpdateResult {
  settings: SessionSettings;
  outcome: UpdateOutcome;
  changedKeys: string[];
}

const SAFE_LOGGED_KEYS: ReadonlySet<string> = new Set([
  'archivedAt',
  'autonomyLevel',
  'autonomyMode',
  'compactionModel',
  'compactionThresholdCheckEnabled',
  'interactionMode',
  'model',
  'reasoningEffort',
  'specModeModel',
  'specModeReasoningEffort',
] satisfies readonly (keyof SessionSettings)[]);

function toPersistedSettings(settings: SessionSettings): SessionSettings {
  const persisted: unknown = JSON.parse(JSON.stringify(settings));
  return SessionSettingsSchema.parse(persisted);
}

function getChangedKeys(
  previous: SessionSettings,
  next: SessionSettings
): string[] {
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  return [...keys]
    .filter(
      (key) =>
        SAFE_LOGGED_KEYS.has(key) &&
        !isDeepStrictEqual(Reflect.get(previous, key), Reflect.get(next, key))
    )
    .sort();
}

function getSessionId(settingsPath: string): string | undefined {
  const fileName = path.basename(settingsPath);
  const suffix = '.settings.json';
  return fileName.endsWith(suffix)
    ? fileName.slice(0, -suffix.length)
    : undefined;
}

function reportWrite(settingsPath: string, result: UpdateResult): void {
  if (result.outcome === 'unchanged') {
    return;
  }
  if (result.outcome === 'updated' && result.changedKeys.length === 0) {
    return;
  }
  logInfo(
    'Persisted session settings',
    {
      sessionId: getSessionId(settingsPath),
      operation: 'mutate',
      outcome: result.outcome,
      keys: result.changedKeys,
    },
    { skipDiskLogging: true }
  );
}

/**
 * `branch` and `removedAt` are recorded after the checkout was created, by
 * whichever process saw the change first: the daemon renames the branch to
 * follow its session's title and stamps the removal when it tears the checkout
 * down. A session process holds whatever both were when it started, so taking
 * its whole `worktree` object wrote that stale branch back over the rename.
 * Those two fields therefore keep whatever is already on disk, and the fields
 * only the creating session knows are left as it has them.
 */
function mergeWorktreeForSave(
  inMemoryWorktree: SessionSettings['worktree'],
  onDiskWorktree: SessionSettings['worktree']
): SessionSettings['worktree'] {
  if (!inMemoryWorktree || !onDiskWorktree) {
    return inMemoryWorktree ?? onDiskWorktree;
  }
  return {
    ...inMemoryWorktree,
    ...(onDiskWorktree.branch === undefined
      ? {}
      : { branch: onDiskWorktree.branch }),
    ...(onDiskWorktree.removedAt === undefined
      ? {}
      : { removedAt: onDiskWorktree.removedAt }),
  };
}

export function reconcileSessionSettingsForSave(
  inMemorySettings: SessionSettings,
  onDiskSettings: SessionSettings
): SessionSettings {
  const merged: SessionSettings = { ...inMemorySettings };
  if (onDiskSettings.archivedAt && inMemorySettings.archivedAt === undefined) {
    merged.archivedAt = onDiskSettings.archivedAt;
  }
  if (onDiskSettings.tags && inMemorySettings.tags === undefined) {
    merged.tags = onDiskSettings.tags;
  }
  // The session's agent process takes over a key on its first request, which
  // can come after another process loaded the session; an older copy written
  // back must not drop it, or the next resume would switch keys.
  if (
    onDiskSettings.promptCacheKey &&
    inMemorySettings.promptCacheKey === undefined
  ) {
    merged.promptCacheKey = onDiskSettings.promptCacheKey;
  }
  const worktree = mergeWorktreeForSave(
    inMemorySettings.worktree,
    onDiskSettings.worktree
  );
  if (worktree) {
    merged.worktree = worktree;
  }
  // Artifacts are append-only facts, so neither side may drop what the other
  // recorded: union them instead of letting the in-memory copy win.
  if (onDiskSettings.artifacts || inMemorySettings.artifacts) {
    merged.artifacts = mergeSessionArtifacts(
      onDiskSettings.artifacts,
      inMemorySettings.artifacts ?? []
    ).artifacts;
  }

  const childUsageBySessionId: Record<string, TokenUsage> = {};
  for (const [sessionId, usage] of Object.entries(
    onDiskSettings.childInclusiveTokenUsageBySessionId ?? {}
  )) {
    childUsageBySessionId[sessionId] = normalizeSessionTokenUsage(usage);
  }
  for (const [sessionId, usage] of Object.entries(
    inMemorySettings.childInclusiveTokenUsageBySessionId ?? {}
  )) {
    childUsageBySessionId[sessionId] = childUsageBySessionId[sessionId]
      ? mergeSessionTokenUsage(childUsageBySessionId[sessionId], usage)
      : normalizeSessionTokenUsage(usage);
  }
  if (Object.keys(childUsageBySessionId).length > 0) {
    merged.childInclusiveTokenUsageBySessionId = childUsageBySessionId;
  }
  merged.inclusiveTokenUsage = computeSessionInclusiveTokenUsage(merged);
  return merged;
}

export function applyChildUsageToSessionSettings(
  settings: SessionSettings,
  childSessionId: string,
  childUsage: TokenUsage
): SessionSettings {
  const next: SessionSettings = {
    ...settings,
    childInclusiveTokenUsageBySessionId: {
      ...(settings.childInclusiveTokenUsageBySessionId ?? {}),
      [childSessionId]: settings.childInclusiveTokenUsageBySessionId?.[
        childSessionId
      ]
        ? mergeSessionTokenUsage(
            settings.childInclusiveTokenUsageBySessionId[childSessionId],
            childUsage
          )
        : normalizeSessionTokenUsage(childUsage),
    },
  };
  next.inclusiveTokenUsage = computeSessionInclusiveTokenUsage(next);
  return next;
}

function readSessionSettingsIfExists(
  settingsPath: string,
  exists: boolean
): SessionSettings | null {
  if (!exists) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    const result = SessionSettingsSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch (error) {
    // Neither the path nor the error itself: the path names the user's
    // directories, an fs error's message repeats it, and a `SyntaxError` quotes
    // the file it failed on. `redactMetadata` only scrubs credentials from
    // `cause`, so file contents would reach telemetry intact.
    logWarn('Failed to read persisted session settings', {
      source: 'session-settings',
      sessionId: getSessionId(settingsPath),
      reason: getErrorKind(error),
    });
    return null;
  }
}

/**
 * Read and schema-normalize persisted session settings.
 *
 * Returns `null` when the file is absent, unreadable, or invalid; read failures
 * are logged for callers that intentionally treat those cases alike.
 */
export function readSessionSettings(
  settingsPath: string
): SessionSettings | null {
  return readSessionSettingsIfExists(settingsPath, fs.existsSync(settingsPath));
}

function updateUnderLock(
  settingsPath: string,
  mutator: (settings: SessionSettings) => SessionSettings,
  options: { replaceUnreadable?: boolean }
): UpdateResult {
  const existed = fs.existsSync(settingsPath);
  const settings = readSessionSettingsIfExists(settingsPath, existed);
  if (!settings && existed && !options.replaceUnreadable) {
    throw new MetaError('Session settings file is unreadable', {
      path: settingsPath,
    });
  }
  const previous = settings ?? {};
  const persistedPrevious = toPersistedSettings(previous);
  const next = mutator(previous);
  const persistedNext = toPersistedSettings(next);
  if (settings && isDeepStrictEqual(persistedPrevious, persistedNext)) {
    return { settings: next, outcome: 'unchanged', changedKeys: [] };
  }
  const changedKeys = getChangedKeys(persistedPrevious, persistedNext);
  saveJsonFileAtomic(settingsPath, `${settingsPath}.bak`, next, {
    throwOnError: true,
  });
  return {
    settings: next,
    outcome: !existed ? 'created' : settings ? 'updated' : 'repaired',
    changedKeys,
  };
}

/**
 * Mutate session settings under a synchronous file lock.
 *
 * The current and proposed values are schema-normalized before comparison, so
 * persistence and telemetry are skipped for equivalent values. An existing
 * unreadable file throws unless `replaceUnreadable` explicitly permits repair;
 * successful writes emit telemetry only after atomic persistence is confirmed.
 */
export function mutateSessionSettingsAtomicSync(
  settingsPath: string,
  mutator: (settings: SessionSettings) => SessionSettings,
  options: { replaceUnreadable?: boolean } = {}
): SessionSettings {
  const result = withFileLockSync(`${settingsPath}.lock`, () =>
    updateUnderLock(settingsPath, mutator, options)
  );
  reportWrite(settingsPath, result);
  return result.settings;
}

/**
 * Mutate session settings through the awaitable serialized lock section.
 *
 * This has the same normalized no-op suppression, unreadable-file repair
 * option, and confirmed-write telemetry semantics as the synchronous helper.
 */
export async function mutateSessionSettingsAtomic(
  settingsPath: string,
  mutator: (settings: SessionSettings) => SessionSettings,
  options: { replaceUnreadable?: boolean } = {}
): Promise<SessionSettings> {
  const result = await withFileLockSyncSection(`${settingsPath}.lock`, () =>
    updateUnderLock(settingsPath, mutator, options)
  );
  reportWrite(settingsPath, result);
  return result.settings;
}
