import { createHash, randomUUID } from 'crypto';
import fsSync, { type Stats } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  getErrorCode,
  isMissingPathError,
  isWindowsSharingViolation,
} from '@factory/utils/errors/errorCode';
import { sleep } from '@factory/utils/time';

import {
  holdBeacon,
  isHostProcessAlive,
  isProcessAlive,
  readHostProcess,
} from '../../host/src/hostProcess';
import { DEFAULT_LOCK_STALE_MS, DEFAULT_LOCK_WAIT_MS } from './constants';
import { PublishingRename } from './enums';
import { FileLockAbortedError, FileLockTimeoutError } from './errors';
import {
  ensureDirectoryExists,
  ensureDirectoryExistsSync,
  isGone,
  isGoneSync,
  renameOrConfirm,
  renameOrConfirmSync,
} from './fs';
import { LockOwnerSchema } from './schema';

import type { HostProcess } from '../../host/src/types';
import type { LockOwner } from './schema';
import type {
  FileLockInspection,
  FileLockOptions,
  FileLockSectionOptions,
  HeldFileLock,
  SyncFileLockOptions,
} from './types';

// The sync path parks the thread with Atomics.wait, so it keeps the short
// historical budget: freezing an interactive process for the full stale
// horizon on a wedged live holder is worse than surfacing the timeout.
const DEFAULT_SYNC_LOCK_WAIT_MS = 2_000;
const DEFAULT_LOCK_POLL_MS = 15;
const LOCK_OWNER_FILE_NAME = 'owner.json';
const RECLAIM_GUARD_SUFFIX = '.reclaim';
const REMOVAL_RETRY_DELAYS_MS = [15, 30, 60, 120, 240, 480, 960];
const SYNC_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
// An owner record is a token and a pid, under a hundred bytes; nothing
// larger at the owner path is one this module wrote.
const MAX_LOCK_OWNER_BYTES = 4096;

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

/**
 * A lock's record: its token and its holder's pid. A labeled lock is one
 * other hosts contest by name (a session's host, the machine's Remote
 * Control owner), read by every process of the host, so its record names
 * the holder as they all know it: inside a seal that is the seal holder,
 * which none of the seal's processes outlives, with the holder's own name
 * in the seal, which the rest of the seal checks it by. Its holder keeps
 * the beacon a sealed reader tells that it ended by.
 */
function buildLockOwnerPayload(token: string, label?: string): string {
  if (label === undefined) {
    return JSON.stringify(
      LockOwnerSchema.parse({ token, pid: process.pid, claimable: true })
    );
  }
  holdBeacon();
  return JSON.stringify(
    LockOwnerSchema.parse({
      token,
      ...readHostProcess(),
      claimable: true,
      label,
    })
  );
}

function createLockTimeoutError(lockPath: string): FileLockTimeoutError {
  return new FileLockTimeoutError(lockPath);
}

function getLockFamilyName(lockName: string): string {
  return lockName
    .replace(/\.lock(?:\.reclaim)?$/, '')
    .replace(/\.[a-f0-9]{32}$/, '');
}

/** A short, path-safe key for a token, which a foreign owner record can set. */
function getTokenKey(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 32);
}

/**
 * The candidate for one acquisition attempt of a lock or of its reclaim
 * guard. It is named from the lock's family rather than the full lock or
 * guard name so that every candidate, including a legacy generation lock's
 * guard candidate, stays within the eCryptfs filename component limit (143
 * bytes).
 */
function getLockCandidatePath(lockPath: string, token: string): string {
  const family = getLockFamilyName(path.basename(lockPath));
  return path.join(
    path.dirname(lockPath),
    `${family}.${getTokenKey(token)}.pending`
  );
}

function isLockClaimName(entry: string): boolean {
  return /^claim\.[a-f0-9]{32}$/.test(entry);
}

/**
 * The claim file of the lock generation `token` acquired, which records its
 * owner. A generation is its claim: the lock is held while the claim exists,
 * and unlinking it is the one atomic step that takes the generation for
 * removal. The name is unique to the acquisition, so exactly one party can
 * take it, and a successor's directory never holds it.
 */
function getLockClaimName(token: string): string {
  return `claim.${getTokenKey(token)}`;
}

function getLockClaimPath(lockPath: string, token: string): string {
  return path.join(lockPath, getLockClaimName(token));
}

/**
 * The family of a lock, reclaim guard, or acquisition candidate file name, or
 * undefined for a name this module does not write. Maintenance callers select
 * their own families.
 */
export function getFileLockFamily(fileName: string): string | undefined {
  if (fileName.endsWith('.pending')) {
    const family = /^(.*)\.(?:[a-f0-9]{32}|[a-f0-9-]{36})\.pending$/.exec(
      fileName
    )?.[1];
    return family === undefined ? undefined : getLockFamilyName(family);
  }
  return /\.lock(?:\.reclaim)?$/.test(fileName)
    ? getLockFamilyName(fileName)
    : undefined;
}

type LockReclaimOutcome = 'removed' | 'absent' | 'blocked';

function parseLockOwner(raw: string): LockOwner | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = LockOwnerSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch (error) {
    logWarn('File lock owner record is unreadable', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
  return null;
}

/**
 * Resolve an open flag that is defined on POSIX platforms but missing on
 * Windows, without an `as` cast; when absent it is 0, which adds nothing to
 * the flags.
 */
function optionalOpenFlag(name: 'O_NOFOLLOW' | 'O_NONBLOCK'): number {
  const constants: Record<string, number> = fsSync.constants;
  const value = constants[name];
  return typeof value === 'number' ? value : 0;
}

/**
 * How an owner record is opened: without following a final symlink and
 * without blocking. A lock can live in a directory another party writes to
 * (an automation's own directory, a project checkout), so the owner path
 * cannot be trusted to hold the small regular file this module writes: a
 * FIFO with no writer would park the reader in `open` until one appeared,
 * ahead of any acquisition deadline, and a symlink would read whatever it
 * points at. Where the flags do not exist (Windows), the descriptor checks
 * in {@link isOwnerRecordReadable} are the only ones. Read at each open, not
 * at module load: this module is reached from many import graphs, some of
 * them under a test's `fs` mock that carries no `constants`.
 */
function lockOwnerOpenFlags(): number {
  return (
    fsSync.constants.O_RDONLY +
    optionalOpenFlag('O_NOFOLLOW') +
    optionalOpenFlag('O_NONBLOCK')
  );
}

/**
 * Whether opening an owner record failed because the path holds something
 * other than a file: a symlink refused by `O_NOFOLLOW`, or a directory.
 * Such a record reads as no owner, the way an unparseable one does.
 */
function isNotRegularFileError(code: string | undefined): boolean {
  return code === 'ELOOP' || code === 'EISDIR';
}

/**
 * Whether an opened owner record is the small regular file this module
 * writes. The descriptor is checked rather than the path, so a FIFO or a
 * device swapped in after an `lstat` would still be refused, and a file
 * over the bound is refused from its size before any of it is read.
 */
function isOwnerRecordReadable(stats: Stats): boolean {
  if (stats.isFile() && stats.size <= MAX_LOCK_OWNER_BYTES) {
    return true;
  }
  logWarn('File lock owner record is not a small regular file');
  return false;
}

/**
 * The text of the owner record at `ownerPath`, or `null` when what is there
 * is not one this module could have written. ENOENT and ENOTDIR propagate
 * for the caller to interpret.
 */
function readOwnerRecordSync(ownerPath: string): string | null {
  let fd: number;
  try {
    fd = fsSync.openSync(ownerPath, lockOwnerOpenFlags());
  } catch (error) {
    const code = getErrorCode(error);
    if (isNotRegularFileError(code)) {
      logWarn('File lock owner record is not a regular file', {
        errnoCode: code,
      });
      return null;
    }
    throw error;
  }
  try {
    if (!isOwnerRecordReadable(fsSync.fstatSync(fd))) {
      return null;
    }
    const buffer = Buffer.alloc(MAX_LOCK_OWNER_BYTES);
    let length = 0;
    while (length < buffer.length) {
      const bytesRead = fsSync.readSync(
        fd,
        buffer,
        length,
        buffer.length - length,
        length
      );
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
    }
    return buffer.toString('utf8', 0, length);
  } finally {
    fsSync.closeSync(fd);
  }
}

/** The asynchronous twin of {@link readOwnerRecordSync}. */
async function readOwnerRecord(ownerPath: string): Promise<string | null> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(ownerPath, lockOwnerOpenFlags());
  } catch (error) {
    const code = getErrorCode(error);
    if (isNotRegularFileError(code)) {
      logWarn('File lock owner record is not a regular file (async read)', {
        errnoCode: code,
      });
      return null;
    }
    throw error;
  }
  try {
    if (!isOwnerRecordReadable(await handle.stat())) {
      return null;
    }
    const buffer = Buffer.alloc(MAX_LOCK_OWNER_BYTES);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
        length
      );
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
    }
    return buffer.toString('utf8', 0, length);
  } finally {
    await handle.close();
  }
}

/** The owner the record at `recordPath` holds; null when absent or unreadable. */
async function readOwnerRecordAt(
  recordPath: string
): Promise<LockOwner | null> {
  let raw: string | null;
  try {
    raw = await readOwnerRecord(recordPath);
  } catch (error) {
    if (isMissingPathError(error)) {
      return null;
    }
    throw error;
  }
  return raw === null ? null : parseLockOwner(raw);
}

function readOwnerRecordAtSync(recordPath: string): LockOwner | null {
  let raw: string | null;
  try {
    raw = readOwnerRecordSync(recordPath);
  } catch (error) {
    if (isMissingPathError(error)) {
      return null;
    }
    throw error;
  }
  return raw === null ? null : parseLockOwner(raw);
}

/** Whether `owner`, read from `claim`, is the generation that name is for. */
function isClaimOwner(claim: string, owner: LockOwner | null): boolean {
  return owner?.claimable === true && claim === getLockClaimName(owner.token);
}

/**
 * The owner a lock records: its claim's record, or, for a lock written before
 * claims, its `owner.json`. Null when the lock is absent or unreadable, or
 * when its generation was taken for removal and only the mirror is left,
 * which is also what a remover that exited midway leaves: that lock is then
 * reclaimed as an ownerless one instead of being waited on forever.
 */
export async function readFileLockOwner(
  lockPath: string
): Promise<LockOwner | null> {
  let entries: string[];
  try {
    entries = await fs.readdir(lockPath);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOENT') {
      return null;
    }
    if (code === 'ENOTDIR') {
      // A lock written as a single file by a version before lock directories.
      return await readOwnerRecordAt(lockPath);
    }
    throw error;
  }
  for (const claim of entries.filter(isLockClaimName)) {
    const owner = await readOwnerRecordAt(path.join(lockPath, claim));
    if (isClaimOwner(claim, owner)) {
      return owner;
    }
  }
  const mirror = await readOwnerRecordAt(
    path.join(lockPath, LOCK_OWNER_FILE_NAME)
  );
  return mirror?.claimable ? null : mirror;
}

/**
 * What a lock path holds, as one look finds it: the owner
 * {@link readFileLockOwner} reads, or `unreadable` for a lock with a claim
 * none of whose records reads as its generation's. Its owner may run, so
 * the look decides nothing.
 */
export function inspectFileLockSync(lockPath: string): FileLockInspection {
  let entries: string[];
  try {
    entries = fsSync.readdirSync(lockPath);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOENT') {
      return { state: 'absent' };
    }
    if (code === 'ENOTDIR') {
      const owner = readOwnerRecordAtSync(lockPath);
      return owner ? { state: 'held', owner } : { state: 'unreadable' };
    }
    throw error;
  }
  const claims = entries.filter(isLockClaimName);
  for (const claim of claims) {
    const owner = readOwnerRecordAtSync(path.join(lockPath, claim));
    if (owner && isClaimOwner(claim, owner)) {
      return { state: 'held', owner };
    }
  }
  const mirror = readOwnerRecordAtSync(
    path.join(lockPath, LOCK_OWNER_FILE_NAME)
  );
  if (mirror && !mirror.claimable) {
    return { state: 'held', owner: mirror };
  }
  return { state: claims.length > 0 ? 'unreadable' : 'absent' };
}

/** Synchronous {@link readFileLockOwner}. */
export function readFileLockOwnerSync(lockPath: string): LockOwner | null {
  const lock = inspectFileLockSync(lockPath);
  return lock.state === 'held' ? lock.owner : null;
}

/** Every process a lock record stands behind: its holder, then each dependent it recorded. */
export function fileLockOwnerProcesses(
  owner: Pick<LockOwner, 'pid' | 'identity' | 'dependents'>
): HostProcess[] {
  return [owner, ...(owner.dependents ?? [])];
}

/**
 * Whether the owner a lock records still stands behind it. A labeled
 * record's holder runs, or a dependent it recorded does, each by
 * `isHostProcessAlive`; any other record's pid is held by a process.
 */
export function isFileLockOwnerAlive(
  owner: Pick<LockOwner, 'pid' | 'identity' | 'dependents' | 'label'>
): boolean {
  return owner.label === undefined
    ? isProcessAlive(owner.pid)
    : fileLockOwnerProcesses(owner).some(isHostProcessAlive);
}

/** Whether two owner records identify the same lock acquisition. */
function isSameLockOwner(a: LockOwner | null, b: LockOwner | null): boolean {
  return a?.token === b?.token && a?.pid === b?.pid;
}

/**
 * Milliseconds since `stats` was last modified. Date.now() is whole
 * milliseconds while fine-grained file timestamps keep the fraction, so the
 * raw difference reads a just-written lock as -0.x ms old, which staleMs 0
 * would refuse to reclaim. A lock dated in the future (a clock stepped back,
 * a restored copy) counts its distance from now, or it would never go stale.
 */
function lockAgeMs(stats: Stats): number {
  return Math.abs(Date.now() - Math.floor(stats.mtimeMs));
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
    (stats !== null && lockAgeMs(stats) >= staleMs) ||
    (owner !== null && !isFileLockOwnerAlive(owner))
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
  const isStale = lockAgeMs(stats) >= options.staleMs;
  const ownerIsDead = owner !== null && !isFileLockOwnerAlive(owner);
  const isReclaimableStale =
    isStale && (owner === null || options.reclaimStaleWhileAlive);
  return isReclaimableStale || ownerIsDead;
}

/** Lock options with every timing field defaulted; `signal` stays optional. */
type ResolvedFileLockOptions = Required<
  Omit<FileLockOptions, 'signal' | 'refuseBlocked' | 'label'>
> &
  Pick<FileLockOptions, 'signal' | 'label'>;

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
    ...(options.label !== undefined && { label: options.label }),
  };
}

function isLockContentionError(error: unknown): boolean {
  const code = getErrorCode(error) ?? '';
  return (
    ['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'].includes(code) ||
    (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(code))
  );
}

/** Publish a complete candidate; false when another entry holds `target`. */
async function renameUnlessOccupied(
  candidatePath: string,
  target: string,
  token: string,
  rename: PublishingRename
): Promise<boolean> {
  try {
    // The claim named by this attempt's token proves that this attempt
    // published the directory at `target`. That is asked before the EEXIST
    // and ENOTEMPTY contention handling below, because a retransmitted rename
    // can report the directory it already created.
    await renameOrConfirm(
      candidatePath,
      target,
      async () => !(await isGone(getLockClaimPath(target, token))),
      rename
    );
    return true;
  } catch (error) {
    if (isLockContentionError(error)) {
      return false;
    }
    throw error;
  }
}

function renameUnlessOccupiedSync(
  candidatePath: string,
  target: string,
  token: string,
  rename: PublishingRename
): boolean {
  try {
    renameOrConfirmSync(
      candidatePath,
      target,
      () => !isGoneSync(getLockClaimPath(target, token)),
      rename
    );
    return true;
  } catch (error) {
    if (isLockContentionError(error)) {
      return false;
    }
    throw error;
  }
}

async function statOrNull(filePath: string): Promise<Stats | null> {
  try {
    return await fs.stat(filePath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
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

async function pathExists(filePath: string): Promise<boolean> {
  return (await statOrNull(filePath)) !== null;
}

function pathExistsSync(filePath: string): boolean {
  return statSyncOrNull(filePath) !== null;
}

/**
 * Another party's lock or reclaim guard as one look finds it: its owner,
 * then its stat, the order {@link tryReclaimLock} relies on. Null when the
 * look itself is refused: Windows reports EPERM/EACCES for a directory, or a
 * record in it, that its owner is removing. As in `tryReclaimLock`, that is
 * contention to wait out, not a failure of the caller's write.
 */
function inspectLockSync(
  lockPath: string
): { owner: LockOwner | null; stats: Stats | null } | null {
  try {
    return {
      owner: readFileLockOwnerSync(lockPath),
      stats: statSyncOrNull(lockPath),
    };
  } catch (error) {
    if (isLockContentionError(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Create the directory one acquisition attempt renames into place, complete
 * with its claim and the `owner.json` mirror older versions read. Null, with
 * nothing left behind, when the caller's lifetime ended during the mkdir.
 */
async function createLockCandidate(
  lockPath: string,
  token: string,
  signal?: AbortSignal,
  label?: string
): Promise<string | null> {
  const candidatePath = getLockCandidatePath(lockPath, token);
  await fs.mkdir(candidatePath, { mode: 0o700 });
  let created = false;
  try {
    if (signal?.aborted) {
      return null;
    }
    const owner = buildLockOwnerPayload(token, label);
    for (const record of [
      getLockClaimPath(candidatePath, token),
      path.join(candidatePath, LOCK_OWNER_FILE_NAME),
    ]) {
      await fs.writeFile(record, owner, { flag: 'wx', mode: 0o600 });
    }
    created = true;
    return candidatePath;
  } finally {
    if (!created) {
      await fs.rm(candidatePath, { recursive: true, force: true });
    }
  }
}

function createLockCandidateSync(
  lockPath: string,
  token: string,
  label?: string
): string {
  const candidatePath = getLockCandidatePath(lockPath, token);
  fsSync.mkdirSync(candidatePath, { mode: 0o700 });
  try {
    const owner = buildLockOwnerPayload(token, label);
    for (const record of [
      getLockClaimPath(candidatePath, token),
      path.join(candidatePath, LOCK_OWNER_FILE_NAME),
    ]) {
      fsSync.writeFileSync(record, owner, { flag: 'wx', mode: 0o600 });
    }
  } catch (error) {
    fsSync.rmSync(candidatePath, { recursive: true, force: true });
    throw error;
  }
  return candidatePath;
}

/**
 * Windows refuses to delete a file that a handle without delete sharing holds
 * (antivirus scans the lock), and keeps a deleted file's name in its
 * directory until the last handle on it closes, so rmdir of an emptied lock
 * reports ENOTEMPTY while a waiter is still reading the owner record. Both
 * are brief, so removal retries them rather than stranding the lock.
 */
function isWindowsOpenHandleRefusal(error: unknown): boolean {
  return (
    isWindowsSharingViolation(error) ||
    (process.platform === 'win32' && getErrorCode(error) === 'ENOTEMPTY')
  );
}

/** Run `remove`; false when `signal` ended the caller's lifetime first. */
async function removeRetryingOpenHandles(
  remove: () => Promise<void>,
  signal?: AbortSignal
): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted) {
      return false;
    }
    try {
      await remove();
      return true;
    } catch (error) {
      const delayMs = REMOVAL_RETRY_DELAYS_MS[attempt];
      if (delayMs !== undefined && isWindowsOpenHandleRefusal(error)) {
        await sleep(delayMs, signal);
        continue;
      }
      throw error;
    }
  }
}

function removeRetryingOpenHandlesSync(remove: () => void): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      remove();
      return;
    } catch (error) {
      const delayMs = REMOVAL_RETRY_DELAYS_MS[attempt];
      if (delayMs !== undefined && isWindowsOpenHandleRefusal(error)) {
        sleepSync(delayMs);
        continue;
      }
      throw error;
    }
  }
}

/**
 * Take the lock generation `token` names for removal by unlinking its claim.
 * False when the claim is not there: another party took it first, or the
 * lock path now holds a different generation. Nothing at the path has been
 * touched then. Once this returns true the generation is released; what is
 * left of its directory reads as ownerless.
 */
async function claimLock(
  lockPath: string,
  token: string,
  signal?: AbortSignal
): Promise<boolean> {
  try {
    return await removeRetryingOpenHandles(
      () => fs.unlink(getLockClaimPath(lockPath, token)),
      signal
    );
  } catch (error) {
    if (isMissingPathError(error)) {
      return false;
    }
    throw error;
  }
}

function claimLockSync(lockPath: string, token: string): boolean {
  try {
    removeRetryingOpenHandlesSync(() => {
      fsSync.unlinkSync(getLockClaimPath(lockPath, token));
    });
    return true;
  } catch (error) {
    if (isMissingPathError(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * Remove only an empty directory: a successor, whose directory always holds
 * its claim, cannot be removed this way. Windows also reports ENOENT for an
 * existing file, so absence is checked rather than inferred from rmdir's
 * errno.
 */
async function removeEmptyLockDirectory(
  lockPath: string,
  signal?: AbortSignal
): Promise<LockReclaimOutcome> {
  try {
    return (await removeRetryingOpenHandles(() => fs.rmdir(lockPath), signal))
      ? 'removed'
      : 'blocked';
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return (await pathExists(lockPath)) ? 'blocked' : 'absent';
    }
    if (isLockContentionError(error) || isWindowsOpenHandleRefusal(error)) {
      return 'blocked';
    }
    throw error;
  }
}

function removeEmptyLockDirectorySync(lockPath: string): LockReclaimOutcome {
  try {
    removeRetryingOpenHandlesSync(() => {
      fsSync.rmdirSync(lockPath);
    });
    return 'removed';
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return pathExistsSync(lockPath) ? 'blocked' : 'absent';
    }
    if (isLockContentionError(error) || isWindowsOpenHandleRefusal(error)) {
      return 'blocked';
    }
    throw error;
  }
}

/**
 * Remove a lock directory that holds no claim: one whose claim the caller
 * took, or one the caller judged, under the reclaim guard, to have none. The
 * owner record goes first; the directory is then empty and only rmdir
 * removes it, so a successor that renamed itself onto the emptied path keeps
 * its lock. Should the path name a successor by the time `owner.json` is
 * removed, only that successor's mirror goes: its claim still holds it. (The
 * owner path is removed recursively because a foreign party can put a
 * directory there.)
 *
 * `signal` is passed only while the directory is still foreign state; once
 * the caller has taken the generation through its claim, the rest drains.
 */
async function removeLockDirectory(
  lockPath: string,
  signal?: AbortSignal
): Promise<LockReclaimOutcome> {
  const removedOwner = await removeRetryingOpenHandles(
    () =>
      fs.rm(path.join(lockPath, LOCK_OWNER_FILE_NAME), {
        recursive: true,
        force: true,
      }),
    signal
  );
  return removedOwner
    ? await removeEmptyLockDirectory(lockPath, signal)
    : 'blocked';
}

function removeLockDirectorySync(lockPath: string): LockReclaimOutcome {
  removeRetryingOpenHandlesSync(() => {
    fsSync.rmSync(path.join(lockPath, LOCK_OWNER_FILE_NAME), {
      recursive: true,
      force: true,
    });
  });
  return removeEmptyLockDirectorySync(lockPath);
}

/**
 * Remove a lock directory judged ownerless. A claim that records its own
 * generation means a successor replaced that directory, so nothing is
 * touched. Any other claim (a record torn by a crash, or foreign) is unique
 * to the directory that was judged, so unlinking that listed name takes
 * exactly it.
 */
async function removeOwnerlessLockDirectory(
  lockPath: string,
  signal?: AbortSignal
): Promise<LockReclaimOutcome> {
  let entries: string[];
  try {
    entries = await fs.readdir(lockPath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return 'absent';
    }
    throw error;
  }
  for (const claim of entries.filter(isLockClaimName)) {
    const claimPath = path.join(lockPath, claim);
    if (isClaimOwner(claim, await readOwnerRecordAt(claimPath))) {
      return 'blocked';
    }
    try {
      if (
        !(await removeRetryingOpenHandles(() => fs.unlink(claimPath), signal))
      ) {
        return 'blocked';
      }
    } catch (error) {
      if (isMissingPathError(error)) {
        return 'blocked';
      }
      throw error;
    }
  }
  return await removeLockDirectory(lockPath, signal);
}

function removeOwnerlessLockDirectorySync(
  lockPath: string
): LockReclaimOutcome {
  let entries: string[];
  try {
    entries = fsSync.readdirSync(lockPath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return 'absent';
    }
    throw error;
  }
  for (const claim of entries.filter(isLockClaimName)) {
    const claimPath = path.join(lockPath, claim);
    if (isClaimOwner(claim, readOwnerRecordAtSync(claimPath))) {
      return 'blocked';
    }
    try {
      removeRetryingOpenHandlesSync(() => {
        fsSync.unlinkSync(claimPath);
      });
    } catch (error) {
      if (isMissingPathError(error)) {
        return 'blocked';
      }
      throw error;
    }
  }
  return removeLockDirectorySync(lockPath);
}

/** A lock written as a single file by a version before lock directories. */
async function removeLockFile(
  lockPath: string,
  signal?: AbortSignal
): Promise<LockReclaimOutcome> {
  try {
    return (await removeRetryingOpenHandles(() => fs.unlink(lockPath), signal))
      ? 'removed'
      : 'blocked';
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return 'absent';
    }
    throw error;
  }
}

function removeLockFileSync(lockPath: string): LockReclaimOutcome {
  try {
    removeRetryingOpenHandlesSync(() => {
      fsSync.unlinkSync(lockPath);
    });
    return 'removed';
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return 'absent';
    }
    throw error;
  }
}

/**
 * Remove a lock or reclaim guard the caller has judged reclaimable and has
 * just re-read as `stats` and `owner`. A generation with a claim is removed
 * only through it, so whatever happened at the path since the check (its
 * holder released, a successor acquired) the caller cannot remove anything
 * but the generation it judged. A record written before claims has none to
 * take, so that generation is removed by path; even then rmdir leaves any
 * successor that holds a claim in place.
 *
 * Every step that removes foreign state stops once `signal` ends the
 * caller's lifetime; only a generation already taken through its claim is
 * removed to the end.
 */
async function removeReclaimedLock(
  lockPath: string,
  stats: Stats,
  owner: LockOwner | null,
  signal?: AbortSignal
): Promise<LockReclaimOutcome> {
  if (!stats.isDirectory()) {
    return await removeLockFile(lockPath, signal);
  }
  if (owner === null) {
    return await removeOwnerlessLockDirectory(lockPath, signal);
  }
  if (!owner.claimable) {
    return await removeLockDirectory(lockPath, signal);
  }
  return (await claimLock(lockPath, owner.token, signal))
    ? await removeLockDirectory(lockPath)
    : 'blocked';
}

function removeReclaimedLockSync(
  lockPath: string,
  stats: Stats,
  owner: LockOwner | null
): LockReclaimOutcome {
  if (!stats.isDirectory()) {
    return removeLockFileSync(lockPath);
  }
  if (owner === null) {
    return removeOwnerlessLockDirectorySync(lockPath);
  }
  if (!owner.claimable) {
    return removeLockDirectorySync(lockPath);
  }
  return claimLockSync(lockPath, owner.token)
    ? removeLockDirectorySync(lockPath)
    : 'blocked';
}

/** Release the generation `token` acquired; a no-op once it is not held. */
export async function releaseFileLock(
  lockPath: string,
  token: string
): Promise<void> {
  if (await claimLock(lockPath, token)) {
    await removeLockDirectory(lockPath);
  }
}

export function releaseFileLockSync(lockPath: string, token: string): void {
  if (claimLockSync(lockPath, token)) {
    removeLockDirectorySync(lockPath);
  }
}

/**
 * Replace the dependents the holder of the generation `token` records
 * beside its identity. Written to its claim record, then the `owner.json`
 * mirror. Each is written beside the lock and renamed into it, so a reader
 * finds the old record or the new one, and a writer that exits midway
 * leaves nothing inside the lock directory to keep it from being removed.
 * Resolves once both renames have landed. The caller holds the generation
 * for the whole call: a release that overlaps it could leave a record in a
 * successor's directory.
 */
export async function setFileLockRecord(
  lockPath: string,
  token: string,
  dependents: readonly HostProcess[]
): Promise<void> {
  const claimPath = getLockClaimPath(lockPath, token);
  const owner = await readOwnerRecordAt(claimPath);
  if (owner?.token !== token) {
    throw new MetaError('File lock is not held', {
      reason: 'file_lock_lost',
      path: lockPath,
    });
  }
  const { dependents: _dependents, ...holder } = owner;
  const payload = JSON.stringify(
    LockOwnerSchema.parse({
      ...holder,
      ...(dependents.length > 0 && { dependents }),
    })
  );
  for (const record of [claimPath, path.join(lockPath, LOCK_OWNER_FILE_NAME)]) {
    const staged = getLockCandidatePath(lockPath, randomUUID());
    try {
      await fs.writeFile(staged, payload, { flag: 'wx', mode: 0o600 });
      await removeRetryingOpenHandles(() => fs.rename(staged, record));
    } catch (error) {
      await fs.rm(staged, { force: true });
      throw error;
    }
  }
}

/**
 * Take the reclaim guard by renaming a complete candidate onto its path, so
 * the guard never exists half-written, and clear a guard its owner abandoned.
 * Null when the guard is held, or the caller's lifetime ended.
 */
async function acquireReclaimGuard(
  lockPath: string,
  staleMs: number,
  signal?: AbortSignal
): Promise<string | null> {
  const guardPath = `${lockPath}${RECLAIM_GUARD_SUFFIX}`;
  // Nothing is owned here, so "the guard was not taken" is the whole exit;
  // the acquisition loop performs the abandonment.
  if (signal?.aborted) {
    return null;
  }
  const token = randomUUID();
  const candidatePath = await createLockCandidate(guardPath, token, signal);
  if (candidatePath === null) {
    return null;
  }
  try {
    while (true) {
      if (signal?.aborted) {
        return null;
      }
      if (
        await renameUnlessOccupied(
          candidatePath,
          guardPath,
          token,
          PublishingRename.ReclaimGuard
        )
      ) {
        return token;
      }
      // Every step below reads another party's state across an await, so
      // the lifetime is re-checked before each one.
      if (signal?.aborted) {
        return null;
      }
      const stats = await fs.stat(guardPath).catch(() => null);
      if (signal?.aborted) {
        return null;
      }
      const owner = await readFileLockOwner(guardPath);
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
      const currentOwner = await readFileLockOwner(guardPath);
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
      if (
        currentStats !== null &&
        (await removeReclaimedLock(
          guardPath,
          currentStats,
          currentOwner,
          signal
        )) === 'blocked'
      ) {
        return null;
      }
    }
  } finally {
    // Already gone after the winning rename; otherwise this caller's own.
    await fs.rm(candidatePath, { recursive: true, force: true });
  }
}

function acquireReclaimGuardSync(
  lockPath: string,
  staleMs: number
): string | null {
  const guardPath = `${lockPath}${RECLAIM_GUARD_SUFFIX}`;
  const token = randomUUID();
  const candidatePath = createLockCandidateSync(guardPath, token);
  try {
    while (true) {
      if (
        renameUnlessOccupiedSync(
          candidatePath,
          guardPath,
          token,
          PublishingRename.ReclaimGuard
        )
      ) {
        return token;
      }
      const seen = inspectLockSync(guardPath);
      if (!seen || !isGuardReclaimable(seen.stats, seen.owner, staleMs)) {
        return null;
      }
      const current = inspectLockSync(guardPath);
      if (
        !current ||
        !isGuardReclaimable(current.stats, current.owner, staleMs) ||
        !isSameLockOwner(seen.owner, current.owner)
      ) {
        return null;
      }
      if (
        current.stats !== null &&
        removeReclaimedLockSync(guardPath, current.stats, current.owner) ===
          'blocked'
      ) {
        return null;
      }
    }
  } finally {
    fsSync.rmSync(candidatePath, { recursive: true, force: true });
  }
}

/** Whether two stats describe the same directory entry, not just its path. */
function isSameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Remove the lock when its owner is dead or it has outlived the staleness
 * window. Only a removed lock permits an immediate acquire retry.
 *
 * Deletion is authorized only by a snapshot taken under the reclaim guard:
 * the owner is read, then the directory is statted, and the stat must name
 * the directory the unguarded check saw. A release's claim unlink refreshes
 * the directory's mtime, so an ownerless reading is aged from that unlink,
 * never from a timestamp taken before it. The unguarded check is only a
 * filter that keeps a live lock from taking the guard. A holder that lands
 * at the path after the snapshot keeps its lock because an empty directory
 * is removed only by rmdir and a claimed generation only through its claim
 * (see {@link removeReclaimedLock}).
 */
async function tryReclaimLock(
  lockPath: string,
  options: ReclaimOptions,
  logReclaim = true
): Promise<LockReclaimOutcome> {
  // Reclamation deletes a lock directory belonging to another party, which an
  // expired caller must not do on its behalf, so every awaited boundary below
  // re-checks and reports "blocked". Returning rather than
  // throwing leaves abandonment with the acquisition loop that owns the
  // candidate resources.
  let owner: LockOwner | null;
  try {
    owner = await readFileLockOwner(lockPath);
  } catch (error) {
    // Windows can report EPERM/EACCES while another waiter observes the lock
    // directory at the same time its owner removes it. Treat that as
    // contention and retry acquisition instead of failing the write.
    if (isLockContentionError(error)) {
      return 'blocked';
    }
    throw error;
  }
  if (options.signal?.aborted) {
    return 'blocked';
  }

  const stats = await statOrNull(lockPath);
  if (options.signal?.aborted) {
    return 'blocked';
  }
  if (!stats) {
    return 'absent';
  }
  if (!isLockReclaimable(stats, owner, options)) {
    return 'blocked';
  }

  const guardToken = await acquireReclaimGuard(
    lockPath,
    options.staleMs,
    options.signal
  );
  if (!guardToken) {
    return 'blocked';
  }

  // From here the guard is owned, so every exit runs the `finally` that
  // releases it -- including the abort exits below.
  try {
    if (options.signal?.aborted) {
      return 'blocked';
    }
    if (owner === null) {
      const outcome = await removeEmptyLockDirectory(lockPath, options.signal);
      if (outcome !== 'blocked') return outcome;
    }
    if (options.signal?.aborted) {
      return 'blocked';
    }
    let currentOwner: LockOwner | null;
    try {
      currentOwner = await readFileLockOwner(lockPath);
    } catch (error) {
      if (isLockContentionError(error)) {
        return 'blocked';
      }
      throw error;
    }
    if (options.signal?.aborted) {
      return 'blocked';
    }
    const currentStats = await statOrNull(lockPath);
    // Last boundary before the destructive step: the stat above was awaited,
    // so the lifetime can have ended since it started.
    if (options.signal?.aborted) {
      return 'blocked';
    }
    if (!currentStats) {
      return 'absent';
    }
    if (
      !isSameFile(stats, currentStats) ||
      !isSameLockOwner(owner, currentOwner) ||
      !isLockReclaimable(currentStats, currentOwner, options)
    ) {
      return 'blocked';
    }
    if (logReclaim) {
      logWarn('Removing stale file lock', { path: lockPath });
    }
    return await removeReclaimedLock(
      lockPath,
      currentStats,
      currentOwner,
      options.signal
    );
  } finally {
    await releaseFileLock(`${lockPath}${RECLAIM_GUARD_SUFFIX}`, guardToken);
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
  return (
    (await tryReclaimLock(lockPath, resolveOptions(options), false)) !==
    'blocked'
  );
}

function tryReclaimLockSync(
  lockPath: string,
  options: Pick<Required<FileLockOptions>, 'staleMs' | 'reclaimStaleWhileAlive'>
): LockReclaimOutcome {
  // Judged as in `tryReclaimLock`: only the guarded snapshot authorizes
  // deletion.
  const seen = inspectLockSync(lockPath);
  if (!seen) {
    return 'blocked';
  }
  const { owner, stats } = seen;
  if (!stats) {
    return 'absent';
  }
  if (!isLockReclaimable(stats, owner, options)) {
    return 'blocked';
  }

  const guardToken = acquireReclaimGuardSync(lockPath, options.staleMs);
  if (!guardToken) {
    return 'blocked';
  }

  try {
    if (owner === null) {
      const outcome = removeEmptyLockDirectorySync(lockPath);
      if (outcome !== 'blocked') return outcome;
    }
    const current = inspectLockSync(lockPath);
    if (!current) {
      return 'blocked';
    }
    if (!current.stats) {
      return 'absent';
    }
    if (
      !isSameFile(stats, current.stats) ||
      !isSameLockOwner(owner, current.owner) ||
      !isLockReclaimable(current.stats, current.owner, options)
    ) {
      return 'blocked';
    }

    logWarn('Removing stale file lock synchronously', { path: lockPath });
    return removeReclaimedLockSync(lockPath, current.stats, current.owner);
  } finally {
    releaseFileLockSync(`${lockPath}${RECLAIM_GUARD_SUFFIX}`, guardToken);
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
  await sleep(Math.min(options.pollMs, remainingMs), options.signal);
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
  const startedAt = Date.now();
  const deadline = startedAt + resolvedOptions.waitMs;
  const blockedDeadline = options?.refuseBlocked ? startedAt : deadline;
  const token = randomUUID();

  // Acquisition spans several awaited filesystem operations. A caller whose
  // lifetime ended during one of them must not initiate the next one merely
  // to have its callback rejected afterwards; removing this caller's own
  // candidate is the only action still permitted, and no other party's state
  // is touched. Each checkpoint tests the signal inline and awaits only on the
  // aborted branch: awaiting on the live path would yield, letting an abort
  // land after the check but before the next operation starts.
  const { signal } = resolvedOptions;
  const candidatePath = await createLockCandidate(
    lockPath,
    token,
    signal,
    resolvedOptions.label
  );
  if (candidatePath === null) {
    throw new FileLockAbortedError(lockPath);
  }
  const abandon = async (): Promise<never> => {
    await fs.rm(candidatePath, { recursive: true, force: true });
    throw new FileLockAbortedError(lockPath);
  };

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
          await releaseFileLock(guardPath, guardToken);
        } finally {
          if (signal?.aborted) {
            await abandon();
          }
        }
        continue;
      }
      await waitBeforeRetry(
        lockPath,
        candidatePath,
        blockedDeadline,
        resolvedOptions
      );
      continue;
    } else {
      let published: boolean;
      try {
        published = await renameUnlessOccupied(
          candidatePath,
          lockPath,
          token,
          PublishingRename.LockAcquire
        );
      } catch (error) {
        await fs.rm(candidatePath, { recursive: true, force: true });
        throw error;
      }
      if (published) {
        return token;
      }
      // The rename that just failed was awaited, so re-check before starting
      // a reclaim: it inspects and may delete another party's lock, which is
      // not work this caller may begin after its lifetime ended.
      if (signal?.aborted) {
        await abandon();
      }
      const reclaimed = await tryReclaimLock(lockPath, resolvedOptions);
      // Reclamation is itself a sequence of awaits and can stop partway for
      // the same reason, so the abandonment happens here, where the candidate
      // is owned and can be cleaned up.
      if (signal?.aborted) {
        await abandon();
      }
      if (reclaimed === 'removed') {
        continue;
      }

      await waitBeforeRetry(
        lockPath,
        candidatePath,
        reclaimed === 'absent' ? deadline : blockedDeadline,
        resolvedOptions
      );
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
  const candidatePath = createLockCandidateSync(
    lockPath,
    token,
    resolvedOptions.label
  );
  const guardPath = `${lockPath}${RECLAIM_GUARD_SUFFIX}`;

  try {
    while (true) {
      if (pathExistsSync(guardPath)) {
        const guardToken = acquireReclaimGuardSync(
          lockPath,
          resolvedOptions.staleMs
        );
        if (guardToken) {
          releaseFileLockSync(guardPath, guardToken);
          continue;
        }
      } else if (
        renameUnlessOccupiedSync(
          candidatePath,
          lockPath,
          token,
          PublishingRename.LockAcquire
        )
      ) {
        return token;
      } else if (tryReclaimLockSync(lockPath, resolvedOptions) === 'removed') {
        continue;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw createLockTimeoutError(lockPath);
      }
      sleepSync(Math.min(resolvedOptions.pollMs, remainingMs));
    }
  } catch (error) {
    // Nothing throws after the winning rename, so the candidate is still
    // this caller's own on every path here.
    fsSync.rmSync(candidatePath, { recursive: true, force: true });
    throw error;
  }
}

/** A lock this process acquired, with the token that proves it. */
interface OwnedFileLock {
  lockPath: string;
  token: string;
}

function heldFileLocks(owned: readonly OwnedFileLock[]): HeldFileLock {
  return {
    assertHeld: () => {
      for (const { lockPath, token } of owned) {
        if (!fsSync.existsSync(getLockClaimPath(lockPath, token))) {
          // No caller tells this apart from another storage failure by class;
          // the reason stays in the metadata for the log and the tests.
          throw new MetaError('File lock was reclaimed while held', {
            reason: 'file_lock_lost',
            path: lockPath,
          });
        }
      }
    },
  };
}

/**
 * Gives each owned lock one release attempt and logs each failure with its
 * lock's path. Returns the first failure: its caller decides whether a
 * release that failed is the error to throw.
 */
function releaseFileLocksSync(
  owned: readonly OwnedFileLock[]
): { error: unknown } | undefined {
  // A lock this live process still owns is never reclaimed, so one failed
  // release must not keep the others from being attempted.
  let failure: { error: unknown } | undefined;
  for (const { lockPath, token } of [...owned].reverse()) {
    try {
      releaseFileLockSync(lockPath, token);
    } catch (error) {
      logWarn('File lock release failed', { path: lockPath, cause: error });
      failure ??= { error };
    }
  }
  return failure;
}

/**
 * Mutual exclusion for short read-modify-write critical sections.
 *
 * The lock is a directory renamed into place whole, holding its owner's
 * claim; it is intended for writers only -- readers must never take it.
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
    try {
      await releaseFileLock(lockPath, ownerToken);
    } catch (error) {
      logWarn('File lock release failed (async release)', {
        path: lockPath,
        cause: error,
      });
    }
  }
}

/**
 * Waits for the locks asynchronously, then runs `fn` synchronously while
 * holding every one of them. Unlike {@link withFileLockSync}, this path
 * yields between attempts, so `options.signal` can end the wait. Each
 * attempt takes the locks in the order given without waiting for any; when
 * one is held elsewhere, the attempt releases those it took before pausing,
 * so nothing is waited for while a lock is held and `fn` starts only once
 * all of them are. `fn` receives the held locks so it can `assertHeld()`
 * before an irreversible step (see {@link HeldFileLock}).
 */
export async function withFileLockSyncSection<T>(
  lockPaths: string | readonly [string, ...string[]],
  fn: (lock: HeldFileLock) => T,
  options?: FileLockSectionOptions
): Promise<T> {
  const paths = typeof lockPaths === 'string' ? [lockPaths] : lockPaths;
  const { signal, ...syncOptions } = resolveOptions(options);
  const deadline = Date.now() + syncOptions.waitMs;
  for (;;) {
    // Each attempt below is fully synchronous, so this is the only point
    // where an abort raised since the previous attempt can be observed.
    if (signal?.aborted) {
      throw new FileLockAbortedError(paths[0]);
    }
    const owned: OwnedFileLock[] = [];
    try {
      // Never yield while holding these locks: a same-process synchronous
      // writer would block the event loop needed to resume and release them.
      for (const lockPath of paths) {
        const token = acquireFileLockSync(lockPath, {
          ...syncOptions,
          waitMs: 0,
        });
        owned.push({ lockPath, token });
      }
    } catch (error) {
      // No section ran, so a failed release is thrown rather than retried
      // past: a claim it left held is this process's own, and no retry here
      // can take it.
      const failure = releaseFileLocksSync(owned);
      if (failure) {
        throw failure.error;
      }
      const remainingMs = deadline - Date.now();
      if (error instanceof FileLockTimeoutError && remainingMs > 0) {
        await sleep(Math.min(syncOptions.pollMs, remainingMs), signal);
        continue;
      }
      throw error;
    }
    try {
      return fn(heldFileLocks(owned));
    } finally {
      // The caller's outcome is what `fn` did; a failed release is only logged.
      releaseFileLocksSync(owned);
    }
  }
}

/** Like {@link withFileLockSyncSection}, but also waits synchronously. */
export function withFileLockSync<T>(
  lockPath: string,
  fn: (lock: HeldFileLock) => T,
  options?: SyncFileLockOptions
): T {
  const owned = [{ lockPath, token: acquireFileLockSync(lockPath, options) }];
  try {
    return fn(heldFileLocks(owned));
  } finally {
    // The caller's outcome is what `fn` did; a failed release is only logged.
    releaseFileLocksSync(owned);
  }
}
