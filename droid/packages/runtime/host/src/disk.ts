import { DiskBand } from '@factory/droid-sdk-core/computers';

import type { PressureBand, ResourceUsage } from './types';
import type { DiskSample } from '@factory/droid-sdk-core/computers';

const GIB = 1024 ** 3;

/** A share of a resource's total, capped at `max` units when set. */
interface Level {
  share: number;
  max?: number;
}

export function isPressureBand(
  band: DiskBand | undefined
): band is PressureBand {
  return band === DiskBand.Low || band === DiskBand.Full;
}

type BandLevels = Record<PressureBand, { enter: Level; leave: Level }>;

interface Resource {
  avail: number;
  total: number;
  levels: BandLevels;
}

/**
 * Each band has a distinct enter and leave level so a disk hovering at one
 * level does not flap. Byte levels are capped because the room work needs
 * before it fails for space is a fixed amount whatever the disk size, not a
 * share of it. The `low` caps are initial values, to calibrate against the
 * space real worktrees, builds, and sessions consume before out-of-space
 * failures. The shares keep `full` inside `low`, and leavable, on a disk too
 * small for the caps.
 */
const BYTES_LEVELS: BandLevels = {
  [DiskBand.Low]: {
    enter: { share: 0.15, max: 10 * GIB },
    leave: { share: 0.2, max: 15 * GIB },
  },
  [DiskBand.Full]: {
    enter: { share: 0.05, max: 2 * GIB },
    leave: { share: 0.1, max: 4 * GIB },
  },
};

const INODES_LEVELS: BandLevels = {
  [DiskBand.Low]: { enter: { share: 0.1 }, leave: { share: 0.15 } },
  [DiskBand.Full]: { enter: { share: 0.01 }, leave: { share: 0.03 } },
};

/**
 * Whether a filesystem accounts a resource. One it reports 0 total of (inodes
 * on btrfs; bytes when `f_bsize` reads 0) plays no part in a disk's band.
 */
function isAccounted({ total }: { total: number }): boolean {
  return total > 0;
}

function levelOf({ share, max = Infinity }: Level, total: number): number {
  return Math.min(share * total, max);
}

function resourcesOf(sample: Readonly<DiskSample>): {
  bytes: Resource;
  inodes: Resource;
} {
  return {
    bytes: {
      avail: sample.availBytes,
      total: sample.totalBytes,
      levels: BYTES_LEVELS,
    },
    inodes: {
      avail: sample.availInodes,
      total: sample.totalInodes,
      levels: INODES_LEVELS,
    },
  };
}

/**
 * Whether one resource holds a disk in `band`, given the band `previous`
 * derived from the last sample: a disk enters a band strictly below one
 * resource's `enter` level and leaves it only strictly above every resource's
 * `leave` level, so a disk sitting exactly on a leave level stays in the band.
 * `full` lies inside `low`, so a full disk was already low.
 */
function holdsBand(
  { avail, total, levels }: Resource,
  band: PressureBand,
  previous: DiskBand | undefined
): boolean {
  const wasInBand =
    band === DiskBand.Full
      ? previous === DiskBand.Full
      : isPressureBand(previous);
  return wasInBand
    ? avail <= levelOf(levels[band].leave, total)
    : avail < levelOf(levels[band].enter, total);
}

/**
 * Classifies a `statfs` sample with hysteresis: `previous` is the band this
 * holder derived from its last sample, or undefined for a first sample, which
 * enters bands like an `ok` disk. A resource it does not account plays no
 * part.
 */
export function diskBand(
  sample: Readonly<DiskSample>,
  previous: DiskBand | undefined
): DiskBand {
  const accounted = Object.values(resourcesOf(sample)).filter(isAccounted);
  const isIn = (band: PressureBand) =>
    accounted.some((resource) => holdsBand(resource, band, previous));
  if (isIn(DiskBand.Full)) return DiskBand.Full;
  return isIn(DiskBand.Low) ? DiskBand.Low : DiskBand.Ok;
}

/**
 * Each resource of `sample` the filesystem accounts, and whether it is one
 * that holds the disk in `band` by the rule {@link diskBand} applies to a
 * first sample: what a person or a model is told about.
 */
export function diskUsage(
  sample: Readonly<DiskSample>,
  band: PressureBand
): { bytes?: ResourceUsage; inodes?: ResourceUsage } {
  const usage = (resource: Resource): ResourceUsage | undefined => {
    if (!isAccounted(resource)) return undefined;
    const free = Math.min(resource.avail, resource.total);
    return {
      avail: free,
      total: resource.total,
      freePercent: Math.round((free / resource.total) * 100),
      inBand: holdsBand(resource, band, undefined),
    };
  };
  const { bytes, inodes } = resourcesOf(sample);
  return { bytes: usage(bytes), inodes: usage(inodes) };
}
