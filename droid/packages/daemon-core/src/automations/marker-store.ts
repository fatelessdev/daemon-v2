import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  acquireFileLock,
  FileLockTimeoutError,
  releaseFileLock,
} from '@factory/runtime/file-lock';
import { isProcessAlive } from '@factory/runtime/host';
import { getFactoryDirName } from '@factory/utils/environment';
import { isErrnoException } from '@factory/utils/errors';

import type { MarkerStore, MarkerStoreOptions } from './types';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The lock beside `<id>.json` held by the process acting on the marker: the
 * runtime's file lock (`acquireFileLock`), a directory naming its owner, so
 * a claim is published complete in one step, taken over from a dead holder
 * under the lock's own reclaim guard, and given back only by its holder.
 */
const CLAIM_SUFFIX = '.json.claim';

/**
 * A claim is held across the marker's report, which has no bound of its own,
 * so a live holder keeps it for as long as that takes and a dead one loses it
 * at once (`isProcessAlive`). The stale horizon is for a holder that only
 * looks alive: a claim from before this boot whose pid another process now
 * has. It has to outlast any report, and it bounds how long such a claim
 * keeps its marker from the next start.
 */
const CLAIM_STALE_MS = 24 * 60 * 60_000;

/**
 * Whether `pid` still names the process that wrote something at `writtenAt`.
 * A write from before this boot predates every live process, whatever holds
 * the pid now; this process is alive by definition; any other pid is asked.
 */
export function isProcessWriterAlive(
  pid: number | undefined,
  writtenAt: string
): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  const bootedAt = Date.now() - os.uptime() * 1000;
  if (Date.parse(writtenAt) < bootedAt) {
    return false;
  }
  return pid === process.pid || isProcessAlive(pid);
}

/**
 * A directory of per-id JSON markers that outlive the daemon process:
 * `<basePath>/<factory dir>/<dirName>/<id>.json`, env-scoped like the rest of
 * the user-level automation state so `droid` and `droid-dev` on one machine
 * never read or retire each other's. Writes are atomic (temp file + rename).
 * Every operation is best-effort and logs instead of throwing, except a
 * `read` of a marker that is there but cannot be read: a marker is a safety
 * net, never the reason a run or the daemon fails.
 */
export function createMarkerStore<T>({
  dirName,
  schema,
  dropUnparsable = false,
  logLifecycle = false,
}: MarkerStoreOptions<T>): MarkerStore<T> {
  const dirPath = (basePath: string) =>
    path.join(basePath, getFactoryDirName(), dirName);
  const filePath = (basePath: string, id: string) =>
    path.join(dirPath(basePath), `${id}.json`);
  const claimPath = (basePath: string, id: string) =>
    path.join(dirPath(basePath), `${id}${CLAIM_SUFFIX}`);
  /** The lock token of each claim this process holds, by claim path. */
  const heldClaims = new Map<string, string>();

  return {
    write(basePath, id, marker) {
      if (!UUID_RE.test(id)) {
        logWarn(
          '[Automation] Marker store refusing to persist a marker with a non-UUID id',
          {
            path: dirPath(basePath),
          }
        );
        return;
      }
      const markerPath = filePath(basePath, id);
      try {
        fs.mkdirSync(dirPath(basePath), { recursive: true });
        const tempPath = `${markerPath}.tmp`;
        fs.writeFileSync(tempPath, JSON.stringify(marker, null, 2), 'utf-8');
        fs.renameSync(tempPath, markerPath);
        if (logLifecycle) {
          logInfo('[Automation] Marker store persisted marker', {
            path: markerPath,
          });
        }
      } catch (err) {
        logException(
          err,
          '[Automation] Marker store failed to persist marker',
          {
            path: markerPath,
          }
        );
      }
    },

    read(basePath, id) {
      if (!UUID_RE.test(id)) {
        throw new MetaError(
          'Marker store refusing to read a marker with a non-UUID id'
        );
      }
      const markerPath = filePath(basePath, id);
      let content: string;
      try {
        content = fs.readFileSync(markerPath, 'utf-8');
      } catch (err) {
        if (isErrnoException(err) && err.code === 'ENOENT') {
          return undefined;
        }
        throw err;
      }
      try {
        return schema.parse(JSON.parse(content));
      } catch (err) {
        // Not absent: a marker that is there but unreadable must not pass
        // for one that is gone. The parser's class only: its message quotes
        // the file it choked on, and the file is the user's.
        throw new MetaError('Marker store cannot read back a marker', {
          path: markerPath,
          errorName: err instanceof Error ? err.name : typeof err,
        });
      }
    },

    async claim(basePath, id) {
      if (!UUID_RE.test(id)) {
        return false;
      }
      const lockPath = claimPath(basePath, id);
      try {
        const token = await acquireFileLock(lockPath, {
          waitMs: 0,
          staleMs: CLAIM_STALE_MS,
          reclaimStaleWhileAlive: true,
        });
        heldClaims.set(lockPath, token);
        return true;
      } catch (err) {
        if (err instanceof FileLockTimeoutError) {
          // Held by a live process, this one included.
          return false;
        }
        // Unclaimed is the safe answer: the marker stays for a later start.
        logException(err, '[Automation] Marker store failed to claim marker', {
          path: lockPath,
        });
        return false;
      }
    },

    async release(basePath, id) {
      if (!UUID_RE.test(id)) {
        return;
      }
      const lockPath = claimPath(basePath, id);
      const token = heldClaims.get(lockPath);
      if (token === undefined) {
        return;
      }
      heldClaims.delete(lockPath);
      try {
        await releaseFileLock(lockPath, token);
      } catch (err) {
        logException(
          err,
          '[Automation] Marker store failed to release marker claim',
          {
            path: lockPath,
          }
        );
      }
    },

    clear(basePath, id) {
      if (!UUID_RE.test(id)) {
        return;
      }
      const markerPath = filePath(basePath, id);
      try {
        const existed = fs.existsSync(markerPath);
        fs.rmSync(markerPath, { force: true });
        if (logLifecycle && existed) {
          logInfo('[Automation] Marker store cleared marker', {
            path: markerPath,
          });
        }
      } catch (err) {
        logException(err, '[Automation] Marker store failed to clear marker', {
          path: markerPath,
        });
      }
    },

    list(basePath) {
      const stateDir = dirPath(basePath);
      if (!fs.existsSync(stateDir)) {
        return [];
      }
      const markers: T[] = [];
      try {
        const files = fs.readdirSync(stateDir);
        for (const file of files) {
          if (file.endsWith(CLAIM_SUFFIX)) {
            // A claim whose marker is gone was left by a reporter that died
            // between delivering and releasing. Whether its holder lives
            // does not matter: with the marker gone there is nothing left
            // to act on, and a holder's release finds no owner and does
            // nothing.
            if (
              !files.includes(`${file.slice(0, -CLAIM_SUFFIX.length)}.json`)
            ) {
              fs.rmSync(path.join(stateDir, file), {
                recursive: true,
                force: true,
              });
            }
            continue;
          }
          if (!file.endsWith('.json')) {
            continue;
          }
          const markerPath = path.join(stateDir, file);
          let content: string;
          try {
            content = fs.readFileSync(markerPath, 'utf-8');
          } catch (err) {
            // A read error can be transient; the marker stays for next time.
            logWarn('[Automation] Marker store failed to read marker file', {
              path: markerPath,
              cause: err,
            });
            continue;
          }
          try {
            markers.push(schema.parse(JSON.parse(content)));
          } catch (err) {
            // The class only: a parser's message quotes the file it choked
            // on, and the file is the user's.
            logWarn('[Automation] Marker store failed to parse marker file', {
              path: markerPath,
              errorName: err instanceof Error ? err.name : typeof err,
            });
            if (dropUnparsable) {
              try {
                fs.rmSync(markerPath, { force: true });
              } catch (removeErr) {
                logWarn(
                  '[Automation] Marker store failed to remove unparsable marker',
                  {
                    path: markerPath,
                    cause: removeErr,
                  }
                );
              }
            }
          }
        }
      } catch (err) {
        logException(
          err,
          '[Automation] Marker store failed to read marker directory',
          {
            path: stateDir,
          }
        );
      }
      return markers;
    },
  };
}
