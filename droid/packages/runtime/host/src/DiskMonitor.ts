// Read `fs.promises` at call time: the e2e disk-fault injector patches that
// object, and named `fs/promises` bindings never see the patch.
import fs from 'node:fs';
import nodePath from 'node:path';

import { DAEMON_DISK_SAMPLE_INTERVAL_MS } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { fileDiskBytes, measureFolders } from '../../git/src';
import { diskBand } from './disk';

import type { DiskMonitorOptions } from './types';
import type {
  DiskBand,
  DiskReport,
  DiskSample,
} from '@factory/droid-sdk-core/computers';
import type { DaemonDiskTopConsumer } from '@factory/droid-sdk-core/protocol/daemon';

/**
 * Takes one `statfs` reading of the filesystem holding `path`. Uses `bavail`,
 * not `bfree`: the root-reserved blocks between them are not writable by the
 * unprivileged processes whose writes this sample gates.
 */
export async function sampleDisk(path: string): Promise<DiskSample> {
  const stats = await fs.promises.statfs(path);
  return {
    availBytes: stats.bavail * stats.bsize,
    totalBytes: stats.blocks * stats.bsize,
    availInodes: stats.ffree,
    totalInodes: stats.files,
  };
}

/**
 * The device number of the filesystem holding `path`, which tells a
 * filesystem mounted over a directory from the one the directory was on.
 */
export async function filesystemDevice(path: string): Promise<number> {
  return (await fs.promises.stat(path)).dev;
}

/**
 * The mount point of the filesystem holding `path`: its topmost ancestor on
 * the same device. A bind mount of a directory onto the same filesystem is
 * no boundary: the mount above it shows the filesystem whose space it uses.
 */
export async function findMountPoint(path: string): Promise<string> {
  let mount = await fs.promises.realpath(path);
  const { dev } = await fs.promises.stat(mount);
  for (
    let parent = nodePath.dirname(mount);
    parent !== mount && (await fs.promises.stat(parent)).dev === dev;
    parent = nodePath.dirname(mount)
  ) {
    mount = parent;
  }
  return mount;
}

const MAX_TOP_CONSUMERS = 10;
/** A consumer is a file one or two levels below a root, or a folder two levels below it. */
const CONSUMER_LEVELS = 2;

interface ConsumerScan {
  /** The filesystem its root was asked for on. */
  readonly device: number;
  /** Every entry measured so far, at its whole size. */
  readonly sizes: Map<string, number>;
  incomplete: boolean;
  /** Settles once every read the scan made has, and its measurer has ended. */
  readonly ended: Promise<true>;
}

/**
 * The scan in flight for each root, which every caller joins, whatever other
 * roots it asks for. A call into an unavailable mount holds a threadpool
 * thread for as long as it stays pending, so a caller whose budget ran out
 * must not start another beside it.
 */
const consumerScans = new Map<string, ConsumerScan>();

/**
 * Measure entries at most two levels below `root`, if `root` lies on
 * `device`. The root alone tells the filesystem: what is mounted below it is
 * measured with it. A file is sized by its own `lstat`. Folders are named and
 * totalled by {@link measureFolders} in one pass, so none is named here to be
 * measured later. Both share one deadline and never follow symlinks or write
 * files.
 */
function scanConsumers(
  root: string,
  device: number,
  budgetMs: number
): ConsumerScan {
  const deadline = Date.now() + budgetMs;
  const sizes = new Map<string, number>();
  const scan = { device, sizes, incomplete: false };
  const failed = (error: unknown): undefined => {
    scan.incomplete = true;
    // BYOM paths and filesystem errors can contain user content.
    logWarn('[Daemon] Disk consumer inventory could not read an entry', {
      errorName: error instanceof Error ? error.name : typeof error,
      errnoCode: getErrorCode(error),
    });
  };
  /** Whether the deadline has passed, which leaves the scan incomplete. */
  const expired = (): boolean => {
    if (Date.now() < deadline) return false;
    scan.incomplete = true;
    return true;
  };
  /**
   * Sizes the files in `directory` and, while `levels` allow, in its
   * folders. Past the deadline it reads nothing more. It takes a directory's
   * names in order, so what a cut scan reached does not turn on the order
   * the filesystem gives them in. An entry that cannot be read takes no
   * other with it.
   */
  const listFiles = async (
    directory: string,
    levels: number
  ): Promise<void> => {
    if (expired()) return;
    const entries = await fs.promises.readdir(directory);
    for (const entry of entries.sort()) {
      if (expired()) return;
      const entryPath = nodePath.join(directory, entry);
      const stat = await fs.promises.lstat(entryPath).catch(failed);
      if (stat?.isFile()) {
        sizes.set(entryPath, fileDiskBytes(stat));
      } else if (levels > 1 && stat?.isDirectory()) {
        await listFiles(entryPath, levels - 1).catch(failed);
      }
    }
  };
  const measure = async (): Promise<void> => {
    const stat = await fs.promises.lstat(root);
    if (stat.isFile()) {
      // A directory's device tells its filesystem: an overlay numbers its
      // files apart, so a file root is on the filesystem of its folder.
      if ((await filesystemDevice(nodePath.dirname(root))) === device) {
        sizes.set(root, fileDiskBytes(stat));
      }
    } else if (stat.isDirectory() && stat.dev === device) {
      const [whole] = await Promise.all([
        measureFolders(root, CONSUMER_LEVELS, deadline, (folder, bytes) => {
          sizes.set(folder, bytes);
        }),
        listFiles(root, CONSUMER_LEVELS).catch(failed),
      ]);
      if (!whole) scan.incomplete = true;
    }
  };
  return Object.assign(scan, {
    ended: measure()
      .catch(failed)
      .then((): true => true),
  });
}

/**
 * The largest entries under the `roots` that lie on `device`, as measured
 * within the budget, which is both how long a scan runs and how long this
 * waits for it. A call into an unavailable mount can stay pending
 * indefinitely, so the budget ends the wait, not only the gaps between the
 * scan's calls: what the scan has measured by then is the answer.
 */
export async function getDiskTopConsumers(
  roots: readonly string[],
  device: number,
  budgetMs: number
): Promise<DaemonDiskTopConsumer[] | undefined> {
  const scans = [
    ...new Set(roots.map((rootPath) => nodePath.resolve(rootPath))),
  ].map((root) => {
    let scan = consumerScans.get(root);
    if (!scan) {
      scan = scanConsumers(root, device, budgetMs);
      consumerScans.set(root, scan);
      void scan.ended.then(() => consumerScans.delete(root));
    }
    return scan;
  });
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>((resolve) => {
    expiry = setTimeout(() => resolve(false), budgetMs);
  });
  const ended = await Promise.race([
    Promise.all(scans.map((scan) => scan.ended)).then(() => true),
    expired,
  ]);
  clearTimeout(expiry);
  // A scan joined from before the monitor's filesystem changed counted another.
  const counted = scans.filter((scan) => scan.device === device);
  // Nested roots measure the same entries; each path is listed once.
  const sizes = new Map(counted.flatMap((scan) => [...scan.sizes]));
  const consumers = [...sizes]
    .map(([path, bytes]) => ({ path, bytes }))
    .sort(
      (left, right) =>
        right.bytes - left.bytes || left.path.localeCompare(right.path)
    );
  return consumers.length === 0 &&
    (counted.length < scans.length ||
      scans.some((scan) => scan.incomplete) ||
      !ended)
    ? undefined
    : consumers.slice(0, MAX_TOP_CONSUMERS);
}

/**
 * How long a report stays current while no newer sample completes. `statfs`
 * runs on the libuv threadpool and can queue behind busy filesystem work, so
 * one slow interval is not yet a stuck sampler.
 */
const DISK_REPORT_MAX_AGE_MS = 3 * DAEMON_DISK_SAMPLE_INTERVAL_MS;

type DiskBandListener = (
  band: DiskBand | undefined,
  previous: DiskBand | undefined
) => void;

/**
 * Samples one filesystem on an interval and owns the band the computer
 * reports for it: heartbeats, the disk pressure answer and reclaim all take
 * this report. The band carries hysteresis across every sample so what the
 * computer reports does not flap; session admission, which no history can
 * follow across processes, bands each of its own readings alone. At most one
 * sample is in flight; a report expires to unknown once no sample has
 * completed for {@link DISK_REPORT_MAX_AGE_MS}, and unknown is never healthy.
 */
export class DiskMonitor {
  private readonly path: string;

  private readonly listeners = new Set<DiskBandListener>();

  private report: { value: DiskReport; device: number } | undefined;

  private expiry: NodeJS.Timeout | undefined;

  /**
   * Last band derived from a sample, the hysteresis input for the next one.
   * Kept while the report is unknown: a disk that was full must still clear
   * the `full` leave level after a failed sample, not the entry level.
   */
  private band: DiskBand | undefined;

  private timer: NodeJS.Timeout | undefined;

  /** Advanced by start and stop so a sample from an earlier run is dropped. */
  private run = 0;

  private sampling = false;

  /** Whether the last completed sample failed, so a failing streak logs once. */
  private failing = false;

  constructor(options: DiskMonitorOptions) {
    this.path = options.path;
  }

  /** Latest report, or undefined while the disk is unknown. */
  get current(): DiskReport | undefined {
    return this.report?.value;
  }

  /**
   * Device of the filesystem the current report measures, the only one whose
   * pressure deleting bytes can relieve. `statfs` does not name its device.
   */
  get device(): number | undefined {
    return this.report?.device;
  }

  /**
   * Calls `listener` synchronously each time the reported band changes,
   * undefined meaning unknown, for the monitor's lifetime. Listeners must not
   * throw.
   */
  onBandChange(listener: DiskBandListener): void {
    this.listeners.add(listener);
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.run += 1;
    this.sampling = false;
    this.timer = setInterval(() => {
      this.tick();
    }, DAEMON_DISK_SAMPLE_INTERVAL_MS);
    this.timer.unref();
    this.tick();
  }

  stop(): void {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.run += 1;
    this.publish(undefined);
  }

  private tick(): void {
    if (this.sampling) return;
    this.sampling = true;
    void this.sample(this.run);
  }

  private async sample(run: number): Promise<void> {
    let reading: { sample: DiskSample; device: number } | undefined;
    try {
      const [sample, { dev }] = await Promise.all([
        sampleDisk(this.path),
        fs.promises.stat(this.path),
      ]);
      reading = { sample, device: dev };
    } catch (error) {
      if (run === this.run && !this.failing) {
        // The error message names the sampled home path, which can be a
        // customer-defined location the telemetry scrubber does not know.
        logWarn('[Daemon] Disk sampling failed; disk band is unknown', {
          errorName: error instanceof Error ? error.name : typeof error,
          errnoCode: getErrorCode(error),
        });
      }
    }
    if (run !== this.run) return;
    this.sampling = false;
    this.failing = reading === undefined;
    if (reading === undefined) {
      this.publish(undefined);
      return;
    }
    this.band = diskBand(reading.sample, this.band);
    this.publish({
      value: { ...reading.sample, band: this.band },
      device: reading.device,
    });
  }

  private publish(
    next: { value: DiskReport; device: number } | undefined
  ): void {
    const previous = this.report?.value.band;
    this.report = next;
    clearTimeout(this.expiry);
    this.expiry =
      next &&
      setTimeout(() => this.publish(undefined), DISK_REPORT_MAX_AGE_MS).unref();
    if (next?.value.band === previous) return;
    for (const listener of this.listeners) listener(next?.value.band, previous);
  }
}
