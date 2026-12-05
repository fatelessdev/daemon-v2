import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { EnvironmentVariable } from '@factory/environment';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { getProcessEnvironmentVariable } from '../../environment/src';
import { UNKNOWN_START_TOKEN } from '../../host/src/constants';
import { isProcessAlive } from '../../host/src/hostProcess';
import {
  readParentPid,
  readProcessIdentity,
} from '../../host/src/processStartToken';
import {
  WORKTREE_TRASH_DIRECTORY,
  WORKTREE_TRASH_ENTRY_PATTERN,
  WORKTREE_TRASH_MARKERS,
  WORKTREE_TRASH_UNREAD_MARKER,
} from './constants';
import { WorktreeCreationSnapshotState } from './enums';
import { CheckoutRemovalInProgressError } from './errors';
import {
  getErrorCode,
  hasRegisteredCheckout,
  readWorktreeCreationSnapshotState,
  resolveLinkedWorktreeAdminDir,
} from './worktree';

import type {
  CheckoutHold,
  CheckoutOccupancy,
  SessionCheckoutHold,
} from './types';

/**
 * A checkout Factory created carries a mark in its Git admin directory,
 * `<repo>/.git/worktrees/<id>/factory-checkout/`. The directory itself is
 * the proof Factory may delete the checkout. Git keeps it through `git
 * worktree move` and removes it with the registration, so it follows the
 * checkout and never outlives it, and nothing is written in or beside the
 * checkout. Inside it:
 *
 * - `keep`, an empty file, is all a closed mark still holds. A rename
 *   replaces an empty directory, so without it a new mark could take a
 *   closed one's place and open the checkout again.
 * - `claims/` holds one empty file per Droid process using the checkout,
 *   named `<pid>-<start>.<random>` after its holder ({@link claimHolder}),
 *   and `.<session>` after that while the process hosts that session
 *   there. While it exists the checkout is open. A removal commits by
 *   removing it: `rmdir` fails while any claim is in it, and creating a
 *   claim fails once it is gone, so one of a removal and a new occupant
 *   always loses, without a lock. No occupant recreates it: a closed
 *   checkout stays closed until it is deleted, unless a removal that
 *   keeps the checkout it closed opens it again ({@link reopenCheckout}).
 *   That goes by the admin directory's name, so once git has given the
 *   name to a later checkout, it can open that one while another removal
 *   has it closed.
 */
const MARK_DIR = 'factory-checkout';
const MARK_KEEPER = 'keep';
const CLAIMS_DIR = 'claims';
/** What `git worktree lock` writes into a checkout's admin directory. */
const GIT_LOCK_FILE = 'locked';

/**
 * A claim's file name: its holder's pid and start, what makes it unique,
 * then the session its holder hosts in the checkout, if it says one.
 */
const CLAIM_NAME = /^(\d+)-([0-9a-z]+)\.[0-9a-f-]+(?:\.([\w-]+))?$/;

let ownStamp: string | undefined;

/**
 * The `<pid>-<start>` this process was handed by the one that sealed it
 * where the host cannot see its pid, as bubblewrap's PID namespace: that
 * process's own, which this one cannot outlive, and which everything this
 * one starts inherits. Undefined in every other process.
 */
function handedClaimHolder(): string | undefined {
  return getProcessEnvironmentVariable(
    EnvironmentVariable.FACTORY_CHECKOUT_CLAIM_HOLDER
  );
}

/** What tells one process's claims, and its staged marks, apart. */
function uniqueSuffix(): string {
  return randomBytes(8).toString('hex');
}

/**
 * What `readProcessIdentity` prints for the process holding `pid`, reduced
 * to what every filesystem takes in a file name; undefined when it cannot
 * be read.
 */
function processStart(pid: number): string | undefined {
  return readProcessIdentity(pid)
    ?.replace(/[^0-9a-z]/gi, '')
    .toLowerCase();
}

/**
 * The `<pid>-<start>` this process's claims carry, which a reader judges
 * them by: its own, unless it was handed one.
 */
export function claimHolder(): string {
  const handed = handedClaimHolder();
  if (handed !== undefined) return handed;
  ownStamp ??= `${process.pid}-${processStart(process.pid) ?? UNKNOWN_START_TOKEN}`;
  return ownStamp;
}

/**
 * Whether `pid` is the pid in the claims of the process `hostPid`, this one
 * or one it started. Those carry `hostPid`'s own pid; or, where this
 * process was handed its holder, that holder's, which everything it starts
 * inherits; or, where `hostPid` sealed itself into a child that keeps a pid
 * of its own, as Seatbelt's does, that child's. A child is known by its
 * parent, as the kernel has it now, and any process `hostPid` started
 * counts: a worker does not tell its daemon which child it sealed itself
 * into.
 */
export function isClaimPidOf(pid: number, hostPid: number): boolean {
  const handed = handedClaimHolder();
  if (handed !== undefined) return pid === Number.parseInt(handed, 10);
  return pid === hostPid || readParentPid(pid) === hostPid;
}

/** The name of a new claim by this process. */
export function newClaimName(): string {
  return `${claimHolder()}.${uniqueSuffix()}`;
}

/**
 * Whether the holder the claim `name` carries is gone: nothing holds its
 * pid, or what holds it started at another time, as after the pid was reused
 * or the machine restarted. A start that cannot be read, in the claim or
 * now, proves nothing, so a live pid then keeps its claim, and so does a
 * name that is not a claim's. To a process that was handed its holder no
 * claim is dead: the pids it can see are not the host's.
 */
function isDeadClaim(name: string): boolean {
  const match = CLAIM_NAME.exec(name);
  if (!match || handedClaimHolder() !== undefined) return false;
  const pid = Number(match[1]);
  if (!isProcessAlive(pid)) return true;
  const start = match[2];
  if (start === UNKNOWN_START_TOKEN) return false;
  const now = processStart(pid);
  return now !== undefined && now !== start;
}

/**
 * Whether `name` is the claim of a process that is still running, by the
 * rule of {@link isDeadClaim}. False for a name that is not a claim's.
 */
export function isLiveClaim(name: string): boolean {
  return CLAIM_NAME.test(name) && !isDeadClaim(name);
}

function claimsDir(adminDir: string): string {
  return path.join(adminDir, MARK_DIR, CLAIMS_DIR);
}

/**
 * Puts the mark into `adminDir` with one rename, already holding the claim
 * `claimName` when one is given, so a checkout Factory just created is never
 * marked and unheld. False when the admin directory already has a mark,
 * which is left as it is.
 */
function publishMark(adminDir: string, claimName?: string): boolean {
  const staged = path.join(adminDir, `${MARK_DIR}.${uniqueSuffix()}.tmp`);
  try {
    fs.mkdirSync(path.join(staged, CLAIMS_DIR), { recursive: true });
    fs.writeFileSync(path.join(staged, MARK_KEEPER), '');
    if (claimName) {
      fs.closeSync(fs.openSync(path.join(staged, CLAIMS_DIR, claimName), 'wx'));
    }
    fs.renameSync(staged, path.join(adminDir, MARK_DIR));
    return true;
  } catch (error) {
    fs.rmSync(staged, { recursive: true, force: true });
    if (fs.existsSync(path.join(adminDir, MARK_DIR))) return false;
    throw error;
  }
}

/**
 * The admin directory of the checkout at `checkoutPath` when Factory created
 * it: one that has the mark, or one from before checkouts were marked, whose
 * creation snapshot is the proof and which is marked here. Undefined for
 * every other directory.
 */
async function findFactoryAdminDir(
  checkoutPath: string
): Promise<string | undefined> {
  const adminDir = resolveLinkedWorktreeAdminDir(checkoutPath);
  if (adminDir === undefined) return undefined;
  if (fs.existsSync(path.join(adminDir, MARK_DIR))) return adminDir;
  if (
    (await readWorktreeCreationSnapshotState(checkoutPath)) !==
    WorktreeCreationSnapshotState.Present
  ) {
    return undefined;
  }
  publishMark(adminDir);
  return adminDir;
}

function holdClaims(claims: string[]): SessionCheckoutHold {
  return {
    hostSession: (sessionId) => {
      for (const [index, claim] of claims.entries()) {
        const unnamed = path.basename(claim).split('.').slice(0, 2).join('.');
        const named = `${unnamed}.${sessionId}`;
        const renamed = path.join(
          path.dirname(claim),
          sessionId !== undefined && CLAIM_NAME.test(named) ? named : unnamed
        );
        if (renamed === claim) continue;
        try {
          fs.renameSync(claim, renamed);
          claims[index] = renamed;
        } catch (error) {
          // Gone with the checkout's registration, as in `release`.
          if (getErrorCode(error) === 'ENOENT') continue;
          logWarn('[Daemon] Failed to name a checkout claim', {
            code: getErrorCode(error),
          });
        }
      }
    },
    release: () => {
      for (const claim of claims.splice(0)) {
        try {
          fs.unlinkSync(claim);
        } catch (error) {
          // Gone with the checkout's registration.
          if (getErrorCode(error) === 'ENOENT') continue;
          logWarn('[Daemon] Failed to release a checkout claim', {
            code: getErrorCode(error),
          });
        }
      }
    },
  };
}

/**
 * Creates this process's claim in `adminDir`. A removal's commit is
 * `claims/` gone, which is what a failed create is judged by: the error a
 * create gets from a directory being removed under it differs by platform
 * (ENOENT, EINVAL on macOS, EPERM on Windows).
 */
function createClaim(adminDir: string, checkoutPath: string): string {
  const directory = claimsDir(adminDir);
  const claim = path.join(directory, newClaimName());
  try {
    fs.closeSync(fs.openSync(claim, 'wx'));
  } catch (error) {
    if (!fs.existsSync(directory)) {
      throw new CheckoutRemovalInProgressError(checkoutPath);
    }
    throw error;
  }
  return claim;
}

/** Whether `directory` is a removal's trash entry carrying one of `markers`. */
function isTrashEntry(
  directory: string,
  markers: readonly string[] = WORKTREE_TRASH_MARKERS
): boolean {
  return (
    path.basename(path.dirname(directory)) === WORKTREE_TRASH_DIRECTORY &&
    markers.some((marker) => fs.existsSync(path.join(directory, marker)))
  );
}

/**
 * Whether a removal has the missing `directory`, or a directory it was in,
 * in an entry of the trash beside where that was, carrying one of
 * `markers`. A path can have several entries: one whose files would not
 * delete stays while a later checkout at the same path is removed.
 */
function isInTrash(
  directory: string,
  markers: readonly string[] = WORKTREE_TRASH_MARKERS
): boolean {
  let moved = directory;
  // Up to the root at most, which is its own parent: on a volume that is
  // gone nothing above the directory exists.
  while (path.dirname(moved) !== moved && !fs.existsSync(path.dirname(moved))) {
    moved = path.dirname(moved);
  }
  const trash = path.join(path.dirname(moved), WORKTREE_TRASH_DIRECTORY);
  try {
    return fs
      .readdirSync(trash)
      .some(
        (entry) =>
          entry.replace(WORKTREE_TRASH_ENTRY_PATTERN, '') ===
            path.basename(moved) &&
          isTrashEntry(path.join(trash, entry), markers)
      );
  } catch (error) {
    // No trash there, or none any more: its last entry takes it along.
    if (getErrorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Where the missing checkout a session recorded at `recordedPath` was. The
 * path can be a symlink to its checkout, such as one a user leaves at the
 * old path after a move, or a link to such a link, and a link whose
 * checkout is gone still names where it was, beside which a removal's
 * trash is.
 */
export function whereCheckoutWas(recordedPath: string): string {
  let wasAt = path.resolve(recordedPath);
  // As far as the kernel follows links before it answers ELOOP.
  for (let hops = 0; hops < 40; hops++) {
    try {
      const target = fs.readlinkSync(wasAt);
      // Against the directory the link is really in, as the kernel reads a
      // relative target: a linked directory above the link puts that
      // somewhere other than the path it was reached by.
      wasAt = path.resolve(fs.realpathSync(path.dirname(wasAt)), target);
    } catch (error) {
      // Whatever cannot be read as a link is no link: the path is the answer.
      const code = getErrorCode(error);
      if (code !== 'EINVAL' && code !== 'ENOENT')
        logWarn('[Daemon] Failed to read a recorded worktree path', { code });
      break;
    }
  }
  return wasAt;
}

/**
 * Whether the missing `directory` may come back to its path: a removal has
 * it, or a directory it was in, in a trash entry it has yet to read for
 * user work, and puts it back unless it finds it clean. A checkout in an
 * entry marked for deletion is one a removal decided on, and is gone,
 * however long its files take to delete. The one reading that tells a path
 * a removal emptied from a checkout that is gone, for whoever would act on
 * the difference.
 */
export function mayBePutBack(directory: string): boolean {
  return isInTrash(whereCheckoutWas(directory), [WORKTREE_TRASH_UNREAD_MARKER]);
}

/** `directory` and each directory above it, nearest first. */
function* selfAndAncestors(directory: string): Generator<string> {
  for (let current = directory; ;) {
    yield current;
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

/**
 * `directory` with its links resolved, in the spelling its volume gives it.
 * On Windows the promise `realpath` of Node and of Bun is libuv's
 * `uv_fs_realpath`, which reads the name back from a handle with two
 * `GetFinalPathNameByHandleW` calls and reports an invalid handle of its
 * own making, EBADF, when the buffer after the second call starts with
 * neither path prefix it expects. A directory renamed to a longer name
 * between the two calls can leave it so (read in libuv's source, not
 * traced on Windows). EBADF therefore says the resolve failed, not that
 * the name is gone, so it is asked once more, and what the second resolve
 * answers stands, its error included.
 */
function resolveDirectory(directory: string): Promise<string> {
  const resolved = fs.promises.realpath(directory);
  if (process.platform !== 'win32') return resolved;
  return resolved.catch((error: unknown) => {
    if (getErrorCode(error) !== 'EBADF') throw error;
    return fs.promises.realpath(directory);
  });
}

/**
 * Adds to `claims` a claim on every checkout Factory created that the
 * resolved `directory` is, or is inside. Throws
 * {@link CheckoutRemovalInProgressError} at the first one a removal has
 * closed, leaving the claims made so far to its caller.
 */
async function claimCheckoutsContaining(
  directory: string,
  claims: string[]
): Promise<void> {
  for (const current of selfAndAncestors(directory)) {
    if (isTrashEntry(current)) {
      throw new CheckoutRemovalInProgressError(current);
    }
    const adminDir = await findFactoryAdminDir(current);
    if (adminDir !== undefined) claims.push(createClaim(adminDir, current));
  }
}

/**
 * The `claims/` directory of every checkout Factory created that contains
 * `directory`, nearest first: each place {@link claimCheckout} writes for a
 * process using it, and nothing else. For a caller that has to name those
 * places before the process can write to them, as a sandbox's supervisor
 * does. A checkout from before checkouts were marked is marked here, by the
 * caller, which can still write its admin directory.
 */
export async function listCheckoutClaimDirectories(
  directory: string
): Promise<string[]> {
  const directories: string[] = [];
  const resolved = await resolveDirectory(directory);
  for (const current of selfAndAncestors(resolved)) {
    const adminDir = await findFactoryAdminDir(current);
    if (adminDir !== undefined) directories.push(claimsDir(adminDir));
  }
  return directories;
}

/**
 * Claims every checkout Factory created that contains `directory`, for a
 * process about to use it; the hold releases the claims. A directory in no
 * such checkout is held by nothing, since Factory never deletes it.
 *
 * Throws {@link CheckoutRemovalInProgressError}, holding nothing, for a
 * directory in a checkout a removal has closed, wherever the checkout is by
 * then: at its path, in the trash, where a process whose directory moved
 * with it now stands, or gone from the path `directory` was resolved to
 * while the checkouts above it were read.
 *
 * `directory` must exist, when it is resolved and once it is read: one that
 * is gone, with no removal's trash to show for it, fails as missing.
 */
export async function claimCheckout(
  directory: string
): Promise<SessionCheckoutHold> {
  const claims: string[] = [];
  const hold = holdClaims(claims);
  try {
    const resolved = await resolveDirectory(directory);
    await claimCheckoutsContaining(resolved, claims);
    // Every read above was of a path, and says nothing of a checkout that
    // has left it since: a missing directory read as in no checkout at all.
    try {
      fs.statSync(resolved);
    } catch (error) {
      throw getErrorCode(error) === 'ENOENT' && isInTrash(resolved)
        ? new CheckoutRemovalInProgressError(resolved)
        : error;
    }
    return hold;
  } catch (error) {
    hold.release();
    throw error;
  }
}

/**
 * Marks the checkout `git worktree add` just created at `checkoutPath` as
 * Factory's, open and already claimed by this process, along with every
 * Factory checkout it was created inside. The returned hold releases them
 * all once the checkout's session holds it. A checkout created inside one
 * a removal has closed is refused as {@link claimCheckout} refuses it, and
 * left unmarked.
 */
export async function publishCheckoutMark(
  checkoutPath: string
): Promise<CheckoutHold> {
  const claims: string[] = [];
  const hold = holdClaims(claims);
  try {
    const resolved = await resolveDirectory(checkoutPath);
    await claimCheckoutsContaining(path.dirname(resolved), claims);
    const adminDir = resolveLinkedWorktreeAdminDir(resolved);
    const claimName = newClaimName();
    if (adminDir === undefined || !publishMark(adminDir, claimName)) {
      throw new MetaError('Failed to mark the new checkout', {
        path: checkoutPath,
      });
    }
    claims.push(path.join(claimsDir(adminDir), claimName));
    return hold;
  } catch (error) {
    hold.release();
    throw error;
  }
}

function readClaims(adminDir: string): string[] | undefined {
  try {
    return fs.readdirSync(claimsDir(adminDir));
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/** Whether Factory created the checkout at `checkoutPath`, and who uses it. */
export async function readCheckoutOccupancy(
  checkoutPath: string
): Promise<CheckoutOccupancy> {
  const adminDir = await findFactoryAdminDir(checkoutPath);
  if (adminDir === undefined) return { state: 'not_created_by_factory' };
  const claims = readClaims(adminDir);
  if (claims === undefined) return { state: 'closed' };
  return {
    state: 'open',
    occupants: claims
      .filter((name) => !isDeadClaim(name))
      .map((name) => {
        const [, pid, , session] = CLAIM_NAME.exec(name) ?? [];
        return pid === undefined
          ? undefined
          : { pid: Number(pid), ...(session !== undefined && { session }) };
      }),
  };
}

/**
 * Closes the checkout at `checkoutPath` to every Droid process, for good,
 * unless one holds it (`in_use`) or `git worktree lock` does (`locked`):
 * drops the claims of processes that are gone, then removes `claims/`,
 * which fails while a claim is left. A closed checkout, one an earlier
 * removal closed and did not finish among them, is answered with its Git
 * admin directory, which names it from then on: its path can come to hold
 * another checkout, and after a prune so can that name. No I/O is awaited
 * between reading that directory from the checkout and closing it.
 *
 * `overrideLock` is a removal its caller confirmed, which git's lock does
 * not stop. The lock goes only with the registration, so a removal that
 * closed the checkout and could not move it leaves it locked.
 *
 * `not_created_by_factory` is a checkout Factory never deletes, and
 * `removed` one whose registration went while it was being closed.
 */
export async function retireCheckout(
  checkoutPath: string,
  overrideLock = false
): Promise<
  | { adminDir: string }
  | 'in_use'
  | 'locked'
  | 'removed'
  | 'not_created_by_factory'
> {
  const adminDir = await findFactoryAdminDir(checkoutPath);
  if (adminDir === undefined) return 'not_created_by_factory';
  if (!overrideLock && fs.existsSync(path.join(adminDir, GIT_LOCK_FILE))) {
    return 'locked';
  }
  const directory = claimsDir(adminDir);
  for (const name of readClaims(adminDir) ?? []) {
    if (isDeadClaim(name))
      fs.rmSync(path.join(directory, name), { force: true });
  }
  try {
    fs.rmdirSync(directory);
    return { adminDir };
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOTEMPTY' || code === 'EEXIST') return 'in_use';
    // Gone already: an earlier removal closed the checkout, unless the mark
    // `claims/` was in has gone too, with the registration.
    if (code === 'ENOENT') {
      return fs.existsSync(path.join(adminDir, MARK_DIR))
        ? { adminDir }
        : 'removed';
    }
    throw error;
  }
}

/**
 * Opens again the checkout registered in `adminDir`, which
 * {@link retireCheckout} closed. For a checkout a removal closed and then
 * kept, with nothing of it deleted: the state it was in before the close,
 * held by nobody. It reads only `adminDir`, so once git has given that
 * name to a later checkout, this opens that one, even one another removal
 * has closed. Git names a registration after its checkout's directory, and
 * every Factory checkout of a repository ends in the repository's name, so
 * any later checkout of the repository can get it. A registration that has
 * gone meanwhile has nothing left to open.
 */
export function reopenCheckout(adminDir: string): void {
  try {
    fs.mkdirSync(claimsDir(adminDir));
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'EEXIST' || code === 'ENOENT') return;
    throw error;
  }
}

/**
 * Whether the Git admin directory `adminDir` is still the registration of
 * a checkout {@link retireCheckout} closed, with that checkout gone from
 * where git knows it, which is when a removal may delete it. Each part is
 * read from the directory as it is now: the closed mark, which a
 * registration git has made under the same name since does not carry
 * until a removal closes that one in turn; no lock, unless the removal's
 * caller confirmed it (`overrideLock`), whose lock then goes with the
 * registration; and no checkout registered in it, which `git worktree
 * repair` gives it, and a checkout put back at its path.
 */
export function isRetiredRegistration(
  adminDir: string,
  overrideLock = false
): boolean {
  return (
    fs.existsSync(path.join(adminDir, MARK_DIR)) &&
    !fs.existsSync(claimsDir(adminDir)) &&
    (overrideLock || !fs.existsSync(path.join(adminDir, GIT_LOCK_FILE))) &&
    !hasRegisteredCheckout(adminDir)
  );
}

/**
 * Deletes a registration {@link isRetiredRegistration} answered for, in an
 * order no kill breaks: what a process killed partway leaves is still a
 * retired registration to the next sweep, which finishes it. Git's lock
 * goes first, which only a removal its caller confirmed finds here.
 * `gitdir` goes next: without it git lists no checkout and holds no
 * branch. The mark goes last, being what proves the rest Factory's to
 * delete. Only the directory itself, emptied, is left to `git worktree
 * prune`: nothing in it says whose it is, and an empty directory is also
 * how git begins a registration of its own. A registration that goes
 * meanwhile, to another process dropping it too, is dropped.
 */
export function dropRetiredRegistration(adminDir: string): void {
  const first = [GIT_LOCK_FILE, 'gitdir'];
  try {
    const rest = fs
      .readdirSync(adminDir)
      .filter((name) => !first.includes(name) && name !== MARK_DIR);
    for (const name of [...first, ...rest, MARK_DIR]) {
      fs.rmSync(path.join(adminDir, name), { recursive: true, force: true });
    }
    fs.rmdirSync(adminDir);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return;
    throw error;
  }
}
