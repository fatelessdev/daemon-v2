import * as fs from 'fs';
import * as path from 'path';

import { SessionHostKind, type SessionHolder } from '@factory/common/session';
import { logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  acquireFileLock,
  DEFAULT_LOCK_WAIT_MS,
  fileLockOwnerProcesses,
  FileLockTimeoutError,
  inspectFileLockSync,
  releaseFileLockSync,
  setFileLockRecord,
  type FileLockInspection,
  type LockOwner,
} from '@factory/runtime/file-lock';
import {
  isHostProcessAlive,
  isSameHostProcess,
  readHostProcess,
  type HostProcess,
} from '@factory/runtime/host';
import {
  getErrorCode,
  isWindowsSharingViolation,
} from '@factory/utils/errors/errorCode';
import { sleep } from '@factory/utils/time';

import { getSessionHostLockDir, getSessionLockPath } from '../SessionHostLock';
import { SessionInUseError } from './errors';

import type { SessionHostAdmissionOptions, WorkerProcess } from './types';

/** How often a wait for a hold looks at its lock again. */
const LOOK_INTERVAL_MS = 25;
/** How often the removal of a hold nothing references is tried again. */
const REMOVAL_RETRY_MS = 100;

/**
 * The admission's directory, inside the loop locks'. A loop lock is
 * `<sha256 of its session id>.lock`, or on Linux sits in a directory named
 * for the boot, so none takes this name, and no hold can share a path with
 * a loop lock, whatever a session's id spells.
 */
const ADMISSION_SUBPATH = 'admission';

/** Where every process on one Factory home records the sessions it hosts. */
export function getSessionAdmissionDir(homeDir: string): string {
  return path.join(getSessionHostLockDir(homeDir), ADMISSION_SUBPATH);
}

/** Whoever wrote a record this process cannot read: no process to name. */
const UNNAMED_HOLDER: SessionHolder = {
  kind: SessionHostKind.Unknown,
  pid: null,
};

/**
 * One look at a hold's lock. A lock this look cannot read is there all the
 * same: one another process is replacing, which Windows refuses to read, or
 * one whose permissions shut this process out. An error that leaves no lock
 * in sight is the look's own.
 */
function inspectLock(lockPath: string): FileLockInspection {
  try {
    return inspectFileLockSync(lockPath);
  } catch (error) {
    if (isWindowsSharingViolation(error) || fs.existsSync(lockPath)) {
      return { state: 'unreadable' };
    }
    throw error;
  }
}

/**
 * The holder a record names while one of its processes runs: its host, or
 * with the host gone the first worker that outlived it, under the host's
 * kind. A label this version does not know is a host of another version,
 * which holds the session all the same.
 */
function liveHolder(owner: LockOwner): SessionHolder | null {
  const live = fileLockOwnerProcesses(owner).find(isHostProcessAlive);
  if (!live) {
    return null;
  }
  const kind = Object.values(SessionHostKind).find(
    (candidate) => candidate === owner.label
  );
  return { kind: kind ?? SessionHostKind.Unknown, pid: live.pid };
}

/**
 * The holder one look at a lock finds. A record that cannot be read names
 * no process, and may be a running host's: it counts as one.
 */
function holderIn(lock: FileLockInspection): SessionHolder | null {
  if (lock.state === 'held') {
    return liveHolder(lock.owner);
  }
  return lock.state === 'unreadable' ? UNNAMED_HOLDER : null;
}

/** A worker started under a hold. */
interface Worker {
  readonly child: WorkerProcess;
  /** What the hold's record names the worker by. */
  readonly name: HostProcess;
}

function isRunning({ child }: Worker): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/** This process's hold on one session. */
interface Hold {
  /** The lock that records the hold. */
  readonly lockPath: string;
  /** The file lock generation that records the hold. */
  readonly token: string;
  /**
   * Who relies on the hold: each entry while it runs, and each registered
   * client until its close settles. At zero the hold only waits for its
   * workers to exit.
   */
  references: number;
  /** The worker processes started under the hold. */
  workers: readonly Worker[];
  /** The record's rewrites, one at a time, so the last one written is the latest. */
  recorded: Promise<void>;
  /** Set while nothing references the hold and it could not be removed yet. */
  removalRetry?: ReturnType<typeof setInterval>;
}

/**
 * The spelling of a session's id that names its hold: folded as the file
 * system under `directory` folds file names, by case and by Unicode
 * normalization, which one probe directory shows. Transcripts sit on the
 * same Factory home, so ids that file system finds as one transcript share
 * a hold, and ids it keeps apart, as Linux does `abc` and `ABC`, do not.
 */
function nameFoldingAt(directory: string): (sessionId: string) => string {
  fs.mkdirSync(directory, { recursive: true });
  // Its name has a spelling that differs only by case, and one that differs
  // only by normalization: the `e` and combining acute accent that are `é`.
  const probe = fs.mkdtempSync(path.join(directory, '.name-probe-Ee\u0301-'));
  try {
    const name = path.basename(probe);
    const finds = (spelling: string) =>
      fs.existsSync(path.join(directory, spelling));
    const foldsCase = finds(name.toLowerCase());
    const foldsNormalization = finds(name.normalize('NFC'));
    return (sessionId) => {
      const normalized = foldsNormalization
        ? sessionId.normalize('NFC')
        : sessionId;
      return foldsCase ? normalized.toLowerCase() : normalized;
    };
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
}

/**
 * Admission to the sessions one process hosts: at most one live process per
 * machine hosts a session, with the workers it started. One instance per
 * process, shared by every core and runner in it, so their holds on one
 * session are one hold.
 *
 * A hold is a file lock whose record names this process and its workers. It
 * is removed once nothing references it and every worker has exited; a hold
 * whose process died stays until its workers have too.
 */
export class SessionHostAdmission {
  private readonly directory: string;

  private readonly kind: SessionHostKind;

  private readonly holds = new Map<string, Hold>();

  /** Probed at the first hold path, since the directory is one file system. */
  private foldName?: (sessionId: string) => string;

  /**
   * Acquisitions in flight, so concurrent entries of one id take one hold,
   * with the entries that wait on each: their references are the hold's
   * from the moment it is published.
   */
  private readonly acquiring = new Map<
    string,
    { readonly hold: Promise<Hold>; readonly waiting: { entries: number } }
  >();

  constructor(options: SessionHostAdmissionOptions) {
    this.directory = options.directory;
    this.kind = options.kind;
  }

  /**
   * One entry into `sessionId`, and the only way in: held for this process
   * before `run` starts, and until `run` settles. Every path that will host
   * the session runs inside one, from before its first side effect. Throws
   * `SessionInUseError` naming the holder when another live process hosts
   * the session.
   */
  async entering<Result>(
    sessionId: string,
    run: () => Promise<Result>
  ): Promise<Result> {
    await this.admit(sessionId);
    try {
      return await run();
    } finally {
      this.release(sessionId);
    }
  }

  /** Takes this process's hold on `sessionId`, or one more reference on it. */
  private async admit(sessionId: string): Promise<void> {
    const hold = this.holds.get(sessionId);
    if (!hold) {
      await this.joinAcquisition(sessionId);
      return;
    }
    this.stopRemovalRetry(hold);
    hold.references += 1;
  }

  /**
   * A standing reference on a hold an entry of this process has, taken
   * inside that entry: for the client it registers, or the session it
   * makes the active one. `release` gives it back. Throws without a
   * referenced hold.
   */
  retain(sessionId: string): void {
    this.referencedHold(sessionId).references += 1;
  }

  /**
   * Names a worker this process started in the hold's record, which keeps
   * the hold for as long as the worker runs, whatever becomes of this
   * process. Resolves once the record is on disk, which is when the worker
   * may be sent its first request.
   */
  async recordWorker(sessionId: string, worker: WorkerProcess): Promise<void> {
    const hold = this.referencedHold(sessionId);
    if (worker.pid === undefined) {
      // It never started: there is no process to name.
      return;
    }
    hold.workers = [
      ...hold.workers.filter(isRunning),
      { child: worker, name: readHostProcess(worker.pid) },
    ];
    await this.rewriteRecord(hold);
  }

  /** Writes the record as the hold is when the write starts, after the writes before it. */
  private rewriteRecord(hold: Hold): Promise<void> {
    const written = hold.recorded.then(() =>
      setFileLockRecord(
        hold.lockPath,
        hold.token,
        hold.workers.map(({ name }) => name)
      )
    );
    hold.recorded = written.catch(() => {});
    return written;
  }

  /**
   * Gives one reference back. The hold is removed with its last reference
   * when no worker runs; otherwise once the last worker has exited, unless
   * the session is entered again first.
   */
  release(sessionId: string): void {
    const hold = this.referencedHold(sessionId);
    hold.references -= 1;
    if (hold.references > 0 || this.removeUnusedHold(sessionId, hold)) {
      return;
    }
    hold.removalRetry = setInterval(() => {
      this.removeUnusedHold(sessionId, hold);
    }, REMOVAL_RETRY_MS);
    hold.removalRetry.unref();
  }

  /**
   * For the end of the process: removes every hold no worker still runs
   * under, whatever references it. A hold with a running worker stays, and
   * is anyone's to take once that worker has exited.
   */
  close(): void {
    for (const [sessionId, hold] of this.holds) {
      this.removeUnusedHold(sessionId, hold);
    }
  }

  /**
   * The live process other than this one that hosts `sessionId`, or null.
   * A dead host whose worker still runs is still its holder, and so is
   * whoever wrote a record that cannot be read.
   */
  holderElsewhere(sessionId: string): SessionHolder | null {
    if (this.holds.has(sessionId)) {
      return null;
    }
    return holderIn(inspectLock(this.holdPath(sessionId)));
  }

  /**
   * Whether the process that started this one holds `sessionId` for it:
   * the hold's record names this process's parent, as the session's host
   * or as a worker that host started. The second is the parent of a
   * worker that sealed itself into a child: its host recorded the process
   * it started, and the sealed child is the one that runs the session.
   * Inside a seal that hides the parent's pid, the parent is the seal
   * holder, as `readHostProcess` gives it.
   *
   * What a process that is told its starter holds a session checks the
   * statement against: a starter that holds nothing is in no record.
   */
  starterHolds(sessionId: string): boolean {
    const lock = inspectLock(this.holdPath(sessionId));
    if (lock.state !== 'held') {
      return false;
    }
    const parent = readHostProcess(process.ppid);
    return fileLockOwnerProcesses(lock.owner).some((named) =>
      isSameHostProcess(named, parent)
    );
  }

  private holdPath(sessionId: string): string {
    this.foldName ??= nameFoldingAt(this.directory);
    return getSessionLockPath(this.directory, this.foldName(sessionId));
  }

  private referencedHold(sessionId: string): Hold {
    const hold = this.holds.get(sessionId);
    if (!hold || hold.references === 0) {
      throw new MetaError('Session host hold is not referenced', {
        sessionId,
      });
    }
    return hold;
  }

  /** Waits for this process's acquisition of `sessionId`, as one of its references. */
  private async joinAcquisition(sessionId: string): Promise<void> {
    let acquisition = this.acquiring.get(sessionId);
    if (acquisition) {
      acquisition.waiting.entries += 1;
    } else {
      // Counted before the acquisition starts, which may find this
      // process's hold before its first await.
      const waiting = { entries: 1 };
      acquisition = {
        hold: this.acquire(sessionId, waiting).finally(() => {
          this.acquiring.delete(sessionId);
        }),
        waiting,
      };
      this.acquiring.set(sessionId, acquisition);
    }
    await acquisition.hold;
  }

  private async acquire(
    sessionId: string,
    waiting: { readonly entries: number }
  ): Promise<Hold> {
    const lockPath = this.holdPath(sessionId);
    // A lock no live process holds is one its holder was removing when it
    // died, and one that cannot be read is being replaced: the file lock
    // gives up neither before it is stale, which its own wait outlasts.
    const deadline = Date.now() + DEFAULT_LOCK_WAIT_MS;
    for (;;) {
      // One look decides before anything is written beside the lock: a live
      // holder is refused at once, and a record that cannot be read is never
      // taken, since its owner may run.
      const lock = inspectLock(lockPath);
      const holder = holderIn(lock);
      if (holder && lock.state === 'held') {
        throw new SessionInUseError(sessionId, holder);
      }
      const token = holder ? undefined : await this.takeLock(lockPath);
      if (token !== undefined) {
        const hold: Hold = {
          lockPath,
          token,
          references: waiting.entries,
          workers: [],
          recorded: Promise.resolve(),
        };
        this.holds.set(sessionId, hold);
        return hold;
      }
      if (Date.now() >= deadline) {
        throw new SessionInUseError(sessionId, UNNAMED_HOLDER);
      }
      await sleep(LOOK_INTERVAL_MS);
    }
  }

  /** The token of the lock once taken; undefined while something keeps it. */
  private async takeLock(lockPath: string): Promise<string | undefined> {
    try {
      return await acquireFileLock(lockPath, {
        waitMs: 0,
        reclaimStaleWhileAlive: false,
        label: this.kind,
      });
    } catch (error) {
      if (error instanceof FileLockTimeoutError) {
        return undefined;
      }
      throw error;
    }
  }

  private stopRemovalRetry(hold: Hold): void {
    clearInterval(hold.removalRetry);
    hold.removalRetry = undefined;
  }

  /**
   * Removes a hold and its lock; false, with both left in place, while a
   * worker runs or the lock cannot be removed.
   */
  private removeUnusedHold(sessionId: string, hold: Hold): boolean {
    if (hold.workers.some(isRunning)) {
      return false;
    }
    try {
      releaseFileLockSync(hold.lockPath, hold.token);
    } catch (error) {
      // Retried every `REMOVAL_RETRY_MS`, so each kind of failure is told
      // once. A retry after a claim that did go returns at once.
      logWarnOnce(
        `session-host-hold-removal:${getErrorCode(error) ?? 'unknown'}`,
        '[Daemon] Could not remove a session host hold',
        { sessionId, cause: error }
      );
      return false;
    }
    this.stopRemovalRetry(hold);
    this.holds.delete(sessionId);
    return true;
  }
}
