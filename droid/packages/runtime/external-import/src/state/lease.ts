import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import {
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname } from 'node:path';

import { logWarn } from '@factory/logging';
import { getErrorCode, isDiskFullErrno } from '@factory/utils/errors/errorCode';

import {
  FileLockTimeoutError,
  withFileLock,
  withFileLockSync,
} from '../../../file-lock/src';
import { isProcessAlive } from '../../../host/src/hostProcess';
import {
  LEASE_DURATION_MS,
  STATE_FILE_VERSION,
  UNREADABLE_LEASE_SUFFIX,
} from './constants';
import { StateUnwritableCause } from './enums';
import { StateUnwritable } from './errors';
import { leasePath } from './paths';
import { LeaseFileSchema, VersionedFileSchema } from './schema';

import type { ImporterHost } from '../types';
import type {
  LeaseClaim,
  LeaseClaimResult,
  LeaseFile,
  LeaseRead,
  LeaseSelf,
} from './types';

// The lease has no backup: a backup restored after a release would bring a
// released lease back.

/**
 * The lease the text holds, a newer Factory's, or undefined when it holds
 * none this build can read. Every write is a rename of a complete file, so
 * such text is damage or a newer writer's, and may still name a live holder.
 */
function parseLease(
  text: string
): Extract<LeaseRead, { kind: 'lease' | 'newer' }> | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    logWarn('[ExternalImport] External import lease is not JSON', {
      reason: 'lease_unparseable',
      code: getErrorCode(error) ?? 'invalid-json',
    });
    return undefined;
  }
  const versioned = VersionedFileSchema.safeParse(data);
  if (versioned.success && versioned.data.version > STATE_FILE_VERSION) {
    return { kind: 'newer' };
  }
  const parsed = LeaseFileSchema.safeParse(data);
  return parsed.success ? { kind: 'lease', lease: parsed.data } : undefined;
}

async function readLeaseAt(path: string): Promise<LeaseRead> {
  try {
    const read = parseLease(await readFile(path, 'utf8'));
    if (read) return read;
    return { kind: 'unreadable', mtimeMs: (await stat(path)).mtimeMs };
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return { kind: 'absent' };
    if (error instanceof StateUnwritable) throw error;
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      cause: error,
    });
  }
}

/** The lease on disk if it can be read; for a release, which leaves any other bytes. */
function readLeaseAtSync(path: string): LeaseFile | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      cause: error,
    });
  }
  const read = parseLease(text);
  return read?.kind === 'lease' ? read.lease : undefined;
}

/** The lease a read found, or undefined for none or one that cannot be read. */
function leaseOf(read: LeaseRead): LeaseFile | undefined {
  return read.kind === 'lease' ? read.lease : undefined;
}

/**
 * Moves lease bytes that cannot be read, and that no holder rewrote for a
 * lease duration, aside under a name of their own, so that a claim can take
 * the lease without losing them.
 */
async function moveUnreadableLeaseAside(
  path: string,
  nowMs: number
): Promise<void> {
  const aside = `${path}${UNREADABLE_LEASE_SUFFIX}.${nowMs.toString(36)}-${randomUUID()}`;
  try {
    await rename(path, aside);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return;
    throw new StateUnwritable(StateUnwritableCause.WriteFailed, {
      cause: error,
    });
  }
  logWarn('[ExternalImport] Moved aside an import lease that cannot be read', {
    reason: 'lease_unreadable',
  });
}

async function writeLeaseAt(path: string, lease: LeaseFile): Promise<void> {
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(tempPath, JSON.stringify(lease), { mode: 0o600 });
    await rename(tempPath, path);
  } catch (error) {
    await unlink(tempPath).catch((cleanupError: unknown) => {
      if (getErrorCode(cleanupError) !== 'ENOENT') {
        logWarn('External import lease temporary file was not removed', {
          code: getErrorCode(cleanupError) ?? 'unknown',
        });
      }
    });
    throw new StateUnwritable(
      isDiskFullErrno(error)
        ? StateUnwritableCause.DiskFull
        : StateUnwritableCause.WriteFailed,
      { cause: error }
    );
  }
}

/** Runs `fn` with the lease's file lock held: read, check and write in one section. */
async function underLeaseLock<T>(
  host: ImporterHost,
  fn: (path: string) => Promise<T>
): Promise<T> {
  const path = leasePath(host);
  try {
    return await withFileLock(`${path}.lock`, async () => await fn(path));
  } catch (error) {
    if (!(error instanceof FileLockTimeoutError)) throw error;
    throw new StateUnwritable(StateUnwritableCause.LockTimeout, {
      cause: error,
    });
  }
}

/** Whether `current` is still the lease `mine` names: same run, process and computer. */
function isSameHolder(current: LeaseFile, mine: LeaseFile): boolean {
  return (
    current.importId === mine.importId &&
    current.pid === mine.pid &&
    current.hostId === mine.hostId &&
    current.hostname === mine.hostname
  );
}

/** This process, as a lease names it. */
export function currentLeaseSelf(hostId: string): LeaseSelf {
  return { pid: process.pid, hostId, hostname: hostname() };
}

/**
 * Whether a lease stops `self` from claiming. It is held while `untilMs` is
 * in the future and it names another computer (by host id or host name),
 * this process, or a process of this computer that still runs. A lease of
 * this computer whose process is gone is free at once, whatever its age.
 */
export function isLeaseHeld(
  lease: LeaseFile,
  self: LeaseSelf,
  nowMs: number,
  isAlive: (pid: number) => boolean = isProcessAlive
): boolean {
  if (lease.untilMs <= nowMs) return false;
  if (lease.hostId !== self.hostId || lease.hostname !== self.hostname) {
    return true;
  }
  return lease.pid === self.pid || isAlive(lease.pid);
}

/**
 * What the lease file holds, read without the lock (writes are atomic
 * renames). Bytes that are not a lease are reported with when they were
 * written, for `isLeaseUnknown`.
 */
export async function inspectLease(host: ImporterHost): Promise<LeaseRead> {
  return await readLeaseAt(leasePath(host));
}

/** The lease on disk, or undefined when there is none or it cannot be read. */
export async function readLease(
  host: ImporterHost
): Promise<LeaseFile | undefined> {
  return leaseOf(await inspectLease(host));
}

/**
 * Whether the lease file holds bytes that cannot be read and that a holder
 * may have written within the last lease duration (a holder rewrites the
 * lease at least that often), or a newer Factory's lease of any age, whose
 * rules for how long it is held this build cannot know: no one can tell
 * who holds the lease, so nothing that needs the lease free may act.
 */
export function isLeaseUnknown(read: LeaseRead, nowMs: number): boolean {
  if (read.kind === 'newer') return true;
  return read.kind === 'unreadable' && nowMs - read.mtimeMs < LEASE_DURATION_MS;
}

/**
 * Claims the lease for one run. Any held lease is returned as the holder,
 * one of the same run and process included: two callers in one process (two
 * removals of one run) must not share it, and a holder keeps its lease with
 * `renewLease`. Lease bytes that cannot be read refuse the claim with no
 * holder while they are younger than a lease duration, and are then moved
 * aside before the claim.
 */
export async function claimLease(
  host: ImporterHost,
  claim: LeaseClaim
): Promise<LeaseClaimResult> {
  return await underLeaseLock(host, async (path) => {
    const nowMs = host.now();
    const read = await readLeaseAt(path);
    if (read.kind === 'newer') {
      throw new StateUnwritable(StateUnwritableCause.NewerVersion);
    }
    if (isLeaseUnknown(read, nowMs)) {
      logWarn('[ExternalImport] Import lease cannot be read; claim refused', {
        reason: 'lease_unreadable',
      });
      return { claimed: false };
    }
    if (read.kind === 'unreadable') await moveUnreadableLeaseAside(path, nowMs);
    const existing = leaseOf(read);
    if (existing && isLeaseHeld(existing, claim.self, nowMs, claim.isAlive)) {
      return { claimed: false, holder: existing };
    }
    const lease: LeaseFile = {
      version: STATE_FILE_VERSION,
      importId: claim.importId,
      ownerKind: claim.ownerKind,
      pid: claim.self.pid,
      hostId: claim.self.hostId,
      hostname: claim.self.hostname,
      startedAtMs: nowMs,
      renewedAtMs: nowMs,
      untilMs: nowMs + LEASE_DURATION_MS,
    };
    await writeLeaseAt(path, lease);
    return { claimed: true, lease };
  });
}

/**
 * Renews the lease once half of it has passed; before that it is returned
 * unchanged. The renewal is a compare-and-set under the lock: it writes only
 * when the file still names this run, process and computer and has not
 * expired. `undefined` means the lease is lost and the run must stop writing.
 */
export async function renewLease(
  host: ImporterHost,
  lease: LeaseFile
): Promise<LeaseFile | undefined> {
  if (host.now() - lease.renewedAtMs < LEASE_DURATION_MS / 2) return lease;
  return await underLeaseLock(host, async (path) => {
    const nowMs = host.now();
    const current = leaseOf(await readLeaseAt(path));
    // An expired lease counts as lost even when no one claimed it since:
    // recovery may already have marked the run interrupted.
    if (!current || !isSameHolder(current, lease) || current.untilMs <= nowMs) {
      return undefined;
    }
    const renewed: LeaseFile = {
      ...current,
      renewedAtMs: nowMs,
      untilMs: nowMs + LEASE_DURATION_MS,
    };
    await writeLeaseAt(path, renewed);
    return renewed;
  });
}

function isStillHeldBy(
  current: LeaseFile | undefined,
  lease: LeaseFile,
  nowMs: number
): boolean {
  return (
    current !== undefined &&
    isSameHolder(current, lease) &&
    current.untilMs > nowMs
  );
}

/**
 * Whether the lease on disk is still this holder's and unexpired. The holder
 * asks before every session rename and every ledger fold.
 */
export async function confirmLease(
  host: ImporterHost,
  lease: LeaseFile
): Promise<boolean> {
  return isStillHeldBy(await readLease(host), lease, host.now());
}

/**
 * `confirmLease` without yielding, for a check inside a file-lock section
 * just before a session rename, so no takeover lands between the check and
 * the rename. Lease bytes that cannot be read count as lost.
 */
export function confirmLeaseSync(
  host: ImporterHost,
  lease: LeaseFile
): boolean {
  let current: LeaseFile | undefined;
  try {
    current = readLeaseAtSync(leasePath(host));
  } catch (error) {
    logWarn('[ExternalImport] Import lease could not be read before a rename', {
      reason: 'lease_unreadable',
      ...StateUnwritable.fieldsOf(error),
    });
    return false;
  }
  return isStillHeldBy(current, lease, host.now());
}

/** Deletes the lease if it is still this holder's; another holder's lease is left. */
export async function releaseLease(
  host: ImporterHost,
  lease: LeaseFile
): Promise<void> {
  await underLeaseLock(host, async (path) => {
    const current = leaseOf(await readLeaseAt(path));
    if (!current || !isSameHolder(current, lease)) return;
    await unlink(path).catch((error: unknown) => {
      if (getErrorCode(error) === 'ENOENT') return;
      throw error;
    });
  });
}

/**
 * The same as `releaseLease`, for a shutdown that cannot wait. A failure is
 * logged and not thrown: the lease then names a process that is gone, which
 * the held rule treats as free.
 */
export function releaseLeaseSync(host: ImporterHost, lease: LeaseFile): void {
  const path = leasePath(host);
  try {
    withFileLockSync(`${path}.lock`, () => {
      const current = readLeaseAtSync(path);
      if (current && isSameHolder(current, lease)) unlinkSync(path);
    });
  } catch (error) {
    logWarn('External import lease was not released at shutdown', {
      reason: 'lease_release_failed',
      code: getErrorCode(error) ?? 'unknown',
    });
  }
}

/**
 * Deletes the lease when no one holds it, after checking again under the
 * lock; lease bytes that cannot be read are moved aside instead once they
 * are older than a lease duration. Returns whether the lease file was
 * cleared.
 */
export async function deleteStaleLease(
  host: ImporterHost,
  self: LeaseSelf,
  isAlive?: (pid: number) => boolean
): Promise<boolean> {
  return await underLeaseLock(host, async (path) => {
    const nowMs = host.now();
    const read = await readLeaseAt(path);
    if (read.kind === 'absent' || isLeaseUnknown(read, nowMs)) return false;
    if (read.kind === 'unreadable') {
      await moveUnreadableLeaseAside(path, nowMs);
      return true;
    }
    if (read.kind !== 'lease') return false;
    if (isLeaseHeld(read.lease, self, nowMs, isAlive)) return false;
    await unlink(path).catch((error: unknown) => {
      if (getErrorCode(error) === 'ENOENT') return;
      throw error;
    });
    return true;
  });
}
