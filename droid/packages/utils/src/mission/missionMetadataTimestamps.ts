import type {
  MissionMetadataTimestamp,
  MissionMetadataTimestampValue,
} from './types';

function isValidTimestampPart(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value);
}

function isValidNanoseconds(value: number): boolean {
  return isValidTimestampPart(value) && value >= 0 && value < 1_000_000_000;
}

export function getMissionMetadataTimestampMs(
  value: MissionMetadataTimestampValue | undefined
): number | null {
  if (typeof value === 'string') {
    const updatedAtMs = Date.parse(value);
    return Number.isFinite(updatedAtMs) ? updatedAtMs : null;
  }

  if (typeof value?.toMillis === 'function') {
    const updatedAtMs = value.toMillis();
    return Number.isFinite(updatedAtMs) ? updatedAtMs : null;
  }

  if (typeof value?._seconds === 'number') {
    const nanoseconds = value._nanoseconds ?? 0;
    if (
      !isValidTimestampPart(value._seconds) ||
      !isValidNanoseconds(nanoseconds)
    ) {
      return null;
    }

    const updatedAtMs =
      value._seconds * 1000 + Math.floor(nanoseconds / 1_000_000);
    return Number.isFinite(updatedAtMs) ? updatedAtMs : null;
  }

  return null;
}

/**
 * Parses a mission metadata `updatedAt` value into epoch milliseconds.
 * Returns `null` when the snapshot has no usable recency signal.
 */
export function getMissionUpdatedAtMs(
  mission: MissionMetadataTimestamp | null | undefined
): number | null {
  return getMissionMetadataTimestampMs(mission?.updatedAt);
}

/**
 * Returns whether a candidate mission metadata snapshot is newer than the
 * baseline according to its parsed `updatedAt` timestamp.
 */
export function isMissionMetadataNewer({
  baselineMission,
  candidateMission,
}: {
  baselineMission: MissionMetadataTimestamp | null | undefined;
  candidateMission: MissionMetadataTimestamp | null | undefined;
}): boolean {
  const candidateUpdatedAtMs = getMissionUpdatedAtMs(candidateMission);
  if (candidateUpdatedAtMs === null) {
    return false;
  }

  const baselineUpdatedAtMs = getMissionUpdatedAtMs(baselineMission);
  return (
    baselineUpdatedAtMs === null || candidateUpdatedAtMs > baselineUpdatedAtMs
  );
}
