import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { logInfo, logWarn } from '@factory/logging';
import { withTimeout } from '@factory/utils/function/timeout';
import { createConcurrencyLimiter } from '@factory/utils/promise';

import {
  dropRetiredRegistration,
  isLiveClaim,
  isRetiredRegistration,
  mayBePutBack,
  newClaimName,
  reopenCheckout,
  retireCheckout,
  whereCheckoutWas,
} from './checkoutOccupancy';
import {
  WORKTREE_TRASH_DIRECTORY,
  WORKTREE_TRASH_ENTRY_PATTERN,
  WORKTREE_TRASH_MARKER,
  WORKTREE_TRASH_MARKERS,
  WORKTREE_TRASH_UNREAD_MARKER,
} from './constants';
import {
  getErrorCode,
  getErrorName,
  isRegistrationOnDevice,
  lookUpOnDevice,
  readLinkedWorktreePointer,
  resolveWorktreesRoot,
} from './worktree';
import { hasWorktreeUserWork } from './worktreeUserWork';

import type {
  CleanupWorktreeOptions,
  WorktreeCleanupOutcome,
  WorktreeSessionInfo,
} from './types';

const execFileAsync = promisify(execFile);
const DELETE_ATTEMPTS = 5;

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === code
  );
}

/**
 * Remove the `<worktrees root>/<group>` directory the worktree checkout lived
 * in, but only when it is already empty. Unknown sibling content is never
 * recursively deleted.
 */
function removeWorktreeGroupDirectory(worktreePath: string): void {
  const groupPath = path.dirname(worktreePath);
  try {
    fs.rmdirSync(groupPath);
  } catch (error) {
    // ENOTDIR: the group path is a symlink, which is deliberately left alone.
    const code = getErrorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return;
    }
    if (code !== 'ENOTEMPTY') {
      logWarn(
        '[Daemon] Worktree cleanup failed to remove worktree group directory',
        {
          code,
          errorName: getErrorName(error),
        }
      );
    }
  }
}

/** OS-created files that do not make a checkout group user-owned. */
const DISPOSABLE_GROUP_ENTRIES = new Set([
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
]);

/** Remove checkout-free managed groups only when they contain known OS debris. */
export function removeEmptyWorktreeGroupDirectories(
  worktreesRoot: string = resolveWorktreesRoot()
): void {
  const root = path.resolve(worktreesRoot);
  let groups: fs.Dirent[];
  try {
    groups = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) {
      logWarn('[Daemon] Worktree cleanup failed to scan worktree root', {
        code: getErrorCode(error),
        errorName: getErrorName(error),
      });
    }
    return;
  }
  for (const group of groups) {
    // Dirents report a symlink as a symlink rather than a directory, so
    // symlinked groups are skipped here instead of followed out of the root.
    if (!group.isDirectory()) {
      continue;
    }
    const groupPath = path.join(root, group.name);
    try {
      const entries = fs.readdirSync(groupPath, { withFileTypes: true });
      if (
        !entries.every(
          (entry) => entry.isFile() && DISPOSABLE_GROUP_ENTRIES.has(entry.name)
        )
      ) {
        continue;
      }
      for (const entry of entries) {
        fs.unlinkSync(path.join(groupPath, entry.name));
      }
      fs.rmdirSync(groupPath);
    } catch (error) {
      const code = getErrorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY') {
        logWarn(
          '[Daemon] Worktree cleanup failed to remove empty worktree group',
          {
            code,
            errorName: getErrorName(error),
          }
        );
      }
    }
  }
}

/** Where a trash entry holds the checkout moved into it. */
const WORKTREE_TRASH_CHECKOUT = 'checkout';

/**
 * Checkouts are deleted one at a time, so a burst of worktree removals queues
 * its unlinks the way the removals themselves queue, instead of piling every
 * checkout's onto the disk at once.
 */
const trashDeletionLimiter = createConcurrencyLimiter(1);
/**
 * How long one deletion holds the queue before the next may start anyway. A
 * deletion stuck on a hung network or FUSE mount never finishes, and killing
 * it frees nothing: a process blocked in that I/O cannot act on a signal
 * until the I/O returns. This is about twice the slowest deletion measured,
 * 16 minutes on a busy machine.
 */
const TRASH_DELETION_SLOT_LIMIT_MS = 30 * 60 * 1000;
/** The holds not yet ended; see {@link holdCheckoutDeletion}. */
let pendingCheckoutDeletions = 0;

/**
 * Whether this process is removing a checkout, or has taken one off its path
 * that is still waiting to be deleted or being deleted, so bytes it will free
 * are not free yet. A deletion that never settles, as on a hung mount, keeps
 * this so for the life of the process.
 */
export function hasPendingCheckoutDeletion(): boolean {
  return pendingCheckoutDeletions > 0;
}

/**
 * Count a checkout as pending deletion from here until the returned function
 * is called. A caller that decides a removal before it calls
 * {@link cleanupWorktree} holds from its decision until that call answers:
 * the removal holds for itself from the call, and a deletion until it
 * settles, so the count stays up from the decision to the last file.
 */
export function holdCheckoutDeletion(): () => void {
  pendingCheckoutDeletions += 1;
  return () => {
    pendingCheckoutDeletions -= 1;
  };
}

/**
 * Whether a trash entry is still there, with whatever of its checkout is not
 * deleted. Only a proven absence counts as gone: the entry missing, or a
 * path above it that is no longer a directory.
 */
function trashEntryRemains(entryPath: string): boolean {
  try {
    fs.lstatSync(entryPath);
    return true;
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return false;
    }
    logWarn(
      '[Daemon] Worktree cleanup could not tell whether a trash entry is gone',
      { code, errorName: getErrorName(error) }
    );
    return true;
  }
}

/** Leaves a trash entry with no marker, and so with no reader. */
function unmarkTrashEntry(entryPath: string): void {
  for (const marker of WORKTREE_TRASH_MARKERS) {
    fs.rmSync(path.join(entryPath, marker), { force: true });
  }
}

/**
 * Remove a trash entry whose checkout is gone or was never moved in, and the
 * trash directory once it is empty. The marker goes first and the entry is
 * removed without recursing, so nothing else left in it is ever deleted.
 */
function removeTrashEntry(entryPath: string): boolean {
  try {
    unmarkTrashEntry(entryPath);
    fs.rmdirSync(entryPath);
  } catch (error) {
    logWarn('[Daemon] Worktree cleanup failed to remove a trash entry', {
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
    return false;
  }
  // Drops the trash directory too once its last entry is gone.
  removeWorktreeGroupDirectory(entryPath);
  return true;
}

/**
 * Marks a trash entry as holding the checkout registered in `adminDir`, and
 * as `owner`'s: this process's, unless `owner` is empty, which gives the
 * entry up. `marker` says what the entry holds it for: to delete it, or
 * still to read it for user work.
 *
 * An entry belongs to the process its marker names for as long as that
 * process is alive, as a claim does: the process moving a checkout into it,
 * reading it there, or deleting it. Every other marked entry is the sweep's
 * to take: one whose owner is gone, one its owner gave up, and one that
 * never named an owner, as an earlier build's does not. The one exception
 * is an entry still being made, whose marker exists and is not written yet:
 * it holds no checkout, and is its maker's.
 */
function writeTrashMarker(
  entryPath: string,
  adminDir = '',
  owner = newClaimName(),
  marker: (typeof WORKTREE_TRASH_MARKERS)[number] = WORKTREE_TRASH_MARKER
): void {
  fs.writeFileSync(path.join(entryPath, marker), `${owner}\n${adminDir}`);
}

/**
 * What a trash entry's `marker` names: its owner, as
 * {@link writeTrashMarker} wrote it, and the Git admin directory, when it
 * names one.
 */
function readTrashMarker(
  entryPath: string,
  marker: string = WORKTREE_TRASH_MARKER
): {
  owner: string;
  adminDir: string | undefined;
} {
  let content = '';
  try {
    content = fs.readFileSync(path.join(entryPath, marker), 'utf-8');
  } catch (error) {
    logWarn('[Daemon] Worktree cleanup could not read a trash marker', {
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
  }
  const ownerEnd = content.indexOf('\n');
  const adminDir = content.slice(ownerEnd + 1);
  return {
    owner: content.slice(0, Math.max(ownerEnd, 0)),
    adminDir: path.isAbsolute(adminDir) ? adminDir : undefined,
  };
}

/**
 * Drop from git a checkout that was closed and has left its path, by
 * deleting its admin directory, which is all `git worktree remove` would
 * still have to do. Git is not asked, because it finds a checkout by its
 * path, and whatever holds that path by now is not this checkout. A
 * directory that is no longer a closed checkout's registration is left as
 * it is: git has dropped it already, or a lock or `git worktree repair` has
 * given it something to keep. Only a removal its caller confirmed
 * (`overrideLock`) drops a locked one. The directory is read and then
 * deleted by its name: a registration git makes under that name between
 * the two, once another process has dropped this one, is deleted. The
 * same goes for a later checkout git gave the same name, once its own
 * removal has closed it and it has left its path: it is deleted here as
 * this one would be.
 */
function unregisterCheckout(adminDir: string, overrideLock = false): void {
  if (!isRetiredRegistration(adminDir, overrideLock)) {
    if (fs.existsSync(adminDir)) {
      logInfo(
        '[Daemon] Worktree cleanup left a registration that is no longer the closed worktree'
      );
    }
    return;
  }
  try {
    dropRetiredRegistration(adminDir);
  } catch (error) {
    logWarn('[Daemon] Worktree cleanup failed to drop the worktree from git', {
      reason: 'worktree_remove_failed',
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
  }
  // Git removes its `worktrees` directory along with the last entry in it.
  removeWorktreeGroupDirectory(adminDir);
}

/**
 * A detached child process does the unlinking: a recursive `fs.rm` would
 * queue every unlink on this process's I/O thread pool for the whole
 * deletion, stalling the file reads it serves meanwhile, and the child
 * finishes the job even if this process exits first. It runs at low
 * priority, so the unlinks yield to whatever else the machine is doing.
 */
function deleteTrashCheckout(checkoutPath: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const deleteInProcess = (): void => {
      void fs.promises
        .rm(checkoutPath, {
          recursive: true,
          force: true,
          maxRetries: DELETE_ATTEMPTS,
        })
        .catch((error: unknown) => {
          logWarn(
            '[Daemon] Worktree cleanup failed to delete a moved-aside worktree',
            {
              reason: 'worktree_delete_failed',
              code: getErrorCode(error),
              errorName: getErrorName(error),
            }
          );
        })
        .finally(resolve);
    };

    // Windows has no low-priority deleter to hand the files to.
    if (process.platform === 'win32') {
      deleteInProcess();
      return;
    }
    const { command, args } =
      process.platform === 'darwin'
        ? {
            command: '/usr/sbin/taskpolicy',
            args: ['-b', '/bin/rm', '-rf', '--', checkoutPath],
          }
        : {
            command: 'nice',
            args: ['-n', '19', 'rm', '-rf', '--', checkoutPath],
          };
    let childFinished = false;
    const onChildFinished = (): void => {
      // Node may report a failed spawn as both an error and a close.
      if (childFinished) {
        return;
      }
      childFinished = true;
      // A missing helper fails the spawn, and rm can leave entries it could
      // not remove; either way the in-process deletion picks up the rest.
      if (fs.existsSync(checkoutPath)) {
        deleteInProcess();
      } else {
        resolve();
      }
    };
    try {
      const child = spawn(command, args, { detached: true, stdio: 'ignore' });
      child.once('error', onChildFinished);
      child.once('close', onChildFinished);
    } catch (error) {
      logWarn(
        '[Daemon] Worktree cleanup failed to start a background deletion',
        {
          code: getErrorCode(error),
          errorName: getErrorName(error),
        }
      );
      onChildFinished();
    }
  });
}

async function deleteTrashEntry(entryPath: string): Promise<void> {
  const checkoutPath = path.join(entryPath, WORKTREE_TRASH_CHECKOUT);
  const startedAt = Date.now();
  if (fs.existsSync(checkoutPath)) {
    await deleteTrashCheckout(checkoutPath);
  }
  const durationMs = Date.now() - startedAt;
  if (fs.existsSync(checkoutPath)) {
    // The entry keeps its marker until its checkout is gone, and this
    // process gives it up, so the next sweep retries whatever is left.
    writeTrashMarker(entryPath, readTrashMarker(entryPath).adminDir, '');
    logWarn('[Daemon] Worktree cleanup background deletion left files behind', {
      durationMs,
    });
  } else if (removeTrashEntry(entryPath)) {
    logInfo('[Daemon] Worktree cleanup finished a background deletion', {
      durationMs,
    });
  }
}

/**
 * Delete the checkout a trash entry of this process's holds, then the
 * entry. It never rejects.
 */
function startTrashDeletion(entryPath: string): Promise<void> {
  return deleteTrashEntry(entryPath).catch((error: unknown) => {
    logWarn('[Daemon] Worktree cleanup background deletion failed', {
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
  });
}

/**
 * {@link startTrashDeletion} once the deletions queued before it are done,
 * so nothing waits on it. Resolves when this entry's deletion has settled.
 */
function queueTrashDeletion(entryPath: string): Promise<void> {
  return new Promise<void>((settled) => {
    void trashDeletionLimiter(async () => {
      // The entry stays this process's until its deletion settles, even
      // after giving up its slot, so no sweep starts a second one beside it.
      const deletion = startTrashDeletion(entryPath).finally(settled);
      try {
        await withTimeout(deletion, TRASH_DELETION_SLOT_LIMIT_MS);
      } catch (error) {
        // `deletion` never rejects, so only the deadline lands here.
        logWarn(
          '[Daemon] Worktree cleanup background deletion is still running, starting the next one',
          {
            durationMs: TRASH_DELETION_SLOT_LIMIT_MS,
            errorName: getErrorName(error),
          }
        );
      }
    });
  });
}

/**
 * Delete a trash entry of this process's, at once or `queued` behind the
 * deletions before it. Every deletion begins here and is pending from this
 * call until it settles, whatever became of its place in the queue. It never
 * rejects.
 */
function beginTrashDeletion(entryPath: string, queued: boolean): Promise<void> {
  const settle = holdCheckoutDeletion();
  return (queued ? queueTrashDeletion : startTrashDeletion)(entryPath).finally(
    settle
  );
}

/** What became of taking a closed checkout off its path. */
type MoveAside =
  /** It is in this trash entry. */
  | { state: 'moved'; entryPath: string }
  /** It is whole where it was: the move failed. */
  | { state: 'kept' }
  /**
   * The path did not hold it. Whatever the path held is there as it was,
   * unless it could not be put back: then it is at `strandedAt`.
   */
  | { state: 'gone'; strandedAt?: string };

/**
 * Whether the `.git` file of the directory a rename took off
 * `worktreePath` names `adminDir`. Read there, where nothing reaches it
 * by `worktreePath` any more, the answer cannot change under the removal.
 */
function isCheckoutOf(
  adminDir: string,
  movedCheckout: string,
  worktreePath: string
): boolean {
  try {
    return readLinkedWorktreePointer(movedCheckout, worktreePath) === adminDir;
  } catch (error) {
    logWarn('[Daemon] Worktree cleanup could not read what it moved aside', {
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
    return false;
  }
}

/**
 * Put the directory a trash entry holds back at `worktreePath`, which a
 * rename took it off, and remove the entry. If the path has been taken
 * again meanwhile, the directory stays in the entry, which is left without
 * a marker and so with no reader that would delete it: the answer is where
 * it is.
 */
function putBack(entryPath: string, worktreePath: string): string | undefined {
  const movedCheckout = path.join(entryPath, WORKTREE_TRASH_CHECKOUT);
  try {
    fs.renameSync(movedCheckout, worktreePath);
  } catch (error) {
    logWarn(
      "[Daemon] Worktree cleanup could not put back what it moved off the worktree's path",
      {
        code: getErrorCode(error),
        errorName: getErrorName(error),
      }
    );
    unmarkTrashEntry(entryPath);
    return movedCheckout;
  }
  removeTrashEntry(entryPath);
  return undefined;
}

/**
 * Take a closed checkout off its path with one rename, into a new trash
 * entry beside it. A process arriving at the path finds the whole
 * checkout, closed, or nothing there: never part of one.
 *
 * The entry is marked first, with this process and the checkout's Git
 * admin directory `adminDir`, so the path is never empty without an entry
 * that says what left it, and a sweep acts for this process if it dies. A
 * removal that has `decided` to delete the checkout marks it for deletion,
 * which the sweep then finishes. One that has yet to read the checkout for
 * user work marks it unread, which the sweep puts back: a checkout nothing
 * found clean is no sweep's to delete.
 *
 * The path can hold another checkout by then: git can move the closed one
 * away, and a closed checkout stops nothing from being put where it was. So
 * what the rename took is the closed checkout only once it says so itself
 * ({@link isCheckoutOf}); anything else goes back to the path
 * ({@link putBack}).
 *
 * A rename that fails leaves the closed checkout whole where it was, as
 * Windows fails it while a handle inside the checkout is open, unless the
 * checkout had left its path first.
 */
function moveCheckoutAside(
  worktreePath: string,
  adminDir: string,
  decided: boolean
): MoveAside {
  const trashRoot = path.join(
    path.dirname(worktreePath),
    WORKTREE_TRASH_DIRECTORY
  );
  const entryPath = path.join(
    trashRoot,
    `${path.basename(worktreePath)}-${randomUUID()}`
  );
  const movedCheckout = path.join(entryPath, WORKTREE_TRASH_CHECKOUT);
  let entryCreated = false;
  try {
    // mkdir accepts an existing symlink to a directory, which the sweep never
    // follows, so files moved through one could not be recovered.
    if (
      fs.lstatSync(trashRoot, { throwIfNoEntry: false })?.isDirectory() ===
      false
    ) {
      logWarn(
        '[Daemon] Worktree cleanup found a trash path that is not a directory'
      );
      return { state: 'kept' };
    }
    // One call makes the trash directory along with the entry: the last
    // entry of another removal takes the directory with it when it goes,
    // which could come between two calls.
    fs.mkdirSync(entryPath, { recursive: true });
    entryCreated = true;
    writeTrashMarker(
      entryPath,
      adminDir,
      undefined,
      decided ? WORKTREE_TRASH_MARKER : WORKTREE_TRASH_UNREAD_MARKER
    );
    fs.renameSync(worktreePath, movedCheckout);
  } catch (error) {
    logWarn('[Daemon] Worktree cleanup could not move the worktree aside', {
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
    if (entryCreated) {
      removeTrashEntry(entryPath);
    }
    // Nothing to rename: the closed checkout had left its path.
    return { state: fs.existsSync(worktreePath) ? 'kept' : 'gone' };
  }
  if (isCheckoutOf(adminDir, movedCheckout, worktreePath)) {
    return { state: 'moved', entryPath };
  }
  return { state: 'gone', strandedAt: putBack(entryPath, worktreePath) };
}

/**
 * Whether the filesystem `device` names answers for every path a sweep reads
 * to take the trash entry at `entryPath`: the entry, the checkout in it and
 * that checkout's `.git` file, and the registration each of its markers
 * names ({@link isRegistrationOnDevice}). It says where the entry leads and
 * nothing of whose it is, which the sweep reads for itself.
 */
async function isTrashEntryOnDevice(
  entryPath: string,
  device: number
): Promise<boolean> {
  const checkout = path.join(entryPath, WORKTREE_TRASH_CHECKOUT);
  try {
    if (
      (await lookUpOnDevice(entryPath, device)) !== 'directory' ||
      (await lookUpOnDevice(checkout, device)) === undefined ||
      (await lookUpOnDevice(path.join(checkout, '.git'), device)) === undefined
    ) {
      return false;
    }
    for (const marker of WORKTREE_TRASH_MARKERS) {
      if (
        fs
          .lstatSync(path.join(entryPath, marker), { throwIfNoEntry: false })
          ?.isFile() !== true
      ) {
        continue;
      }
      const { adminDir } = readTrashMarker(entryPath, marker);
      if (
        adminDir !== undefined &&
        !(await isRegistrationOnDevice(adminDir, device))
      ) {
        return false;
      }
    }
    return true;
  } catch (error) {
    logWarn('[Daemon] Worktree cleanup failed to look up a trash entry', {
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
    return false;
  }
}

/** The entries of one trash directory that are named the way the move names them. */
function listTrashEntries(trashRoot: string): string[] {
  try {
    // lstat and dirents report a symlink as a symlink, so a symlinked trash
    // directory or entry is never followed.
    if (
      fs.lstatSync(trashRoot, { throwIfNoEntry: false })?.isDirectory() !== true
    ) {
      return [];
    }
    return fs
      .readdirSync(trashRoot, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() && WORKTREE_TRASH_ENTRY_PATTERN.test(entry.name)
      )
      .map((entry) => path.join(trashRoot, entry.name));
  } catch (error) {
    logWarn('[Daemon] Worktree cleanup failed to scan the trash directory', {
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
    return [];
  }
}

/**
 * Take the trash entry at `entryPath` unless a live process owns it
 * ({@link writeTrashMarker}): queue for deletion the checkout it holds to
 * delete, and put back at its path the one it holds unread. Everything it
 * acts on it reads here, and it does not yield between the two.
 */
function takeTrashEntry(entryPath: string): void {
  try {
    const [marker] = WORKTREE_TRASH_MARKERS.flatMap((name) => {
      const file = fs.lstatSync(path.join(entryPath, name), {
        throwIfNoEntry: false,
      });
      return file?.isFile() === true ? [{ name, size: file.size }] : [];
    });
    const checkout = path.join(entryPath, WORKTREE_TRASH_CHECKOUT);
    if (
      marker === undefined ||
      // Still being made: a removal writes its marker before it moves its
      // checkout in, and the marker names nobody until it is written.
      (marker.size === 0 && !fs.existsSync(checkout))
    ) {
      return;
    }
    const { owner, adminDir } = readTrashMarker(entryPath, marker.name);
    if (isLiveClaim(owner)) {
      return;
    }
    if (
      marker.name === WORKTREE_TRASH_UNREAD_MARKER &&
      fs.existsSync(checkout)
    ) {
      // The entry is named after the checkout it was made beside. The
      // registration the marker names opens again when the checkout's
      // `.git` file names it too, and before the checkout goes back: the
      // entry outlasts a sweep that dies between the two, for the next one
      // to finish by. If git has pruned that registration and given its
      // name to a later checkout of the repository, at this path or
      // another, this opens that one, even one a removal has closed.
      const worktreePath = path.join(
        path.dirname(path.dirname(entryPath)),
        path.basename(entryPath).replace(WORKTREE_TRASH_ENTRY_PATTERN, '')
      );
      if (
        adminDir !== undefined &&
        isCheckoutOf(adminDir, checkout, worktreePath)
      ) {
        reopenCheckout(adminDir);
      }
      putBack(entryPath, worktreePath);
      return;
    }
    // Takes the entry, so no later pass queues it again while this process
    // is deleting it.
    writeTrashMarker(entryPath, adminDir);
    if (adminDir !== undefined) {
      unregisterCheckout(adminDir);
    }
    void beginTrashDeletion(entryPath, true);
  } catch (error) {
    logWarn('[Daemon] Worktree cleanup failed to inspect a trash entry', {
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
  }
}

/**
 * Resume deleting checkouts that were moved aside but never finished deleting,
 * because the process moving or deleting them was killed first or its deletion
 * left files behind, and drop from git ({@link unregisterCheckout}) any of them
 * it never got to drop; and put back a checkout whose removal was killed before
 * it had read the checkout for user work. An entry a live process is still
 * moving a checkout into, reading or deleting is left to that process. A
 * checkout's trash is beside it, so the sweep looks in every group of the root,
 * a symlinked one too, and beside each of `checkoutPaths`, or where a link
 * there leads, which reaches a checkout outside the root now set. It also looks
 * in the root itself, where a build that kept one trash for all its checkouts
 * left entries. All of these are user-chosen directories, so only entries named
 * the way the move names them, and holding a marker it writes before moving a
 * checkout in, are touched.
 *
 * With a `device`, the sweep is of that filesystem's trash alone: the root,
 * each trash directory and each entry ({@link isTrashEntryOnDevice}) are
 * looked up before anything reads them, and what leads anywhere else is left
 * to a sweep with no device. Those lookups are all this waits for: with no
 * device the sweep is done when the call returns.
 */
export async function deleteWorktreeTrash(
  worktreesRoot: string = resolveWorktreesRoot(),
  checkoutPaths: readonly string[] = [],
  device: number | undefined = undefined
): Promise<void> {
  const root = path.resolve(worktreesRoot);
  if (
    device !== undefined &&
    (await lookUpOnDevice(root, device)) !== 'directory'
  ) {
    return;
  }
  const holders = new Set([
    root,
    ...checkoutPaths.map((checkoutPath) =>
      path.dirname(whereCheckoutWas(checkoutPath))
    ),
  ]);
  try {
    for (const group of fs.readdirSync(root, { withFileTypes: true })) {
      if (group.isDirectory() || group.isSymbolicLink()) {
        holders.add(path.join(root, group.name));
      }
    }
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) {
      logWarn(
        '[Daemon] Worktree trash sweep failed to scan the worktree root',
        {
          code: getErrorCode(error),
          errorName: getErrorName(error),
        }
      );
    }
  }
  for (const holder of holders) {
    const trashRoot = path.join(holder, WORKTREE_TRASH_DIRECTORY);
    if (
      device !== undefined &&
      (await lookUpOnDevice(trashRoot, device)) !== 'directory'
    ) {
      continue;
    }
    for (const entryPath of listTrashEntries(trashRoot)) {
      if (
        device === undefined ||
        (await isTrashEntryOnDevice(entryPath, device))
      ) {
        takeTrashEntry(entryPath);
      }
    }
  }
}

/**
 * Remote a branch pushes to, from `branch.<name>.remote`. Falls back to
 * `origin` when the branch has no upstream configured.
 */
export async function resolveBranchRemote(
  repoRoot: string,
  branch: string
): Promise<string> {
  // `git config --get` exits 1 when the key is unset, which is the common
  // case for a branch that was never pushed, so read the exit code instead
  // of treating it as a thrown error.
  const remote = await new Promise<string>((resolve) => {
    const child = spawn('git', ['config', '--get', `branch.${branch}.remote`], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf-8');
    });
    child.once('error', () => resolve(''));
    child.once('close', (code) => resolve(code === 0 ? stdout.trim() : ''));
  });

  return remote.length > 0 ? remote : 'origin';
}

/** Whether the caller, not this removal, answers for the checkout's user work. */
function isDecided(options: CleanupWorktreeOptions): boolean {
  return options.force === true || options.skipDirtyCheck === true;
}

/** The removal {@link cleanupWorktree} documents, for it to count. */
async function removeCheckout(
  worktreeInfo: WorktreeSessionInfo,
  options: CleanupWorktreeOptions
): Promise<WorktreeCleanupOutcome> {
  const { path: recordedPath } = worktreeInfo;
  const print = options.print ?? (() => {});

  // The path a session recorded can be a symlink to its checkout, such as
  // one a user leaves at the old path after a move. The checkout is what is
  // closed, moved aside and deleted, so the removal acts on where it really
  // is.
  let worktreePath: string;
  try {
    worktreePath = fs.realpathSync(recordedPath);
  } catch (error) {
    // Off its path and not gone: another removal has yet to read it for
    // user work and may put it back, or has put it back.
    if (mayBePutBack(recordedPath) || fs.existsSync(recordedPath)) {
      logInfo('[Daemon] Worktree cleanup left a worktree to another removal');
      print(
        `Worktree at ${recordedPath} is being removed by another Droid process.`
      );
      return { removed: false, reason: 'in_use' };
    }
    logWarn('[Daemon] Worktree cleanup found no worktree directory', {
      code: getErrorCode(error),
    });
    // Its registration is left for git to prune. Factory names a
    // registration by the checkout's own `.git`, which went with the
    // directory, and a prune of the repository drops every checkout that is
    // off its path, one a removal may yet put back among them.
    removeWorktreeGroupDirectory(recordedPath);
    return { removed: true, reason: 'already_missing' };
  }

  const force = options.force ?? false;
  const decided = isDecided(options);

  // `git worktree lock` is the one git-level hold a user can place on a
  // checkout, so only a removal the caller confirmed overrides it.
  const retired = await retireCheckout(worktreePath, force);
  if (retired === 'locked') {
    logInfo('[Daemon] Worktree cleanup preserved a locked worktree');
    print(`Worktree preserved at ${recordedPath} (locked by git).`);
    return { removed: false, reason: 'removal_failed' };
  }
  if (retired === 'not_created_by_factory') {
    logInfo('[Daemon] Worktree cleanup left a checkout Droid did not create');
    print(`Worktree left at ${recordedPath} (not created by Droid).`);
    return { removed: false, reason: 'not_created_by_factory' };
  }
  if (retired === 'in_use') {
    logInfo('[Daemon] Worktree cleanup preserved a worktree in use');
    print(
      `Worktree preserved at ${recordedPath} (in use by another Droid process).`
    );
    return { removed: false, reason: 'in_use' };
  }
  // Another removal finished this checkout first. Whatever is at its path
  // now is not it, and is left alone.
  if (retired === 'removed') {
    logInfo('[Daemon] Worktree cleanup found the worktree already removed');
    return { removed: true, reason: 'already_missing' };
  }

  const moved = moveCheckoutAside(worktreePath, retired.adminDir, decided);
  if (moved.state === 'kept' && !decided) {
    reopenCheckout(retired.adminDir);
  }
  if (moved.state === 'gone') {
    logWarn(
      '[Daemon] Worktree cleanup found the closed worktree gone from its path'
    );
    print(
      `Worktree at ${recordedPath} was moved or replaced while it was being removed. Nothing was deleted${
        moved.strandedAt === undefined
          ? '.'
          : `, but what had taken its path could not be put back at ${worktreePath}: it is at ${moved.strandedAt}.`
      }`
    );
    return { removed: false, reason: 'removal_failed' };
  }
  if (moved.state === 'kept') {
    logWarn('[Daemon] Worktree cleanup failed to move the worktree aside', {
      reason: 'worktree_delete_failed',
    });
    print(
      decided
        ? `Failed to remove the worktree at ${recordedPath}, which stays closed to Droid. Remove it again, or run: git worktree remove --force ${recordedPath}`
        : `Failed to remove the worktree at ${recordedPath}.`
    );
    return { removed: false, reason: 'removal_failed' };
  }
  if (!decided) {
    const dirty = await hasWorktreeUserWork(
      path.join(moved.entryPath, WORKTREE_TRASH_CHECKOUT),
      retired.adminDir
    );
    if (dirty) {
      // Opened first: a death between the two leaves the entry for a sweep.
      reopenCheckout(retired.adminDir);
      const strandedAt = putBack(moved.entryPath, worktreePath);
      if (strandedAt !== undefined) {
        print(
          `Worktree at ${recordedPath} has uncommitted changes, but could not be put back at ${worktreePath}: it is at ${strandedAt}.`
        );
        return { removed: false, reason: 'removal_failed' };
      }
      logInfo(
        '[Daemon] Worktree cleanup preserved a worktree with uncommitted changes'
      );
      print(`Worktree preserved at ${recordedPath} (has uncommitted changes).`);
      return { removed: false, reason: 'uncommitted_changes' };
    }
    // Decided: from here a sweep that finds this process dead deletes the
    // checkout, where until now it would have put it back.
    fs.renameSync(
      path.join(moved.entryPath, WORKTREE_TRASH_UNREAD_MARKER),
      path.join(moved.entryPath, WORKTREE_TRASH_MARKER)
    );
  }
  unregisterCheckout(retired.adminDir, force);
  // The group can only go once the trash beside the checkout has. It is the
  // recorded path's: a group that is a symlink is left alone.
  const deferred = options.deferDeletion === true;
  // What is left is read from the entry each time it is asked, never kept
  // from the deletion: a sweep can still delete what a deletion left. The
  // question comes only with the deletion's end, because the read blocks.
  const ended = beginTrashDeletion(moved.entryPath, deferred).then(() => {
    removeWorktreeGroupDirectory(recordedPath);
    return (): boolean => trashEntryRemains(moved.entryPath);
  });
  // `ended` never rejects, so with a wait given only its deadline is
  // caught. A deletion that has not ended is asked nothing: a deferred
  // one, or one still running at its caller's wait.
  const settled = deferred
    ? undefined
    : options.deletionWaitMs === undefined
      ? await ended
      : await withTimeout(ended, options.deletionWaitMs).catch(() => undefined);
  const filesLeft = settled?.();
  logInfo('[Daemon] Worktree cleanup removed the worktree directory');
  print(
    deferred || filesLeft === false
      ? `Worktree directory removed. Branch preserved.`
      : filesLeft
        ? `Worktree removed, but files that were not deleted are left at ${moved.entryPath}. Branch preserved.`
        : `Worktree removed, but files not yet deleted are at ${moved.entryPath}. Branch preserved.`
  );
  return deferred
    ? { removed: true, deletion: { entryPath: moved.entryPath, ended } }
    : { removed: true };
}

/**
 * Clean up a worktree directory after a session ends.
 * Only removes the worktree directory -- never deletes the branch.
 *
 * The one place the files of a checkout marked Factory's are deleted. It
 * deletes only such a checkout (`not_created_by_factory` for any other), and
 * only after closing it to every Droid process (`retireCheckout`), which a
 * process holding it refuses (`in_use`). From the close on, the removal
 * names the checkout by its Git admin directory, never by its path, which
 * can come to hold another checkout; after a prune, so can the name.
 * Factory takes the checkout off its path in one rename, into a trash entry
 * beside it, and there, once what it took proves to be the closed
 * checkout, drops it from git (`unregisterCheckout`) and deletes the
 * files; one that finds anything else at the path deletes nothing
 * (`moveCheckoutAside`). A path that is a symlink to the checkout removes
 * the checkout and leaves the link. A checkout that never got its mark is
 * deleted by its creator instead (`discardUnmarkedCheckout`), with no claim
 * asked: an unmarked checkout has none.
 *
 * A removal its caller has not decided (neither `options.force` nor
 * `options.skipDirtyCheck`) reads the checkout for user work
 * (`hasWorktreeUserWork`) in the trash entry, where no write by its path
 * reaches it, so nothing saved before the rename goes unread. A checkout
 * git cannot read there counts as having work: one holding an initialized
 * submodule, whose links name the path it left. Work found there has the
 * removal reopen the name it closed (`reopenCheckout`) and send the
 * checkout back to its path, as it opens one it could not move: an
 * undecided removal keeps open the checkout it leaves whole at its path.
 * One it did not find there stays closed, being in the hands of whatever
 * took it. While it reads, the checkout is off its path and closed, in an
 * entry marked unread and this process's, and its registration is one
 * `git worktree prune` would drop. If this process dies there, the sweep
 * reopens the name and puts the checkout back. A decided removal that
 * cannot move the checkout leaves it whole, closed and marked for the next
 * removal to finish.
 *
 * Behavior:
 * - If clean (no user work as `hasWorktreeUserWork` reads it; untracked
 *   setup-script output the setup output snapshot covers does not count):
 *   auto-remove worktree directory, unless `git worktree lock` holds it.
 * - If dirty: preserve and print message, unless `options.force` or
 *   `options.skipDirtyCheck` is set.
 * - With `options.deferDeletion`, the removal returns once the checkout is
 *   off its path, leaving its files to a background deletion, which the
 *   outcome's `deletion` lets the caller wait for and, once it has ended,
 *   ask whether it left any. Without it, the removal waits for that
 *   deletion and prints where files are left; with
 *   `options.deletionWaitMs` it waits no longer than that, then prints
 *   where the files not yet deleted are. The deletion is not cancelled,
 *   but past the process's exit only a detached deleter goes on, and what
 *   is left in the trash is the maintenance sweep's.
 * - If removal fails: print a warning with manual cleanup instructions.
 */
export async function cleanupWorktree(
  worktreeInfo: WorktreeSessionInfo,
  options: CleanupWorktreeOptions
): Promise<WorktreeCleanupOutcome> {
  // A removal its caller decided is pending from the call, an await ahead of
  // its checkout leaving its path. One that reads the checkout for user work
  // first decides and begins its deletion with nothing awaited between.
  const settle = isDecided(options) ? holdCheckoutDeletion() : undefined;
  try {
    return await removeCheckout(worktreeInfo, options);
  } finally {
    settle?.();
  }
}

/** Force-delete a worktree branch after the caller removed its checkout. */
export async function deleteWorktreeBranch(
  repoRoot: string,
  branch: string
): Promise<void> {
  await execFileAsync('git', ['branch', '-D', '--', branch], { cwd: repoRoot });
}

/**
 * Delete a worktree branch on the remote it tracks (defaulting to `origin`).
 * Returns the remote the branch was deleted from.
 */
export async function deleteRemoteWorktreeBranch(
  repoRoot: string,
  branch: string
): Promise<string> {
  const remote = await resolveBranchRemote(repoRoot, branch);
  await execFileAsync('git', ['push', remote, '--delete', '--', branch], {
    cwd: repoRoot,
  });
  return remote;
}
