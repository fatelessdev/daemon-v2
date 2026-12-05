import { createHash } from 'node:crypto';

import { DiskBand } from '@factory/common/api/v0/computers';
import { logWarn } from '@factory/logging';
import {
  diskBand,
  diskUsage,
  filesystemDevice,
  findMountPoint,
  sampleDisk,
} from '@factory/runtime/host';
import { getUserFactoryDir } from '@factory/runtime/spec-paths';
import { formatNumber } from '@factory/utils/format';
import { joinInFlight } from '@factory/utils/function';
import { SYSTEM_REMINDER_MESSAGE_ID_PREFIX } from '@factory/utils/session';

import {
  getAgentScopedService,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { DISK_CLEANUP_ADVICE } from '@/runtime/agent/constants';
import {
  DiskAdmissionFilesystem,
  FullDiskResource,
} from '@/runtime/agent/enums';
import { DiskAdmissionRefusedError } from '@/runtime/agent/errors';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import {
  findLatestNotice,
  formatReminderPath,
  wrapInSystemReminder,
} from '@/utils/systemReminderUtils';
import type { KeyedReminder } from '@/utils/types';
import { generateUUID } from '@/utils/uuid';

import type { DiskSample } from '@factory/droid-sdk-core/computers';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

const FRESH_COMPUTER_ADVICE =
  'If upcoming work needs more space, consider starting it on a fresh computer.';

const perDirectory = { keyOf: (directory: string) => directory };

// Each call reads the host binding when it runs, not at module load, so a
// replaced host function (a test spy) is the one called. Unbounded: transcript
// recovery waits on a slow sample under its own limit.
export const sampleDirectory = joinInFlight(
  (directory: string) => sampleDisk(directory),
  perDirectory
);

/**
 * Admission's filesystem calls, each joining the one in flight for its
 * directory and bounded by one deadline from when that call started. A call
 * into an unavailable mount can stay pending indefinitely, holding a
 * threadpool thread meanwhile, and an unanswered sample is an unknown disk.
 */
const withinDeadline = { ...perDirectory, timeoutMs: 2_000 };

const admissionSample = joinInFlight(sampleDirectory, withinDeadline);

const deviceOf = joinInFlight(
  (directory: string) => filesystemDevice(directory),
  withinDeadline
);

const mountPointOf = joinInFlight(
  (directory: string) => findMountPoint(directory),
  withinDeadline
);

/** Marks a low reminder's message id; the key of what it told follows. */
const LOW_DISK_NOTICE_ID_PREFIX = `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}low-disk:`;

function lowReminderAdvice(freshComputer: boolean): string {
  return freshComputer
    ? `${DISK_CLEANUP_ADVICE}\n${FRESH_COMPUTER_ADVICE}`
    : DISK_CLEANUP_ADVICE;
}

/**
 * A filesystem's usage in a low reminder. Admission bands each sample alone,
 * so a resource is named by the same first-sample rule that made the disk
 * Low.
 */
type LowUsage = ReturnType<typeof diskUsage>;

/**
 * A fixed-length key for a low reminder about `filesystem` that names the
 * resources `usage` holds in Low, with this advice. Counts stay out, so a
 * disk that only fills or frees a little tells nothing new; so does the
 * mount it names, since a lookup that fails names the directory instead.
 */
function lowReminderKey(
  filesystem: string,
  { bytes, inodes }: LowUsage,
  freshComputer: boolean
): string {
  return createHash('sha256')
    .update(
      [
        filesystem,
        bytes?.inBand ? 'bytes' : '',
        inodes?.inBand ? 'inodes' : '',
        lowReminderAdvice(freshComputer),
      ].join('\n')
    )
    .digest('hex')
    .slice(0, 16);
}

function formatGigabytes(bytes: number): string {
  return `${formatNumber(bytes / 1024 ** 3, 'en', { maximumFractionDigits: 1 })} GB`;
}

function formatLowReminder(
  { bytes, inodes }: LowUsage,
  mount: string,
  freshComputer: boolean
): string {
  // A mount path is user content that must not open or close reminder tags.
  const at = escapeUserMessageSystemTags(formatReminderPath(mount));
  const warnings = [
    bytes?.inBand &&
      `Disk space is low on ${at}: ${bytes.freePercent}% free (${formatGigabytes(bytes.avail)} of ${formatGigabytes(bytes.total)}).`,
    inodes?.inBand &&
      `The disk at ${at} is running low on file slots: ${inodes.freePercent}% free (${formatNumber(inodes.avail, 'en')} of ${formatNumber(inodes.total, 'en')}).`,
  ].filter(Boolean);
  return wrapInSystemReminder(
    `${warnings.join(' ')} ${lowReminderAdvice(freshComputer)}`
  );
}

/**
 * The filesystem a low reminder is about: the device answering `directory`,
 * which tells a filesystem mounted over it from the one beneath, or the
 * directory itself when the device can't be read in time.
 */
async function lowReminderFilesystem(directory: string): Promise<string> {
  try {
    return `device ${await deviceOf(directory)}`;
  } catch (error) {
    logWarn('[Agent] Disk device unavailable', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return directory;
  }
}

/**
 * The mount point a low reminder names for `directory`, or the directory
 * itself when the lookup fails or outlasts its deadline.
 */
async function lowReminderMount(directory: string): Promise<string> {
  try {
    return await mountPointOf(directory);
  } catch (error) {
    logWarn('[Agent] Disk mount point unavailable', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return directory;
  }
}

/** A disk reading: the band of one directory's sample. */
type DiskReading =
  | { band: DiskBand; sample: DiskSample; directory: string }
  | { band: undefined };

/**
 * Admission readings of the working and Factory home filesystems. Each band
 * comes from its own sample alone, never from what this runtime saw before,
 * so every session runtime on a computer answers alike for the same disk.
 */
export class DiskAdmission {
  /**
   * When this runtime last read each directory as Full or wholly recovered.
   * A reminder written by then belongs to a low episode that reading ended.
   */
  private readonly endedLow = new Map<string, number>();

  /** Why work may not start on these filesystems, or undefined when it may. */
  async refusal(
    cwd = getAgentWorkingDirectory()
  ): Promise<DiskAdmissionRefusedError | undefined> {
    const reading = await this.measure(cwd);
    if (reading.band !== DiskBand.Full) return undefined;
    const { bytes, inodes } = diskUsage(reading.sample, DiskBand.Full);
    return new DiskAdmissionRefusedError({
      filesystem:
        reading.directory === cwd
          ? DiskAdmissionFilesystem.WorkingDirectory
          : DiskAdmissionFilesystem.FactoryHome,
      resource: !bytes?.inBand
        ? FullDiskResource.Inodes
        : inodes?.inBand
          ? FullDiskResource.BytesAndInodes
          : FullDiskResource.Bytes,
      ...reading.sample,
    });
  }

  async assertCanStartWork(cwd = getAgentWorkingDirectory()): Promise<void> {
    const refusal = await this.refusal(cwd);
    if (refusal) throw refusal;
  }

  /**
   * The low-disk reminder to announce now, or undefined while the disks are
   * not low or the newest low reminder `history` holds from this episode
   * already told it: the same low resources of one filesystem, with the
   * same advice.
   * `canStartOnFreshComputer` says whether the session can start upcoming
   * work on a fresh computer, which adds that advice; it is asked only while
   * a disk is low.
   * A reminder is returned only while the episode it read is still open: the
   * caller writes it at once, and a row dated after its episode ended would
   * count as told in the next one.
   */
  async getLowReminder(
    history: readonly FactoryDroidMessage[],
    canStartOnFreshComputer: () => Promise<boolean>
  ): Promise<KeyedReminder | undefined> {
    const cwd = getAgentWorkingDirectory();
    const reading = await this.measure(cwd);
    if (reading.band !== DiskBand.Low) return undefined;
    const episodeStart = this.endedLow.get(cwd);
    const [freshComputer, filesystem] = await Promise.all([
      canStartOnFreshComputer(),
      lowReminderFilesystem(reading.directory),
    ]);
    const usage = diskUsage(reading.sample, DiskBand.Low);
    const key = lowReminderKey(filesystem, usage, freshComputer);
    const told = findLatestNotice(history, LOW_DISK_NOTICE_ID_PREFIX);
    if (
      told?.key === key &&
      (episodeStart ?? -Infinity) < told.message.createdAt
    ) {
      return undefined;
    }
    const mount = await lowReminderMount(reading.directory);
    if (this.endedLow.get(cwd) !== episodeStart) return undefined;
    return {
      text: formatLowReminder(usage, mount, freshComputer),
      // Advice can return to an earlier state, so each reminder gets its own id.
      messageId: `${LOW_DISK_NOTICE_ID_PREFIX}${key}:${generateUUID().replace(/-/g, '').slice(0, 16)}`,
    };
  }

  async getBand(
    cwd = getAgentWorkingDirectory()
  ): Promise<DiskBand | undefined> {
    return (await this.measure(cwd)).band;
  }

  /**
   * The worst band among the working and Factory home filesystems, with the
   * reading behind it, the working disk's on a tie; no band while neither
   * answers. A Full reading ends the low episode on `cwd`, whoever asked for
   * it, since a refused turn never reads its reminder; so does a reading of
   * both filesystems above the level a Low disk leaves at, so a disk that
   * hovers near the level it enters at stays one episode. Capacity samples
   * alone decide the band, so admission never waits on what only names a
   * filesystem in a reminder.
   */
  private async measure(cwd: string): Promise<DiskReading> {
    const readings = await Promise.all(
      [...new Set([cwd, getUserFactoryDir()])].map(async (directory) => {
        try {
          const sample = await admissionSample(directory);
          return {
            band: diskBand(sample, undefined),
            recovered: diskBand(sample, DiskBand.Low) === DiskBand.Ok,
            sample,
            directory,
          };
        } catch (error) {
          logWarn('[Agent] Disk admission sample unavailable', {
            errorName: error instanceof Error ? error.name : typeof error,
          });
          return undefined;
        }
      })
    );
    const known = readings.filter((reading) => reading !== undefined);
    const worst = [DiskBand.Full, DiskBand.Low, DiskBand.Ok]
      .map((band) => known.find((reading) => reading.band === band))
      .find((reading) => reading !== undefined);
    // An unanswered sample cannot prove that a formerly low filesystem
    // recovered.
    if (
      worst?.band === DiskBand.Full ||
      (known.length === readings.length &&
        known.every((reading) => reading.recovered))
    ) {
      this.endedLow.set(cwd, Date.now());
    }
    return worst ?? { band: undefined };
  }
}

const descriptor = createAgentServiceDescriptor({
  name: 'DiskAdmission',
  lifecycle: 'agent',
  create: () => new DiskAdmission(),
});
const processAdmission = new DiskAdmission();

export function getDiskAdmission(): DiskAdmission {
  return getAgentScopedService(descriptor) ?? processAdmission;
}
