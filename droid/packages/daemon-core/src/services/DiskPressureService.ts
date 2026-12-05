import fs from 'node:fs';
import path from 'node:path';

import { logWarn } from '@factory/logging';
import { expireScriptLogs } from '@factory/runtime/cli';
import { isPressureBand } from '@factory/runtime/host';
import { getUserFactoryDir } from '@factory/runtime/spec-paths';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { scriptLogPathSegment } from '@factory/utils/messages';

import { RECLAIM_BACKOFF_MS, SCRIPT_ARTIFACT_RETENTION_MS } from './constants';

import type { DroidRegistry } from '../droid/droid-registry';
import type { DiskBand } from '@factory/droid-sdk-core/computers';
import type { DiskMonitor } from '@factory/runtime/host';

interface DiskPressureServiceDeps {
  monitor: Pick<DiskMonitor, 'current' | 'device'>;
  /**
   * Frees bytes on `device` only: nothing elsewhere relieves its band.
   * `requested` tells a pass the user asked for from the service's own, and
   * `isPressured` whether the latest sample still has `device` under
   * pressure, for what the pass decides after a wait. Resolves to the bytes
   * freed by the time it returns: what it leaves to a background deletion is
   * not among them.
   */
  reclaim: (
    device: number,
    requested: boolean,
    isPressured: () => boolean
  ) => Promise<number>;
}

/**
 * Expire inactive sessions' logs past retention on `device` through the
 * Script writer's pruning owner, and return the estimated bytes freed. A pass
 * frees everything eligible, not a byte amount: bytes say nothing of inode
 * pressure. Nothing here creates a file.
 */
export async function reclaimScriptArtifacts({
  device,
  registry,
}: {
  device: number;
  registry: Pick<DroidRegistry, 'getLiveSessionIds'>;
}): Promise<number> {
  const artifactsRoot = path.join(getUserFactoryDir(), 'artifacts');
  const root = path.join(artifactsRoot, 'scripts');
  let directories: fs.Dirent[];
  try {
    if (!(await fs.promises.lstat(artifactsRoot)).isDirectory()) return 0;
    if (!(await fs.promises.lstat(root)).isDirectory()) return 0;
    directories = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      logWarn('[Daemon] Could not inventory Script artifacts for reclaim', {
        errorName: error instanceof Error ? error.name : typeof error,
        errnoCode: getErrorCode(error),
      });
    }
    return 0;
  }
  const before = Date.now() - SCRIPT_ARTIFACT_RETENTION_MS;
  let reclaimedBytes = 0;
  directories.sort((left, right) => left.name.localeCompare(right.name));
  for (const directory of directories) {
    if (!directory.isDirectory()) continue;
    const isActive = () =>
      registry
        .getLiveSessionIds()
        .some(
          (sessionId) => scriptLogPathSegment(sessionId) === directory.name
        );
    if (isActive()) continue;
    const directoryPath = path.join(root, directory.name);
    try {
      if ((await fs.promises.lstat(directoryPath)).dev !== device) continue;
      reclaimedBytes += await expireScriptLogs({
        directory: directoryPath,
        protection: () => {
          const active = isActive();
          return () => active;
        },
        before,
      });
    } catch (error) {
      if (getErrorCode(error) !== 'ENOENT') {
        logWarn(
          '[Daemon] Could not prune a session Script artifact directory',
          {
            errorName: error instanceof Error ? error.name : typeof error,
            errnoCode: getErrorCode(error),
          }
        );
      }
    }
  }
  return reclaimedBytes;
}

/**
 * Runs transition-triggered reclaim outside the sampler's clock, one pass at
 * a time. A pass does all it will before a new sample, expiring every
 * eligible Script log and removing at most one idle worktree, so another
 * right after it would find nothing new: every pass puts automatic passes on
 * backoff, and a requested pass runs regardless, since the user is asking for
 * the attempt.
 * Sustained pressure retries one backoff after every pass, because only a new
 * sample can show whether blocks or inodes recovered.
 */
export class DiskPressureService {
  private queue: Promise<void> = Promise.resolve();

  private readonly deps: DiskPressureServiceDeps;

  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  private nextAutoReclaimAt = 0;

  private disposed = false;

  constructor(deps: DiskPressureServiceDeps) {
    this.deps = deps;
  }

  onBandChange(band: DiskBand | undefined): void {
    if (!isPressureBand(band) || this.disposed) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      return;
    }
    this.queue = this.queue
      .then(async () => {
        const device = this.pressuredDevice();
        if (device === undefined || this.disposed) return;
        if (Date.now() < this.nextAutoReclaimAt) this.scheduleRetry();
        else await this.runPass(device, false);
      })
      .catch((error: unknown) => {
        logWarn('[Daemon] Disk pressure response failed', {
          errorName: error instanceof Error ? error.name : typeof error,
          errnoCode: getErrorCode(error),
        });
      });
  }

  /**
   * Reclaim on request, behind any response already queued and through any
   * backoff. Outside low/full nothing is removed.
   */
  reclaimNow(): Promise<number> {
    const run = this.queue.then(async () => {
      const device = this.pressuredDevice();
      return device === undefined ? 0 : await this.runPass(device, true);
    });
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** The sampled device while it is under pressure; nothing while ok or unknown. */
  private pressuredDevice(): number | undefined {
    const { current, device } = this.deps.monitor;
    return isPressureBand(current?.band) ? device : undefined;
  }

  private async runPass(device: number, requested: boolean): Promise<number> {
    // Cleared before the pass, not after: a retry left by an earlier pass
    // would otherwise fire during or right after this one.
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    try {
      return await this.deps.reclaim(
        device,
        requested,
        () => !this.disposed && this.pressuredDevice() === device
      );
    } finally {
      this.nextAutoReclaimAt = Date.now() + RECLAIM_BACKOFF_MS;
      this.scheduleRetry();
    }
  }

  private scheduleRetry(): void {
    if (
      this.disposed ||
      this.retryTimer ||
      !isPressureBand(this.deps.monitor.current?.band)
    )
      return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.onBandChange(this.deps.monitor.current?.band);
    }, this.nextAutoReclaimAt - Date.now());
    this.retryTimer.unref();
  }

  /** Stop retries before joining any pass already running. */
  async dispose(): Promise<void> {
    this.disposed = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    await this.queue;
  }

  /** Join all work scheduled by transitions observed so far. */
  whenIdle(): Promise<void> {
    return this.queue;
  }
}
