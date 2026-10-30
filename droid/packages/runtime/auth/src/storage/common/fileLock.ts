import { createHash, randomUUID } from 'crypto';
import fsSync, { type Stats } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';

import { z } from 'zod';

import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors';

import { FileLockAbortedError, FileLockTimeoutError } from './errors';
import { ensureDirectoryExists, ensureDirectoryExistsSync } from './fs';

import type { FileLockOptions, SyncFileLockOptions } from './types';

const DEFAULT_LOCK_STALE_MS = 10_000;
// The async default budget must outlive the stale horizon: an ownerless or
// corrupt lock is only reclaimable once it is staleMs old, so a waiter with
// waitMs < staleMs can never win it, and a live holder's >2s critical section
// (credential writes on a loaded CI host) becomes a spurious
// FileLockTimeoutError.
const DEFAULT_LOCK_WAIT_MS = DEFAULT_LOCK_STALE_MS + 2_000;
// The sync path parks the thread with Atomics.wait, so it keeps the short
// historical budget: freezing an interactive process for the full stale
// horizon on a wedged live holder is worse than surfacing the timeout.
const DEFAULT_SYNC_LOCK_WAIT_MS = 2_000;
const DEFAULT_LOCK_POLL_MS = 15;
const LOCK_OWNER_FILE_NAME = 'owner.json';
const RECLAIM_GUARD_SUFFIX = '.reclaim';
const SYNC_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

const LockOwnerSchema = z.object({
  token: z.string(),
  pid: z.number().int().positive(),
});

type LockOwner = z.infer<typeof LockOwnerSchema>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Sleep that also wakes as soon as `signal` aborts, so a caller that has given
 * up is not held for the remainder of a poll interval. The listener is removed
 * on both paths: a waiter polls many times against one long-lived signal, and
 * leaking a listener per poll would grow without bound.
 */
function sleepUntilAborted(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return sleep(ms);
  }
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Blocking the event loop here is deliberate: the sync acquire path exists for
 * callers that are already synchronous (e.g. process-exit persistence) and
 * cannot yield. Atomics.wait parks the thread without spinning the CPU, and
 * waits are bounded by pollMs (15ms default) capped at the lock's waitMs
 * deadline.
 */
export function sleepSync(ms: number): void {
  Atomics.wait(SYNC_SLEEP_BUFFER, 0, 0, ms);
}

function buildLockOwnerPayload(token: string): string {
  return JSON.stringify(LockOwnerSchema.parse({ token, pid: process.pid }));
}

function createLockTimeoutError(lockPath: string): FileLockTimeoutError {
  return new FileLockTimeoutError(lockPath);
}

function getLockCandidatePath(lockPath: string, token: string): string {
  const lockStem = path.basename(lockPath, '.lock');
  const family = lockStem.replace(/\.[a-f0-9]{32}$/, '');
  const attemptKey = createHash('sha256')
    .update(token)
    .digest('hex')
    .slice(0, 32);
  return path.join(path.dirname(lockPath), `${family}.${attemptKey}.pending`);
}

function parseLockOwner(raw: string): LockOwner | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = LockOwnerSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch (error) {
    logWarn('Secure storage write lock owner record is unreadable', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
  return null;
}

async function readLockOwner(lockPath: string): Promise<LockOwner | null> {
  const ownerPath = path.join(lockPath, LOCK_OWNER_FILE_NAME);
  const raw = await fs
    .readFile(ownerPath, 'utf8')
    .catch(async (error: unknown) => {
      const code = getErrorCode(error);
      if (code === 'ENOENT') {
        return null;
      }
      if (code !== 'ENOTDIR') {
        throw error;
      }
      return await fs
        .readFile(lockPath, 'utf8')
        .catch((legacyError: unknown) => {
          if (getErrorCode(legacyError) === 'ENOENT') {
            return null;
          }
          throw legacyError;
        });
    });
  if (raw === null) {
    return null;
  }
  return parseLockOwner(raw);
}

function readLegacyLockOwnerSync(lockPath: string): LockOwner | null {
  try {
    return parseLockOwner(fsSync.readFileSync(lockPath, 'utf8'));
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

function readLockOwnerSync(lockPath: string): LockOwner | null {
  const ownerPath = path.join(lockPath, LOCK_OWNER_FILE_NAME);
  let raw: string;
  try {
    raw = fsSync.readFileSync(ownerPath, 'utf8');
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOENT') {
      return null;
    }
    if (code === 'ENOTDIR') {
      return readLegacyLockOwnerSync(lockPath);
    }
    throw error;
  }
  return parseLockOwner(raw);
}

/**
 * Whether a process with this pid exists. `kill` with signal 0 only checks.
 * Shared by every lock in the runtime whose owner records a pid, so a lock
 * left by a process that is gone can be reclaimed without waiting out its
 * staleness window.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (getErrorCode(error) === 'ESRCH') {
      return false;
    }
    // EPERM and other failures are treated as alive; the staleness window
    // still bounds how long such a lock can block writers.
    logWarn('Could not verify whether a lock-holding process is alive', {
      cause: error,
    });
    return true;
  }
}

/** Whether two owner records identify the same lock acquisition. */
function isSameLockOwner(a: LockOwner | null, b: LockOwner | null): boolean {
  return a?.token === b?.token && a?.pid === b?.pid;
}

/**
 * A reclaim guard can be removed when it has outlived the staleness window or
 * its owning process is dead.
 */
function isGuardReclaimable(
  stats: Stats | null,
  owner: LockOwner | null,
  staleMs: number
): boolean {
  return (
    (stats !== null && Date.now() - stats.mtimeMs >= staleMs) ||
    (owner !== null && !isProcessAlive(owner.pid))
  );
}

/**
 * A lock can be reclaimed when its owner is dead, or when it is stale and
 * either ownerless or the caller opted into reclaiming from live owners.
 */
function isLockReclaimable(
  stats: Stats,
  owner: LockOwner | null,
  options: Pick<Required<FileLockOptions>, 'staleMs' | 'reclaimStaleWhileAlive'>
): boolean {
  const isStale = Date.now() - stats.mtimeMs >= options.staleMs;
  const ownerIsDead = owner !== null && !isProcessAlive(owner.pid);
  const isReclaimableStale =
    isStale && (owner === null || options.reclaimStaleWhileAlive);
  return isReclaimableStale || ownerIsDead;
}

/** Lock options with every timing field defaulted; `signal` stays optional. */
type ResolvedFileLockOptions = Required<Omit<FileLockOptions, 'signal'>> &
  Pick<FileLockOptions, 'signal'>;

/**
 * What reclamation needs from the resolved options. The caller's lifetime is
 * included because reclamation deletes another party's lock, which an expired
 * operation must not do on its behalf.
 */
type ReclaimOptions = Pick<
  Required<FileLockOptions>,
  'staleMs' | 'reclaimStaleWhileAlive'
> &
  Pick<FileLockOptions, 'signal'>;

function resolveOptions(
  options: FileLockOptions = {},
  defaultWaitMs: number = DEFAULT_LOCK_WAIT_MS
): ResolvedFileLockOptions {
  return {
    waitMs: options.waitMs ?? defaultWaitMs,
    staleMs: options.staleMs ?? DEFAULT_LOCK_STALE_MS,
    pollMs: options.pollMs ?? DEFAULT_LOCK_POLL_MS,
    reclaimStaleWhileAlive: options.reclaimStaleWhileAlive ?? false,
    ...(options.signal && { signal: options.signal }),
  };
}

function isLockContentionError(error: unknown): boolean {
  const code = getErrorCode(error) ?? '';
  return (
    ['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'].includes(code) ||
    (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(code))
  );
}

async function pathExists(filePath: string): Promise<boolean> {
  return fs.stat(filePath).then(
    () => true,
    (error: unknown) => {
      if (getErrorCode(error) === 'ENOENT') {
        return false;
      }
      throw error;
    }
  );
}

function pathExistsSync(filePath: string): boolean {
  try {
    fsSync.statSync(filePath);
    return true;
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

async function acquireReclaimGuard(
  lockPath: string,
  staleMs: number,
  signal?: AbortSignal
): Promise<string | null> {
  const guardPath = `${lockPath}${RECLAIM_GUARD_SUFFIX}`;
  while (true) {
    // Nothing is owned here, so "the guard was not taken" is the whole exit;
    // the acquisition loop performs the abandonment.
    if (signal?.aborted) {
      return null;
    }
    const token = randomUUID();
    try {
      await fs.mkdir(guardPath, { mode: 0o700 });
      // The empty guard is ours, so remove it rather than write an owner for
      // a caller that has already given up; ownerless, it would block other
      // reclaimers until it went stale.
      if (signal?.aborted) {
        await fs.rm(guardPath, { recursive: true, force: true });
        return null;
      }
      await fs.writeFile(
        path.join(guardPath, LOCK_OWNER_FILE_NAME),
        JSON.stringify({ token, pid: process.pid }),
        { flag: 'wx', mode: 0o600 }
      );
      return token;
    } catch (error) {
      if (isLockContentionError(error)) {
        // Every step below reads another party's state across an await, so
        // the lifetime is re-checked before each one.
        if (signal?.aborted) {
          return null;
        }
        const stats = await fs.stat(guardPath).catch(() => null);
        if (signal?.aborted) {
          return null;
        }
        const owner = await readLockOwner(guardPath);
        if (!isGuardReclaimable(stats, owner, staleMs)) {
          return null;
        }
        if (signal?.aborted) {
          return null;
        }
        const currentStats = await fs.stat(guardPath).catch(() => null);
        if (signal?.aborted) {
          return null;
        }
        const currentOwner = await readLockOwner(guardPath);
        if (
          !isGuardReclaimable(currentStats, currentOwner, staleMs) ||
          !isSameLockOwner(owner, currentOwner)
        ) {
          return null;
        }
        // Deleting another party's abandoned guard is ordinary reclamation
        // for a live caller, but not work an expired one may perform.
        if (signal?.aborted) {
          return null;
        }
        await fs.rm(guardPath, { recursive: true, force: true });
        continue;
      }
      await fs.rm(guardPath, { recursive: true, force: true });
      throw error;
    }
  }
}

function statSyncOrNull(filePath: string): Stats | null {
  try {
    return fsSync.statSync(filePath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

function acquireReclaimGuardSync(
  lockPath: string,
  staleMs: number
): string | null {
  const guardPath = `${lockPath}${RECLAIM_GUARD_SUFFIX}`;
  while (true) {
    const token = randomUUID();
    try {
      fsSync.mkdirSync(guardPath, { mode: 0o700 });
      fsSync.writeFileSync(
        path.join(guardPath, LOCK_OWNER_FILE_NAME),
        JSON.stringify({ token, pid: process.pid }),
        { flag: 'wx', mode: 0o600 }
      );
      return token;
    } catch (error) {
      if (isLockContentionError(error)) {
        const stats = statSyncOrNull(guardPath);
        const owner = readLockOwnerSync(guardPath);
        if (!isGuardReclaimable(stats, owner, staleMs)) {
          return null;
        }
        const currentStats = statSyncOrNull(guardPath);
        const currentOwner = readLockOwnerSync(guardPath);
        if (
          !isGuardReclaimable(currentStats, currentOwner, staleMs) ||
          !isSameLockOwner(owner, currentOwner)
        ) {
          return null;
        }
        fsSync.rmSync(guardPath, { recursive: true, force: true });
        continue;
      }
      fsSync.rmSync(guardPath, { recursive: true, force: true });
      throw error;
    }
  }
}

/**
 * Remove a lock path, tolerating a concurrent acquirer that atomically renames
 * a fresh lock into place in the window between this process unlinking the
 * owner record and the final rmdir (surfaces as ENOTEMPTY). By that point the
 * previous owner record is already unlinked, so the removal goal is achieved
 * and the new owner's lock must be left untouched.
 */
async function removeLockPath(lockPath: string): Promise<void> {
  await fs
    .rm(lockPath, { recursive: true, force: true })
    .catch((error: unknown) => {
      const code = getErrorCode(error);
      if (code === 'ENOENT' || code === 'ENOTEMPTY') {
        return;
      }
      throw error;
    });
}

function removeLockPathSync(lockPath: string): void {
  try {
    fsSync.rmSync(lockPath, { recursive: true, force: true });
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOENT' || code === 'ENOTEMPTY') {
      return;
    }
    throw error;
  }
}

async function releaseOwnedLock(
  lockPath: string,
  token: string
): Promise<void> {
  const owner = await readLockOwner(lockPath);
  if (owner?.token !== token) {
    return;
  }
  await removeLockPath(lockPath);
}

function releaseOwnedLockSync(lockPath: string, token: string): void {
  const owner = readLockOwnerSync(lockPath);
  if (owner?.token !== token) {
    return;
  }
  removeLockPathSync(lockPath);
}

/**
 * Remove the lock file when its owner is dead or it has outlived the
 * staleness window. Returns true when the lock was removed.
 */
async function tryReclaimLock(
  lockPath: string,
  options: ReclaimOptions,
  logReclaim = true
): Promise<boolean> {
  // Reclamation deletes a lock directory belonging to another party, which an
  // expired caller must not do on its behalf, so every awaited boundary below
  // re-checks and reports "not reclaimed". Returning false rather than
  // throwing leaves abandonment with the acquisition loop that owns the
  // candidate resources.
  const stats = await fs.stat(lockPath).catch((error: unknown) => {
    if (getErrorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
  });
  if (options.signal?.aborted) {
    return false;
  }
  if (!stats) {
    return true;
  }

  let owner: LockOwner | null;
  try {
    owner = await readLockOwner(lockPath);
  } catch (error) {
    // Windows can report EPERM/EACCES while another waiter observes the lock
    // directory at the same time its owner removes it. Treat that as
    // contention and retry acquisition instead of failing the write.
    if (isLockContentionError(error)) {
      return false;
    }
    throw error;
  }
  if (options.signal?.aborted) {
    return false;
  }
  if (!isLockReclaimable(stats, owner, options)) {
    return false;
  }

  const guardToken = await acquireReclaimGuard(
    lockPath,
    options.staleMs,
    options.signal
  );
  if (!guardToken) {
    return false;
  }

  // From here the guard is owned, so every exit runs the `finally` that
  // releases it -- including the abort exits below.
  try {
    if (options.signal?.aborted) {
      return false;
    }
    let currentOwner: LockOwner | null;
    try {
      currentOwner = await readLockOwner(lockPath);
    } catch (error) {
      if (isLockContentionError(error)) {
        return false;
      }
      throw error;
    }
    if (!isSameLockOwner(owner, currentOwner)) {
      if (options.signal?.aborted) {
        return false;
      }
      return (
        currentOwner === null && !(await fs.stat(lockPath).catch(() => null))
      );
    }

    // Last boundary before the destructive step: the owner re-read above was
    // awaited, so the lifetime can have ended since it started.
    if (options.signal?.aborted) {
      return false;
    }
    if (logReclaim) {
      logWarn('Removing stale secure storage write lock');
    }
    await removeLockPath(lockPath);
    return true;
  } finally {
    await releaseOwnedLock(`${lockPath}${RECLAIM_GUARD_SUFFIX}`, guardToken);
  }
}

/**
 * Best-effort stale/dead-owner reclamation without acquiring the lock or
 * creating an acquisition candidate. Returns false for a live owner.
 */
export async function tryReclaimFileLock(
  lockPath: string,
  options?: Pick<FileLockOptions, 'staleMs' | 'reclaimStaleWhileAlive'>
): Promise<boolean> {
  return tryReclaimLock(lockPath, resolveOptions(options), false);
}

function tryReclaimLockSync(
  lockPath: string,
  options: Pick<Required<FileLockOptions>, 'staleMs' | 'reclaimStaleWhileAlive'>
): boolean {
  let stats: Stats;
  try {
    stats = fsSync.statSync(lockPath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return true;
    }
    throw error;
  }

  const owner = readLockOwnerSync(lockPath);
  if (!isLockReclaimable(stats, owner, options)) {
    return false;
  }

  const guardToken = acquireReclaimGuardSync(lockPath, options.staleMs);
  if (!guardToken) {
    return false;
  }

  try {
    const currentOwner = readLockOwnerSync(lockPath);
    if (!isSameLockOwner(owner, currentOwner)) {
      return currentOwner === null && !fsSync.existsSync(lockPath);
    }

    logWarn('Removing stale secure storage write lock synchronously');
    removeLockPathSync(lockPath);
    return true;
  } finally {
    releaseOwnedLockSync(`${lockPath}${RECLAIM_GUARD_SUFFIX}`, guardToken);
  }
}

/**
 * Pause before the next acquisition attempt, or stop waiting entirely.
 *
 * Stopping removes only this attempt's own candidate directory. The current
 * holder's lock and every other waiter's candidate are left untouched, so a
 * caller that abandons its queue position cannot disturb the waiters behind
 * it or free a lock it never owned.
 */
async function waitBeforeRetry(
  lockPath: string,
  candidatePath: string,
  deadline: number,
  options: ResolvedFileLockOptions
): Promise<void> {
  const abandon = async (error: Error): Promise<never> => {
    await fs.rm(candidatePath, { recursive: true, force: true });
    throw error;
  };
  if (options.signal?.aborted) {
    return await abandon(new FileLockAbortedError(lockPath));
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return await abandon(createLockTimeoutError(lockPath));
  }
  await sleepUntilAborted(
    Math.min(options.pollMs, remainingMs),
    options.signal
  );
  // Re-checked after the sleep: the abort that ends the wait usually arrives
  // during it, and the next attempt must not be made.
  if (options.signal?.aborted) {
    return await abandon(new FileLockAbortedError(lockPath));
  }
}

/**
 * Acquire a file lock and return its owner token. Exposed (alongside
 * {@link releaseFileLock}) so callers that must hold the lock across awaits
 * spanning multiple calls -- e.g. an MCP OAuth refresh that brackets a network
 * token request -- can manage the critical section explicitly. Prefer
 * {@link withFileLock} for self-contained critical sections.
 */
export async function acquireFileLock(
  lockPath: string,
  options?: FileLockOptions
): Promise<string> {
  const resolvedOptions = resolveOptions(options);
  // Checked before any directory is created: a caller that has already given
  // up must leave no trace on disk at all.
  if (resolvedOptions.signal?.aborted) {
    throw new FileLockAbortedError(lockPath);
  }
  await ensureDirectoryExists(path.dirname(lockPath));
  // The directory creation above is awaited, so re-check before creating this
  // caller's candidate: nothing of ours exists yet, so there is nothing to
  // clean up.
  if (resolvedOptions.signal?.aborted) {
    throw new FileLockAbortedError(lockPath);
  }
  const deadline = Date.now() + resolvedOptions.waitMs;
  const token = randomUUID();
  const payload = buildLockOwnerPayload(token);
  const candidatePath = getLockCandidatePath(lockPath, token);

  // Acquisition spans several awaited filesystem operations. A caller whose
  // lifetime ended during one of them must not initiate the next one merely
  // to have its callback rejected afterwards; removing this caller's own
  // candidate is the only action still permitted, and no other party's state
  // is touched. Each checkpoint tests the signal inline and awaits only on the
  // aborted branch: awaiting on the live path would yield, letting an abort
  // land after the check but before the next operation starts.
  const { signal } = resolvedOptions;
  const abandon = async (): Promise<never> => {
    await fs.rm(candidatePath, { recursive: true, force: true });
    throw new FileLockAbortedError(lockPath);
  };

  await fs.mkdir(candidatePath, { mode: 0o700 });
  if (signal?.aborted) {
    await abandon();
  }
  try {
    await fs.writeFile(
      path.join(candidatePath, LOCK_OWNER_FILE_NAME),
      payload,
      {
        flag: 'wx',
        mode: 0o600,
      }
    );
  } catch (error) {
    await fs.rm(candidatePath, { recursive: true, force: true });
    throw error;
  }

  while (true) {
    if (signal?.aborted) {
      await abandon();
    }
    const guardPath = `${lockPath}${RECLAIM_GUARD_SUFFIX}`;
    const guardExists = await pathExists(guardPath);
    if (signal?.aborted) {
      await abandon();
    }
    if (guardExists) {
      // Taking and immediately releasing the guard is a barrier that waits
      // out another party's reclaim. Passing the lifetime keeps an expired
      // caller from clearing a foreign stale guard; the release still runs
      // for a token this caller did take.
      const guardToken = await acquireReclaimGuard(
        lockPath,
        resolvedOptions.staleMs,
        resolvedOptions.signal
      );
      if (guardToken) {
        try {
          await releaseOwnedLock(guardPath, guardToken);
        } finally {
          if (signal?.aborted) {
            await abandon();
          }
        }
        continue;
      }
      await waitBeforeRetry(lockPath, candidatePath, deadline, resolvedOptions);
      continue;
    } else {
      try {
        await fs.rename(candidatePath, lockPath);
        return token;
      } catch (error) {
        if (isLockContentionError(error)) {
          // The rename that just failed was awaited, so re-check before
          // starting a reclaim: it inspects and may delete another party's
          // lock, which is not work this caller may begin after its lifetime
          // ended.
          if (signal?.aborted) {
            await abandon();
          }
          const reclaimed = await tryReclaimLock(lockPath, resolvedOptions);
          // Reclamation is itself a sequence of awaits and can stop partway
          // for the same reason, so the abandonment happens here, where the
          // candidate is owned and can be cleaned up.
          if (signal?.aborted) {
            await abandon();
          }
          if (reclaimed) {
            continue;
          }

          await waitBeforeRetry(
            lockPath,
            candidatePath,
            deadline,
            resolvedOptions
          );
          continue;
        }
        await fs.rm(candidatePath, { recursive: true, force: true });
        throw error;
      }
    }
  }
}

function acquireFileLockSync(
  lockPath: string,
  options?: SyncFileLockOptions
): string {
  const resolvedOptions = resolveOptions(options, DEFAULT_SYNC_LOCK_WAIT_MS);
  ensureDirectoryExistsSync(path.dirname(lockPath));
  const deadline = Date.now() + resolvedOptions.waitMs;
  const token = randomUUID();
  const payload = buildLockOwnerPayload(token);
  const candidatePath = getLockCandidatePath(lockPath, token);
  fsSync.mkdirSync(candidatePath, { mode: 0o700 });
  try {
    fsSync.writeFileSync(
      path.join(candidatePath, LOCK_OWNER_FILE_NAME),
      payload,
      {
        flag: 'wx',
        mode: 0o600,
      }
    );
  } catch (error) {
    fsSync.rmSync(candidatePath, { recursive: true, force: true });
    throw error;
  }

  while (true) {
    const guardPath = `${lockPath}${RECLAIM_GUARD_SUFFIX}`;
    if (pathExistsSync(guardPath)) {
      const guardToken = acquireReclaimGuardSync(
        lockPath,
        resolvedOptions.staleMs
      );
      if (guardToken) {
        releaseOwnedLockSync(guardPath, guardToken);
        continue;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        fsSync.rmSync(candidatePath, { recursive: true, force: true });
        throw createLockTimeoutError(lockPath);
      }
      sleepSync(Math.min(resolvedOptions.pollMs, remainingMs));
      continue;
    } else {
      try {
        fsSync.renameSync(candidatePath, lockPath);
        return token;
      } catch (error) {
        if (isLockContentionError(error)) {
          if (tryReclaimLockSync(lockPath, resolvedOptions)) {
            continue;
          }

          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            fsSync.rmSync(candidatePath, {
              recursive: true,
              force: true,
            });
            throw createLockTimeoutError(lockPath);
          }
          sleepSync(Math.min(resolvedOptions.pollMs, remainingMs));
          continue;
        }
        fsSync.rmSync(candidatePath, { recursive: true, force: true });
        throw error;
      }
    }
  }
}

export async function releaseFileLock(
  lockPath: string,
  token: string
): Promise<void> {
  await releaseOwnedLock(lockPath, token);
}

function releaseFileLockSync(lockPath: string, token: string): void {
  releaseOwnedLockSync(lockPath, token);
}

/**
 * Mutual exclusion for short read-modify-write critical sections.
 *
 * The lock is a single file created atomically with O_EXCL and holding the
 * owner pid; it is intended for writers only -- readers must never take it.
 * A lock whose owner pid is dead is reclaimed immediately. Stale locks owned by
 * a live process are not reclaimed unless the caller explicitly opts into that
 * lease behavior.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options?: FileLockOptions
): Promise<T> {
  const ownerToken = await acquireFileLock(lockPath, options);
  try {
    // Winning the lock spans awaited filesystem work, so the caller's lifetime
    // can end between the last check and here. Refusing inside the `try`
    // rather than before it keeps the release below: the token is genuinely
    // owned, and throwing past it would strand the lock until it went stale.
    if (options?.signal?.aborted) {
      throw new FileLockAbortedError(lockPath);
    }
    return await fn();
  } finally {
    await releaseFileLock(lockPath, ownerToken);
  }
}

/**
 * Waits for the lock asynchronously, then runs `fn` synchronously while
 * holding it. Unlike {@link withFileLockSync}, this path yields between
 * attempts, so `options.signal` can end the wait.
 */
export async function withFileLockSyncSection<T>(
  lockPath: string,
  fn: () => T,
  options?: FileLockOptions
): Promise<T> {
  const { signal, ...syncOptions } = resolveOptions(options);
  const deadline = Date.now() + syncOptions.waitMs;
  for (;;) {
    // Each attempt below is fully synchronous, so this is the only point
    // where an abort raised since the previous attempt can be observed.
    if (signal?.aborted) {
      throw new FileLockAbortedError(lockPath);
    }
    let ownerToken: string;
    try {
      // Never yield while holding this lock: a same-process synchronous writer
      // would block the event loop needed to resume and release it.
      ownerToken = acquireFileLockSync(lockPath, {
        ...syncOptions,
        waitMs: 0,
      });
    } catch (error) {
      const remainingMs = deadline - Date.now();
      if (error instanceof FileLockTimeoutError && remainingMs > 0) {
        await sleepUntilAborted(
          Math.min(syncOptions.pollMs, remainingMs),
          signal
        );
        continue;
      }
      throw error;
    }
    try {
      return fn();
    } finally {
      releaseFileLockSync(lockPath, ownerToken);
    }
  }
}

export function withFileLockSync<T>(
  lockPath: string,
  fn: () => T,
  options?: SyncFileLockOptions
): T {
  const ownerToken = acquireFileLockSync(lockPath, options);
  try {
    return fn();
  } finally {
    releaseFileLockSync(lockPath, ownerToken);
  }
}
