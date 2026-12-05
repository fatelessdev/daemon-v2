import { useEffect, useState } from 'react';

import {
  getCachedMissionDefaults,
  refreshMissionDefaults,
} from '@/api/missionDefaults';

import type { UserMissionDefaultSettingsWithSizes } from '@factory/common/api/user';

interface MissionDefaultsState {
  /** As `getCachedMissionDefaults` returns them. */
  settings: UserMissionDefaultSettingsWithSizes | null | undefined;
  /** The refresh is over, whether or not it read them. */
  settled: boolean;
}

/**
 * The signed-in user's Mission Defaults as last read, brought up to date
 * whenever `enabled` turns true. `reread` picks up a save made since, as
 * the Mission Defaults editor makes; `refresh` reads them again first, for
 * when the signed-in identity changes, as an organization switch does.
 */
export function useMissionDefaults(
  enabled = true
): MissionDefaultsState & { reread: () => void; refresh: () => Promise<void> } {
  const [state, setState] = useState<MissionDefaultsState>(() => ({
    settings: enabled ? getCachedMissionDefaults() : undefined,
    settled: false,
  }));
  const reread = () =>
    setState({ settings: getCachedMissionDefaults(), settled: true });
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void refreshMissionDefaults().then(() => {
      if (current) reread();
    });
    return () => {
      current = false;
    };
  }, [enabled]);
  // A refresh already in flight may belong to the identity before a switch,
  // so the current identity's own refresh follows it.
  const refresh = () =>
    refreshMissionDefaults().then(refreshMissionDefaults).then(reread);
  return { ...state, reread, refresh };
}
