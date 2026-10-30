import type { MissionModelSettings } from '@factory/common/settings';

export function resolveMissionSettingsSnapshot(
  baseSettings: Required<MissionModelSettings>,
  currentSettings?: MissionModelSettings | null
): Required<MissionModelSettings> {
  return {
    ...baseSettings,
    ...(currentSettings ?? {}),
  };
}
