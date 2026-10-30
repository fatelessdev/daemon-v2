import { AutonomyLevel } from '@factory/droid-sdk-core/protocol/shared';

const AUTONOMY_LEVEL_ORDER: readonly AutonomyLevel[] = [
  AutonomyLevel.Off,
  AutonomyLevel.Low,
  AutonomyLevel.Medium,
  AutonomyLevel.High,
];

export function autonomyLevelToNumber(
  level: AutonomyLevel | null | undefined
): number {
  switch (level) {
    case AutonomyLevel.Off:
    case null:
    case undefined:
      return 0;
    case AutonomyLevel.Low:
      return 1;
    case AutonomyLevel.Medium:
      return 2;
    case AutonomyLevel.High:
      return 3;
    default:
      return 0;
  }
}

export function impactLevelToNumber(level: string | undefined): number {
  switch (level?.toLowerCase()) {
    case 'low':
      return 1;
    case 'medium':
      return 2;
    case 'high':
      return 3;
    default:
      return 0;
  }
}

export function isAutonomyLevelAllowed(
  level: AutonomyLevel,
  maxAutonomyLevel?: AutonomyLevel
): boolean {
  if (!maxAutonomyLevel) {
    return true;
  }

  return (
    autonomyLevelToNumber(level) <= autonomyLevelToNumber(maxAutonomyLevel)
  );
}

export function clampAutonomyLevelToMax(
  level: AutonomyLevel,
  maxAutonomyLevel?: AutonomyLevel
): AutonomyLevel {
  if (isAutonomyLevelAllowed(level, maxAutonomyLevel)) {
    return level;
  }

  return maxAutonomyLevel ?? level;
}

export function getAllowedAutonomyLevels(
  maxAutonomyLevel?: AutonomyLevel
): AutonomyLevel[] {
  if (!maxAutonomyLevel) {
    return [...AUTONOMY_LEVEL_ORDER];
  }

  return AUTONOMY_LEVEL_ORDER.filter((level) =>
    isAutonomyLevelAllowed(level, maxAutonomyLevel)
  );
}

/**
 * Derive the effective max autonomy level from an in-band
 * `availableAutonomyLevels` list (the inverse of getAllowedAutonomyLevels).
 * Returns undefined for a missing or empty list so callers fall back to
 * their out-of-band policy source.
 */
export function getMaxAvailableAutonomyLevel(
  availableAutonomyLevels: readonly AutonomyLevel[] | undefined
): AutonomyLevel | undefined {
  if (!availableAutonomyLevels || availableAutonomyLevels.length === 0) {
    return undefined;
  }
  return availableAutonomyLevels.reduce((max, level) =>
    autonomyLevelToNumber(level) > autonomyLevelToNumber(max) ? level : max
  );
}

/**
 * Combine two optional autonomy caps, keeping the more restrictive one.
 * Undefined means "no cap" and never wins over a defined cap.
 */
export function mostRestrictiveMaxAutonomyLevel(
  a: AutonomyLevel | undefined,
  b: AutonomyLevel | undefined
): AutonomyLevel | undefined {
  if (!a) {
    return b;
  }
  if (!b) {
    return a;
  }
  return autonomyLevelToNumber(a) <= autonomyLevelToNumber(b) ? a : b;
}
