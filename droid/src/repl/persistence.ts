import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { ScriptFailureCategory } from '@factory/common/session';
import { MetaError } from '@factory/logging/errors';
import { FileLockTimeoutError, withFileLock } from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  loadJsonFileWithBackup,
  mutateJsonFileAtomic,
  saveJsonFileAtomic,
} from '@factory/runtime/json-store';
import { getFactoryDirName } from '@factory/utils/environment';

import { replRunStateSchema } from '@/repl/protocol/schema';
import type {
  ReplRunIdentity,
  ReplRunRecord,
  ReplRunState,
} from '@/repl/protocol/types';
import { ScriptRunError, ScriptRunNotFoundError } from '@/repl/worker/errors';

const RUN_DIRECTORY_NAME = /^[a-f0-9]{64}$/;
const STATE_FILE_NAMES = ['state.json', 'state.json.bak'] as const;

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

function isNullableRunState(value: unknown): value is ReplRunState | null {
  return value === null || isRunState(value);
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

/**
 * Remove one run's durable state. The evaluation lock serializes this with
 * the run's owner: a lock a live process holds keeps the directory, and
 * `isDead` re-judges the record read under the lock so a transition that
 * landed in between is honored. `waitMs` bounds how long to wait for a
 * holder to let go before keeping the directory. Returns whether the
 * directory was removed.
 */
export async function deleteReplRun(
  runDir: string,
  isDead: (
    current: ReplRunState | null,
    modifiedAtMs: number | undefined
  ) => boolean,
  { waitMs = 0 }: { waitMs?: number } = {}
): Promise<boolean> {
  const paths = runDirectoryPaths(runDir);
  try {
    await fs.promises.access(runDir);
  } catch (error) {
    // Taking the lock creates the directory it lives in, so a run directory
    // that a concurrent release already removed would come back empty.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
  }
  try {
    return await withFileLock(
      paths.evaluationLockPath,
      async () => {
        const record = await readRunRecordFromDirectory(runDir);
        if (!isDead(record.state, record.modifiedAtMs)) return false;
        await fs.promises.rm(runDir, { recursive: true, force: true });
        return true;
      },
      { waitMs }
    );
  } catch (error) {
    if (error instanceof FileLockTimeoutError) return false;
    // The lock lives inside the run directory, so a directory that vanished
    // mid-acquisition was removed by a concurrent release of the same run.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Load one validated state record, recovering its shared JSON-store backup. */
export function readReplRunState(
  rootDir: string,
  identity: ReplRunIdentity
): ReplRunState | null {
  const paths = getReplRunPaths(rootDir, identity);
  if (!fs.existsSync(paths.statePath) && !fs.existsSync(paths.backupPath)) {
    return null;
  }
  let loadedState: ReplRunState | null;
  try {
    loadedState = loadJsonFileWithBackup<ReplRunState | null>(
      paths.statePath,
      paths.backupPath,
      isNullableRunState,
      () => null,
      { throwOnError: true }
    );
  } catch (error) {
    throw new ScriptRunError(
      error instanceof Error ? error.message : String(error),
      ScriptFailureCategory.Persistence,
      { cause: error, runId: identity.runId }
    );
  }
  if (!loadedState) {
    throw new ScriptRunError(
      'Script run state is unavailable',
      ScriptFailureCategory.Persistence,
      { runId: identity.runId }
    );
  }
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
      isNullableRunState,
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
