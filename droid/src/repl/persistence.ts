import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { ScriptFailureCategory } from '@factory/common/session';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  acquireFileLock,
  FileLockTimeoutError,
  getFileLockFamily,
  releaseFileLock,
  tryReclaimFileLock,
} from '@factory/runtime/file-lock';
import {
  loadJsonFileWithBackup,
  mutateJsonFileAtomic,
  saveJsonFileAtomic,
} from '@factory/runtime/json-store';
import { getFactoryDirName } from '@factory/utils/environment';
import {
  getErrorCode,
  isWindowsSharingViolation,
} from '@factory/utils/errors/errorCode';
import { sleep } from '@factory/utils/time';

import { replRunStateSchema } from '@/repl/protocol/schema';
import type {
  ReplRunIdentity,
  ReplRunRecord,
  ReplRunState,
} from '@/repl/protocol/types';
import { ScriptRunError, ScriptRunNotFoundError } from '@/repl/worker/errors';

const RUN_DIRECTORY_NAME = /^[a-f0-9]{64}$/;
const STATE_FILE_NAMES = ['state.json', 'state.json.bak'] as const;
const WINDOWS_SHARING_RETRY_STEP_MS = 10;

function assertRunIdentity(identity: ReplRunIdentity): void {
  if (!identity.runId.trim()) throw new MetaError('Invalid Script run id');
  if (!identity.parentSessionId.trim()) {
    throw new MetaError('Invalid Script parent session id');
  }
}

function assertRunStateIdentity(
  state: ReplRunState,
  identity: ReplRunIdentity
): void {
  if (
    state.runId !== identity.runId ||
    state.parentSessionId !== identity.parentSessionId
  ) {
    throw new MetaError('Script run state does not match its identity', {
      runId: identity.runId,
    });
  }
}

function isRunState(value: unknown): value is ReplRunState {
  return replRunStateSchema.safeParse(value).success;
}

function parseRunState(serialized: string): ReplRunState | null {
  try {
    const parsed = replRunStateSchema.safeParse(JSON.parse(serialized));
    return parsed.success ? parsed.data : null;
  } catch {
    // Malformed JSON is the same unreadable record as a schema mismatch.
    return null;
  }
}

/** The primary state, or the backup when the primary is missing or invalid. */
function readRunStateFromDirectory(runDir: string): ReplRunState | null {
  for (const fileName of STATE_FILE_NAMES) {
    let serialized: string;
    try {
      serialized = fs.readFileSync(path.join(runDir, fileName), 'utf8');
    } catch {
      continue;
    }
    const state = parseRunState(serialized);
    if (state) return state;
  }
  return null;
}

async function readRunRecordFromDirectory(
  runDir: string
): Promise<ReplRunRecord> {
  for (const fileName of STATE_FILE_NAMES) {
    const filePath = path.join(runDir, fileName);
    let serialized: string;
    let modifiedAtMs: number;
    try {
      serialized = await fs.promises.readFile(filePath, 'utf8');
      // Stat after the read: a rewrite landing in between reads as newer than
      // the record judged, never older.
      ({ mtimeMs: modifiedAtMs } = await fs.promises.stat(filePath));
    } catch {
      continue;
    }
    const state = parseRunState(serialized);
    if (state) return { state, modifiedAtMs };
  }
  return { state: null, modifiedAtMs: undefined };
}

function replaceObject(target: ReplRunState, replacement: ReplRunState): void {
  const record = target as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) delete record[key];
  Object.assign(record, replacement);
}

function readDirectoryEntry(directory: fs.Dir): fs.Dirent | null {
  try {
    return directory.readSync();
  } catch (error) {
    // Bun opens directories lazily: opendirSync() can succeed for a missing
    // path and defer ENOENT until the first readSync(). A concurrently removed
    // runs root is likewise equivalent to an empty root for discovery.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function isRunDirectoryEntry(entry: fs.Dirent): boolean {
  return entry.isDirectory() && RUN_DIRECTORY_NAME.test(entry.name);
}

/** Default durable storage root for Script lifecycle state. */
export function getDefaultReplRunsRoot(): string {
  return path.join(getFactoryHome(), getFactoryDirName(), 'repl-runs');
}

/** Iterate one session's valid states without retaining other sessions. */
export function* iterateReplRunStatesForSession(
  rootDir: string,
  parentSessionId: string
): Generator<ReplRunState> {
  let directory: fs.Dir;
  try {
    directory = fs.opendirSync(rootDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    let entry = readDirectoryEntry(directory);
    while (entry !== null) {
      if (isRunDirectoryEntry(entry)) {
        const state = readRunStateFromDirectory(path.join(rootDir, entry.name));
        if (state?.parentSessionId === parentSessionId) yield state;
      }
      entry = readDirectoryEntry(directory);
    }
  } finally {
    directory.closeSync();
  }
}

/** Whether durable state still records a readable run for a session. */
export function hasPersistedReplRunForSession(
  rootDir: string,
  parentSessionId: string
): boolean {
  const states = iterateReplRunStatesForSession(rootDir, parentSessionId);
  try {
    return !states.next().done;
  } finally {
    states.return(undefined);
  }
}

/**
 * Every run directory under a root with its readable record, whose state is
 * null for a directory no state can be read from. Fully asynchronous: a root
 * holding thousands of runs is walked without parking the event loop.
 */
export async function* iterateReplRunDirectories(
  rootDir: string
): AsyncGenerator<{ runDir: string } & ReplRunRecord> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (!isRunDirectoryEntry(entry)) continue;
    const runDir = path.join(rootDir, entry.name);
    yield { runDir, ...(await readRunRecordFromDirectory(runDir)) };
  }
}

function runDirectoryPaths(runDir: string) {
  return {
    runDir,
    statePath: path.join(runDir, 'state.json'),
    backupPath: path.join(runDir, 'state.json.bak'),
    evaluationLockPath: path.join(runDir, 'evaluation.lock'),
  };
}

/** Resolve the fixed state and evaluation-lock paths for one logical run. */
export function getReplRunPaths(rootDir: string, identity: ReplRunIdentity) {
  assertRunIdentity(identity);
  const storageId = createHash('sha256')
    .update(identity.parentSessionId)
    .update('\0')
    .update(identity.runId)
    .digest('hex');
  return runDirectoryPaths(path.join(rootDir, storageId));
}

/** Repeats `step` while it fails on a Windows sharing violation, until `deadline`. */
async function retrySharingViolations<T>(
  deadline: number,
  step: () => Promise<T>
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      const delayMs = WINDOWS_SHARING_RETRY_STEP_MS * attempt;
      if (
        !isWindowsSharingViolation(error) ||
        Date.now() + delayMs > deadline
      ) {
        throw error;
      }
      await sleep(delayMs);
    }
  }
}

type RunDeathJudge = (
  current: ReplRunState | null,
  modifiedAtMs: number | undefined
) => boolean;

/**
 * Whether no acquisition but the one holding `heldLockPath` is live in a run
 * directory. A waiting acquisition's candidate sits there, outside any lock,
 * until its promotion, so the directory is kept while one exists that
 * file-lock would not reclaim: one whose owner is alive, or that is ownerless
 * and younger than the stale horizon. Reclaimable ones are removed on the way.
 */
async function hasNoOtherLiveAcquisition(
  runDir: string,
  heldLockPath: string
): Promise<boolean> {
  for (const entry of await fs.promises.readdir(runDir)) {
    const entryPath = path.join(runDir, entry);
    if (
      entryPath !== heldLockPath &&
      getFileLockFamily(entry) !== undefined &&
      !(await tryReclaimFileLock(entryPath))
    ) {
      return false;
    }
  }
  return true;
}

/**
 * One attempt: under the run lock, judge the record and remove the directory
 * if it is dead. Only a failed removal throws a sharing violation for
 * `deleteReplRun` to retry. A failed release can leave this process's claim on
 * the lock, and another attempt would only contend with that claim: a failed
 * release ends the attempts, and it is always reported.
 */
async function removeIfDead(
  runDir: string,
  isDead: RunDeathJudge,
  deadline: number
): Promise<boolean> {
  try {
    await fs.promises.access(runDir);
  } catch (error) {
    // Taking the lock creates the directory it lives in, so a run directory
    // that a concurrent release already removed would come back empty.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
  }
  const { evaluationLockPath } = runDirectoryPaths(runDir);
  const ownerToken = await acquireFileLock(evaluationLockPath, {
    waitMs: Math.max(0, deadline - Date.now()),
  });
  let removal: { removed: boolean } | { error: unknown };
  try {
    const record = await readRunRecordFromDirectory(runDir);
    const dead =
      isDead(record.state, record.modifiedAtMs) &&
      (await hasNoOtherLiveAcquisition(runDir, evaluationLockPath));
    if (dead) await fs.promises.rm(runDir, { recursive: true, force: true });
    removal = { removed: dead };
  } catch (error) {
    removal = { error };
  }
  try {
    await releaseFileLock(evaluationLockPath, ownerToken);
  } catch (releaseError) {
    logWarn('[Script] Failed to release the run lock', {
      code: getErrorCode(releaseError),
    });
    // A sharing violation never hides another failure from the caller.
    if ('error' in removal && !isWindowsSharingViolation(removal.error)) {
      throw removal.error;
    }
    if (!isWindowsSharingViolation(releaseError)) throw releaseError;
    // Like any hold that outlasts the wait: a retained claim is reclaimed once
    // this owner is dead, and the startup reap finishes the job.
    return 'removed' in removal && removal.removed;
  }
  if ('error' in removal) throw removal.error;
  return removal.removed;
}

/**
 * Remove one run's durable state. The evaluation lock serializes this with
 * the run's owner: a lock a live process holds or waits to take keeps the
 * directory, and `isDead` re-judges the record read under the lock so a
 * transition that landed in between is honored. `waitMs` bounds how long to
 * wait for a holder to let go, whether the run's owner holding the lock or, on
 * Windows, another process holding a run file open, before keeping the
 * directory. Returns whether the directory was removed.
 */
export async function deleteReplRun(
  runDir: string,
  isDead: RunDeathJudge,
  { waitMs = 0 }: { waitMs?: number } = {}
): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  try {
    // A removal that failed partway may have taken the lock with it, so every
    // retry takes the lock again and re-judges.
    return await retrySharingViolations(deadline, () =>
      removeIfDead(runDir, isDead, deadline)
    );
  } catch (error) {
    if (error instanceof FileLockTimeoutError) return false;
    // The lock lives inside the run directory, so a directory that vanished
    // mid-acquisition was removed by a concurrent release of the same run.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    // A hold that outlasts the wait keeps the directory for the startup reap.
    if (isWindowsSharingViolation(error)) {
      // EH-003: the fallback keeps the directory, so a lasting hold must
      // remain visible without re-entering the error-level release signal.
      logWarn(
        '[Script] Kept run state after a Windows sharing violation outlasted the wait',
        { code: getErrorCode(error) }
      );
      return false;
    }
    throw error;
  }
}

/**
 * Load one validated state record. A run reads as null when the store finds
 * neither state file, wherever in the read the files go: that is the one
 * test for a gone run. A file the store can see that holds anything but a run
 * state is an invalid store, never a gone run. The read takes no lock and
 * writes nothing, so a backup is read here and restored only by a mutation.
 */
export function readReplRunState(
  rootDir: string,
  identity: ReplRunIdentity
): ReplRunState | null {
  const paths = getReplRunPaths(rootDir, identity);
  let loadedState: ReplRunState | null;
  try {
    loadedState = loadJsonFileWithBackup<ReplRunState | null>(
      paths.statePath,
      paths.backupPath,
      isRunState,
      () => null,
      { throwOnError: true, readOnly: true }
    );
  } catch (error) {
    throw new ScriptRunError(
      error instanceof Error ? error.message : String(error),
      ScriptFailureCategory.Persistence,
      { cause: error, runId: identity.runId }
    );
  }
  if (!loadedState) return null;
  const state = replRunStateSchema.parse(loadedState);
  assertRunStateIdentity(state, identity);
  return state;
}

/** Create the first state for a semantic run id. */
export function createReplRunState(rootDir: string, state: ReplRunState): void {
  const parsed = replRunStateSchema.parse(state);
  const paths = getReplRunPaths(rootDir, parsed);
  if (fs.existsSync(paths.statePath) || fs.existsSync(paths.backupPath)) {
    throw new MetaError('Script run already exists', { runId: parsed.runId });
  }
  try {
    fs.mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
    saveJsonFileAtomic(paths.statePath, paths.backupPath, parsed, {
      throwOnError: true,
    });
  } catch (error) {
    throw new ScriptRunError(
      error instanceof Error ? error.message : String(error),
      ScriptFailureCategory.Persistence,
      { cause: error, runId: parsed.runId }
    );
  }
}

/** Serialize and validate one state transition using the shared JSON store. */
export async function mutateReplRunState(
  rootDir: string,
  identity: ReplRunIdentity,
  mutator: (current: ReplRunState) => ReplRunState
): Promise<ReplRunState> {
  const paths = getReplRunPaths(rootDir, identity);
  let committed: ReplRunState | undefined;
  const transition = (current: ReplRunState | null): boolean => {
    if (!current) throw new ScriptRunNotFoundError(identity.runId);
    const parsedCurrent = replRunStateSchema.parse(current);
    assertRunStateIdentity(parsedCurrent, identity);
    const proposed = mutator(parsedCurrent);
    if (proposed === parsedCurrent) {
      committed = parsedCurrent;
      return false;
    }
    const next = replRunStateSchema.parse(proposed);
    if (
      next.runId !== identity.runId ||
      next.parentSessionId !== identity.parentSessionId
    ) {
      throw new MetaError('Script state transition changed its identity', {
        runId: identity.runId,
      });
    }
    if (next.toolUseId !== parsedCurrent.toolUseId) {
      throw new MetaError('Script state transition changed its tool use id', {
        runId: identity.runId,
      });
    }
    if (
      parsedCurrent.evaluationStartedAt !== undefined &&
      next.evaluationStartedAt !== parsedCurrent.evaluationStartedAt
    ) {
      throw new MetaError(
        'Script state transition changed its evaluation start time',
        { runId: identity.runId }
      );
    }
    replaceObject(current, next);
    committed = next;
    return true;
  };
  // Only the store's own lock, load, and save are persistence failures; an
  // error the transition throws keeps its own category.
  let transitionFailed = false;
  try {
    await mutateJsonFileAtomic<ReplRunState | null>(
      paths.statePath,
      paths.backupPath,
      isRunState,
      () => null,
      (current) => {
        try {
          return transition(current);
        } catch (error) {
          transitionFailed = true;
          throw error;
        }
      },
      { throwOnError: true }
    );
  } catch (error) {
    throw transitionFailed
      ? error
      : new ScriptRunError(
          error instanceof Error ? error.message : String(error),
          ScriptFailureCategory.Persistence,
          { cause: error, runId: identity.runId }
        );
  }
  return committed!;
}
