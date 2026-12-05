import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { logInfo, logWarn } from '@factory/logging';
import { SESSION_HOSTS_SUBPATH } from '@factory/runtime/cli/home';
import {
  acquireFileLock,
  FileLockTimeoutError,
  isFileLockOwnerAlive,
  readFileLockOwnerSync,
  releaseFileLock,
} from '@factory/runtime/file-lock';
import { getFactoryDirName } from '@factory/utils/environment';

/** Every core hosted on one Computer contends for session ownership here. */
export function getSessionHostLockDir(homeDir: string): string {
  return path.join(homeDir, getFactoryDirName(), SESSION_HOSTS_SUBPATH);
}

/**
 * The lock a session is held by in `directory`, named by a hash of its id,
 * which fits every file system's names whatever the id.
 */
export function getSessionLockPath(
  directory: string,
  sessionId: string
): string {
  const key = createHash('sha256').update(sessionId).digest('hex');
  return path.join(directory, `${key}.lock`);
}

/**
 * The first live host owns a session's loops, not admission to the session.
 * Local cores embedded in SSH TUIs participate alongside the Computer daemon.
 */
export class SessionHostLock {
  private readonly tokens = new Map<string, string>();

  private readonly acquiring = new Map<string, Promise<void>>();

  private readonly releasing = new Map<string, Promise<void>>();

  private readonly reportedAcquisitionFailures = new Set<string>();

  private readonly directory: string;

  constructor(directory: string) {
    // Computer disks survive cold boots, but PIDs do not identify the same hosts.
    this.directory =
      process.platform === 'linux'
        ? path.join(
            directory,
            fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
          )
        : directory;
  }

  isHostedElsewhere(sessionId: string): boolean {
    try {
      const lockPath = this.lockPath(sessionId);
      const owner = readFileLockOwnerSync(lockPath);
      if (!owner) {
        // An ownerless or corrupt lock is occupied until acquisition reclaims it.
        return fs.existsSync(lockPath);
      }
      return (
        owner.token !== this.tokens.get(sessionId) &&
        isFileLockOwnerAlive(owner)
      );
    } catch (error) {
      logWarn('[Daemon] Could not read session host lock', {
        sessionId,
        cause: error,
      });
      return true;
    }
  }

  hasOwnership(sessionId: string): boolean {
    return this.tokens.has(sessionId);
  }

  async acquire(sessionId: string): Promise<void> {
    const release = this.releasing.get(sessionId);
    if (release) await release;
    if (this.tokens.has(sessionId)) return;
    const pending = this.acquiring.get(sessionId);
    if (pending) return await pending;
    const acquisition = (async () => {
      try {
        const token = await acquireFileLock(this.lockPath(sessionId), {
          waitMs: 0,
          reclaimStaleWhileAlive: false,
        });
        this.tokens.set(sessionId, token);
        this.reportedAcquisitionFailures.delete(sessionId);
      } catch (error) {
        if (this.reportedAcquisitionFailures.has(sessionId)) return;
        this.reportedAcquisitionFailures.add(sessionId);
        if (error instanceof FileLockTimeoutError) {
          logInfo('[Daemon] Session loops owned by another host', {
            sessionId,
          });
        } else {
          logWarn('[Daemon] Could not acquire session loop ownership', {
            sessionId,
            cause: error,
          });
        }
      }
    })();
    this.acquiring.set(sessionId, acquisition);
    try {
      await acquisition;
    } finally {
      this.acquiring.delete(sessionId);
    }
  }

  async release(sessionId: string): Promise<void> {
    const pending = this.releasing.get(sessionId);
    if (pending) return await pending;
    const acquisition = this.acquiring.get(sessionId);
    const release = (async () => {
      // A close can overtake a lazy ownership retry; do not leak its token.
      if (acquisition) await acquisition;
      this.reportedAcquisitionFailures.delete(sessionId);
      const token = this.tokens.get(sessionId);
      if (!token) return;
      this.tokens.delete(sessionId);
      try {
        await releaseFileLock(this.lockPath(sessionId), token);
      } catch (error) {
        logWarn('[Daemon] Could not release session loop ownership', {
          sessionId,
          cause: error,
        });
      }
    })();
    this.releasing.set(sessionId, release);
    try {
      await release;
    } finally {
      this.releasing.delete(sessionId);
    }
  }

  private lockPath(sessionId: string): string {
    return getSessionLockPath(this.directory, sessionId);
  }
}
