import fs from 'fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'path';

import { z } from 'zod';

import {
  MissionMachinesPromptBaselineSchema,
  SessionSettingsSchema,
  type MissionMachinesPromptBaseline,
  type SessionSettings,
  type SessionToolLists,
  type TokenUsage,
} from '@factory/common/session/settings';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorKind, isErrnoException } from '@factory/utils/errors';
import {
  computeSessionInclusiveTokenUsage,
  mergeSessionTokenUsage,
  normalizeSessionTokenUsage,
} from '@factory/utils/session';
import { mergeSessionArtifacts } from '@factory/utils/sessionArtifacts';

import { withFileLockSync, withFileLockSyncSection } from '../../file-lock/src';
import { saveJsonFileAtomic } from '../../json-store/src';
import { PendingSessionStartSchema, type PendingSessionStart } from './schemas';

export type { PendingSessionStart } from './schemas';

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

/**
 * The session's tool lists as `settings` has them, each key present, so
 * that spread over another copy they replace its lists, a list they do not
 * name with none. The settings file is the lists' one holder: every worker
 * that serves the session starts from it, and only the session's birth and a
 * request that names a list write one. Every other write of the file spreads
 * the file's own over the copy its process holds, so a list the file names,
 * `[]` included, and one it does not name both stay as the file has them.
 */
export function sessionToolLists(settings: SessionToolLists): SessionToolLists {
  return {
    enabledToolIds: settings.enabledToolIds,
    disabledToolIds: settings.disabledToolIds,
    restrictToolIds: settings.restrictToolIds,
  };
}

const SAVED_REASONING_EFFORT_KEYS = [
  'reasoningEffort',
  'specModeReasoningEffort',
] as const satisfies readonly (keyof SessionSettings)[];

/**
 * `preserveOnDiskReasoningEfforts` is for a copy that mirrors another
 * process's reported levels: a reported level is filled with the model's
 * default when none is saved, so the file keeps the levels a person saved,
 * absence included.
 */
export function reconcileSessionSettingsForSave(
  inMemorySettings: SessionSettings,
  onDiskSettings: SessionSettings,
  {
    preserveOnDiskReasoningEfforts = false,
  }: { preserveOnDiskReasoningEfforts?: boolean } = {}
): SessionSettings {
  const merged: SessionSettings = { ...inMemorySettings };
  if (preserveOnDiskReasoningEfforts) {
    for (const key of SAVED_REASONING_EFFORT_KEYS) {
      if (onDiskSettings[key] === undefined) {
        Reflect.deleteProperty(merged, key);
      } else {
        merged[key] = onDiskSettings[key];
      }
    }
  }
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
  // The first prompt capture at each compaction summary wins, including over
  // another process that loaded the session before that capture and is now
  // saving a stale settings copy. Only a later capture at another summary
  // replaces it.
  const storedBaseline = onDiskSettings.missionMachinesPromptBaseline;
  const ownBaseline = inMemorySettings.missionMachinesPromptBaseline;
  if (
    storedBaseline &&
    !(
      ownBaseline?.compactionSummaryId !== undefined &&
      ownBaseline.compactionSummaryId !== storedBaseline.compactionSummaryId &&
      (ownBaseline.capturedAt ?? 0) >= (storedBaseline.capturedAt ?? 0)
    )
  ) {
    merged.missionMachinesPromptBaseline = storedBaseline;
  }
  // The agent process sets thinkingDisplay on an older session's next user
  // turn, and an older CLI can still stamp claudeAskUserQuestions after this
  // process loaded the session; a stale in-memory copy must not drop either.
  if (
    onDiskSettings.thinkingDisplay !== undefined &&
    inMemorySettings.thinkingDisplay === undefined
  ) {
    merged.thinkingDisplay = onDiskSettings.thinkingDisplay;
  }
  if (
    onDiskSettings.claudeAskUserQuestions !== undefined &&
    inMemorySettings.claudeAskUserQuestions === undefined
  ) {
    merged.claudeAskUserQuestions = onDiskSettings.claudeAskUserQuestions;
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

/** The keys of a pending start: its `clear` shape holds every one. */
const PENDING_START_KEYS: ReadonlySet<string> = new Set(
  PendingSessionStartSchema.options[0].keyof().options
);

export function withoutPendingStart<T extends object>(value: T): T {
  const rest = { ...value };
  PENDING_START_KEYS.forEach((key) => Reflect.deleteProperty(rest, key));
  return rest;
}

function save(settingsPath: string, file: object): void {
  saveJsonFileAtomic(settingsPath, `${settingsPath}.bak`, file, {
    throwOnError: true,
  });
}

/**
 * Reads a stored Machines prompt baseline for a session's IO reader. A present
 * baseline rejected as a whole reads as absent, so it is captured again like
 * one that predates baselines; that and entries skipped as unreadable are
 * logged by count and issue code only, since labels and descriptions are
 * customer content.
 */
export function readMissionMachinesPromptBaseline(
  stored: unknown,
  sessionId: string | undefined
): MissionMachinesPromptBaseline | undefined {
  if (stored === undefined) return undefined;
  const result = MissionMachinesPromptBaselineSchema.safeParse(stored);
  if (!result.success) {
    logWarn('Rejected unreadable mission Machines baseline', {
      source: 'session-settings',
      sessionId,
      reason: result.error.issues[0]?.code ?? 'unknown',
    });
    return undefined;
  }
  const skippedCount = (['machines', 'removedMachines'] as const).reduce(
    (count, key) => {
      const entries: unknown =
        typeof stored === 'object' && stored !== null
          ? Reflect.get(stored, key)
          : undefined;
      return (
        count +
        (Array.isArray(entries) ? entries.length - result.data[key].length : 0)
      );
    },
    0
  );
  if (skippedCount > 0) {
    logWarn('Skipped unreadable mission Machines baseline entries', {
      source: 'session-settings',
      sessionId,
      skippedCount,
    });
  }
  return result.data;
}

/**
 * What one read of a settings file found. `unreadable` is a read that failed,
 * which says nothing about what the file holds, so only a later read may
 * decide what to write over it; `damaged` is bytes that were read and hold no
 * settings, which a writer may replace.
 */
type PersistedRead =
  | { state: 'absent' }
  | { state: 'unreadable' }
  | {
      state: 'damaged';
      /** The file's JSON object, when its bytes parse to one. */
      file?: Record<string, unknown>;
    }
  | {
      state: 'present';
      settings: SessionSettings;
      /** The file's JSON object, with the keys the settings schema does not hold. */
      file: Record<string, unknown>;
    };

function readPersisted(settingsPath: string): PersistedRead {
  const sessionId = getSessionId(settingsPath);
  // Neither the path nor the error itself: the path names the user's
  // directories, an fs error's message repeats it, and a `SyntaxError` quotes
  // the file it failed on. `redactMetadata` only scrubs credentials from
  // `cause`, so file contents would reach telemetry intact.
  const failure = (error: unknown) => ({
    source: 'session-settings',
    sessionId,
    reason: getErrorKind(error),
  });
  let bytes: string;
  try {
    bytes = fs.readFileSync(settingsPath, 'utf-8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return { state: 'absent' };
    }
    logWarn('Failed to read persisted session settings', failure(error));
    return { state: 'unreadable' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes);
  } catch (error) {
    logWarn('Failed to parse persisted session settings', failure(error));
    return { state: 'damaged' };
  }
  const file = z.record(z.unknown()).safeParse(parsed).data;
  const result = SessionSettingsSchema.safeParse(parsed);
  if (!result.success || !file) {
    return { state: 'damaged', file };
  }
  if ('missionMachinesPromptBaseline' in file) {
    result.data.missionMachinesPromptBaseline =
      readMissionMachinesPromptBaseline(
        file.missionMachinesPromptBaseline,
        sessionId
      );
  }
  return { state: 'present', settings: result.data, file };
}

/**
 * What a read of a session's settings file found: no file, its settings, or
 * a read that failed or found bytes holding no settings. A session born with
 * no tool lists has no file, so `absent` is not a failure.
 */
type SessionSettingsState =
  | { state: 'absent' }
  | { state: 'present'; settings: SessionSettings }
  | { state: 'failed' };

/** Read and schema-normalize persisted session settings; failures are logged. */
export function readSessionSettingsState(
  settingsPath: string
): SessionSettingsState {
  const read = readPersisted(settingsPath);
  switch (read.state) {
    case 'absent':
      return { state: 'absent' };
    case 'present':
      return { state: 'present', settings: read.settings };
    default:
      return { state: 'failed' };
  }
}

/**
 * `readSessionSettingsState` for callers that treat an absent file and a
 * failed read alike: `null` for both.
 */
export function readSessionSettings(
  settingsPath: string
): SessionSettings | null {
  const read = readSessionSettingsState(settingsPath);
  return read.state === 'present' ? read.settings : null;
}

/** The file's JSON object, if a read found one. */
function fileOf(read: PersistedRead): Record<string, unknown> | undefined {
  return read.state === 'present' || read.state === 'damaged'
    ? read.file
    : undefined;
}

function readMtimeMs(settingsPath: string): number | undefined {
  try {
    return fs.statSync(settingsPath).mtimeMs;
  } catch (error) {
    logWarn('Failed to read the mtime of written session settings', {
      source: 'session-settings',
      sessionId: getSessionId(settingsPath),
      reason: getErrorKind(error),
    });
    return undefined;
  }
}

interface MutateOptions {
  /**
   * Replace a file whose bytes hold no settings. A file that could not be
   * read is never replaced: the write throws, and the file stays as it is.
   */
  replaceDamaged?: boolean;
  /**
   * Called with the settings once the file holds them and before its lock
   * is released: across the file's writers, in the order their writes land.
   */
  onLanded?: (settings: SessionSettings) => void;
}

/** `read` is the file as its writer found it once it held the file's lock. */
function updateUnderLock(
  settingsPath: string,
  read: PersistedRead,
  mutator: (settings: SessionSettings) => SessionSettings,
  options: MutateOptions
): UpdateResult {
  if (
    read.state === 'unreadable' ||
    (read.state === 'damaged' && !options.replaceDamaged)
  ) {
    throw new MetaError('Session settings file is unreadable', {
      path: settingsPath,
    });
  }
  const settings = read.state === 'present' ? read.settings : undefined;
  const file = fileOf(read);
  const previous = settings ?? {};
  const persistedPrevious = toPersistedSettings(previous);
  const next = mutator(previous);
  const persistedNext = toPersistedSettings(next);
  if (settings && isDeepStrictEqual(persistedPrevious, persistedNext)) {
    options.onLanded?.(next);
    return { settings: next, outcome: 'unchanged', changedKeys: [] };
  }
  const changedKeys = getChangedKeys(persistedPrevious, persistedNext);
  // The pending start is the file's: one in the settings value is not
  // written, the file's is carried over, and only the two functions below
  // change it.
  save(settingsPath, {
    ...withoutPendingStart(next),
    ...PendingSessionStartSchema.safeParse(file).data,
  });
  options.onLanded?.(next);
  return {
    settings: next,
    outcome:
      read.state === 'absent' ? 'created' : settings ? 'updated' : 'repaired',
    changedKeys,
  };
}

/**
 * Records the start a creation leaves pending, in place of any the file
 * holds. The rest of the file is kept as it is. Throws when the file exists
 * and holds no JSON object that can be read: it is then left as it is.
 */
export function setPendingSessionStart(
  settingsPath: string,
  pendingStart: PendingSessionStart
): void {
  withFileLockSync(`${settingsPath}.lock`, () => {
    const read = readPersisted(settingsPath);
    const file = fileOf(read);
    if (!file && read.state !== 'absent') {
      throw new MetaError('Session settings file is unreadable', {
        path: settingsPath,
      });
    }
    save(settingsPath, { ...withoutPendingStart(file ?? {}), ...pendingStart });
  });
}

/** The file's JSON object, if it holds a key of a pending start. */
function readFileWithPendingStart(
  settingsPath: string
): Record<string, unknown> | undefined {
  const file = fileOf(readPersisted(settingsPath));
  return file && Object.keys(file).some((key) => PENDING_START_KEYS.has(key))
    ? file
    : undefined;
}

/**
 * Takes the pending start out of the file: read and removed in one locked
 * step, so that of the starts that ask for it, one gets it. A file that
 * holds none is not locked to find that out: a settings file is replaced
 * whole, so the look sees one with the start or one without. Keys that hold
 * no valid start are removed as well, and nothing is returned for them.
 * Throws when the file cannot be rewritten; the start is then still pending.
 */
export function takePendingSessionStart(
  settingsPath: string
): PendingSessionStart | undefined {
  if (!readFileWithPendingStart(settingsPath)) {
    return undefined;
  }
  return withFileLockSync(`${settingsPath}.lock`, () => {
    const file = readFileWithPendingStart(settingsPath);
    if (!file) {
      return undefined;
    }
    save(settingsPath, withoutPendingStart(file));
    return PendingSessionStartSchema.safeParse(file).data;
  });
}

/**
 * Mutate session settings under a synchronous file lock.
 *
 * The current and proposed values are schema-normalized before comparison, so
 * persistence and telemetry are skipped for equivalent values. A file that
 * cannot be read throws, and so does a damaged one unless `replaceDamaged`
 * permits its repair; successful writes emit telemetry only after atomic
 * persistence is confirmed.
 *
 * `mtimeMs` is the file's mtime read before the lock is released, so it is the
 * version `settings` is: a stat after this returns can read a later writer's
 * file. Absent when that stat fails, which does not fail the write.
 */
export function mutateSessionSettingsAtomicSync(
  settingsPath: string,
  mutator: (settings: SessionSettings) => SessionSettings,
  options: MutateOptions = {}
): { settings: SessionSettings; mtimeMs: number | undefined } {
  const { result, mtimeMs } = withFileLockSync(`${settingsPath}.lock`, () => ({
    result: updateUnderLock(
      settingsPath,
      readPersisted(settingsPath),
      mutator,
      options
    ),
    mtimeMs: readMtimeMs(settingsPath),
  }));
  reportWrite(settingsPath, result);
  return { settings: result.settings, mtimeMs };
}

/**
 * Leaves the settings file of a session being born holding exactly `lists`,
 * writing it only when it must change. The first read takes no lock: a
 * settings file is replaced whole, and the caller's birth lock keeps out
 * every other creator of the id. A read that failed is not absence, so any
 * read but a match is taken again under the file's lock, where a file that
 * still cannot be read or saved throws and a damaged one is replaced.
 */
export function commitBirthToolLists(
  settingsPath: string,
  lists: SessionToolLists
): void {
  const wanted = toPersistedSettings(sessionToolLists(lists));
  const holdsWanted = (read: PersistedRead) => {
    if (read.state !== 'absent' && read.state !== 'present') return false;
    const held = read.state === 'present' ? read.settings : {};
    return isDeepStrictEqual(
      toPersistedSettings(sessionToolLists(held)),
      wanted
    );
  };
  if (holdsWanted(readPersisted(settingsPath))) {
    return;
  }
  const result = withFileLockSync(`${settingsPath}.lock`, () => {
    const read = readPersisted(settingsPath);
    return holdsWanted(read)
      ? undefined
      : updateUnderLock(
          settingsPath,
          read,
          (file) => ({ ...file, ...sessionToolLists(lists) }),
          { replaceDamaged: true }
        );
  });
  if (result) {
    reportWrite(settingsPath, result);
  }
}

/**
 * Mutate session settings through the awaitable serialized lock section.
 *
 * This has the same normalized no-op suppression, damaged-file repair
 * option, and confirmed-write telemetry semantics as the synchronous helper.
 */
export async function mutateSessionSettingsAtomic(
  settingsPath: string,
  mutator: (settings: SessionSettings) => SessionSettings,
  options: MutateOptions = {}
): Promise<SessionSettings> {
  const result = await withFileLockSyncSection(`${settingsPath}.lock`, () =>
    updateUnderLock(settingsPath, readPersisted(settingsPath), mutator, options)
  );
  reportWrite(settingsPath, result);
  return result.settings;
}
