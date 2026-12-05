import { DiskBand } from '@factory/droid-sdk-core/computers';
import { logWarn } from '@factory/logging';
import { getDiskTopConsumers } from '@factory/runtime/host';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import type { DaemonDiskTopConsumer } from '@factory/droid-sdk-core/protocol/daemon';
import type { DiskMonitor } from '@factory/runtime/host';

interface DiskConsumerReporterDeps {
  monitor: Pick<DiskMonitor, 'current' | 'device'>;
  getRoots: () => Promise<readonly string[]>;
  /** How long a scan runs, and how long the reporter waits for it. */
  budgetMs: number;
}

/**
 * Ranks the largest entries under the daemon's roots while the disk is full,
 * the one band their list is shown in, apart from reclaim, which never waits
 * on a scan.
 */
export class DiskConsumerReporter {
  private readonly deps: DiskConsumerReporterDeps;

  /** The last list published, with the filesystem it was measured on. */
  private measured:
    | { device: number; consumers: DaemonDiskTopConsumer[] | undefined }
    | undefined;

  private scanning = false;

  constructor(deps: DiskConsumerReporterDeps) {
    this.deps = deps;
  }

  /**
   * Local-only estimate; undefined until a scan publishes, after the band
   * changes, or once the monitor reads another filesystem than the one
   * measured. Paths stay on the machine.
   */
  get topConsumers(): DaemonDiskTopConsumer[] | undefined {
    return this.measured && this.measured.device === this.deps.monitor.device
      ? this.measured.consumers
      : undefined;
  }

  /** Drops the list measured under the previous band, then refreshes. */
  onBandChange(_band: DiskBand | undefined): void {
    this.measured = undefined;
    this.refresh();
  }

  /**
   * Starts a scan while the monitor reports a full disk and no scan is
   * running. The current list stays until the scan publishes, and a scan
   * publishes only while the disk is still full, so below full no scan starts
   * and a pending one publishes nothing.
   */
  refresh(): void {
    const { device } = this.deps.monitor;
    if (
      this.scanning ||
      device === undefined ||
      this.deps.monitor.current?.band !== DiskBand.Full
    ) {
      return;
    }
    this.scanning = true;
    void this.deps
      .getRoots()
      .then((roots) => getDiskTopConsumers(roots, device, this.deps.budgetMs))
      .catch((error: unknown) => {
        logWarn('[Daemon] Disk consumer roots could not be resolved', {
          errorName: error instanceof Error ? error.name : typeof error,
          errnoCode: getErrorCode(error),
        });
        return undefined;
      })
      .then((consumers) => {
        this.scanning = false;
        if (this.deps.monitor.current?.band === DiskBand.Full) {
          this.measured = { device, consumers };
        }
      });
  }
}
