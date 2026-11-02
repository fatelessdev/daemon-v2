import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { ClientType } from '@factory/common/shared';
import { MetaError } from '@factory/logging/errors';
import {
  FeatureFlagsRefreshState,
  getFeatureFlagsRefreshState,
  getFlag,
} from '@factory/runtime/feature-flags';

import { getAttributedClientType } from '@/api/config';
import { isAirgapEnabled } from '@/environment';
import { MissionV2EntryAvailability } from '@/services/mission/enums';

/** Missions 2.0 entry points and surfaces in the TUI. */
export function isMissionsV2TuiFlagEnabled(): boolean {
  return getFlag(FactoryFeatureFlags.MissionsV2Tui);
}

/**
 * Mission turns and tools, which a daemon runs for TUI and desktop sessions
 * alike: `missions_v2`, or `missions_v2_tui` for a session attributed to the
 * CLI. The backend admits Missions requests by the same rule, keyed on the
 * `X-Factory-Client` this process sends.
 *
 * Daemon: under airgap no backend admits anything, and the flag layer pins
 * `missions_v2_tui` on (`AIRGAP_PINNED_FLAGS`) for local workstreams; it
 * covers a desktop client's sessions too, so a desktop app driving this
 * daemon gets the same local workstreams the TUI does. Shared context stays
 * on `missions_v2` alone ({@link isMissionsV2SharedContextEnabled}).
 */
export function isMissionsV2FlagEnabled(): boolean {
  return (
    getFlag(FactoryFeatureFlags.MissionsV2) ||
    (isMissionsV2TuiFlagEnabled() &&
      (isAirgapEnabled() || getAttributedClientType() === ClientType.CLI))
  );
}

/**
 * Shared context spaces and what lives in them: Space sync, the shared-context
 * skill, and listeners, alongside `droid space`. They stay on `missions_v2`
 * alone, so a session under `missions_v2_tui` alone gets none of them.
 */
export function isMissionsV2SharedContextEnabled(): boolean {
  return getFlag(FactoryFeatureFlags.MissionsV2);
}

/** Resolves TUI entry visibility. */
export function getMissionV2EntryAvailability(): MissionV2EntryAvailability {
  if (isMissionsV2TuiFlagEnabled()) {
    return MissionV2EntryAvailability.Allowed;
  }
  return getFeatureFlagsRefreshState() === FeatureFlagsRefreshState.Failed
    ? MissionV2EntryAvailability.Unavailable
    : MissionV2EntryAvailability.Disabled;
}

/**
 * Enforces the Missions 2.0 flag before a Mission turn or, with `tuiEntry`,
 * before the TUI enters a Mission. The organization's Mission Access policy
 * governs Missions 1.0 only, so it is not read here.
 */
export function assertMissionV2Access({
  tuiEntry = false,
}: { tuiEntry?: boolean } = {}): void {
  if (tuiEntry ? isMissionsV2TuiFlagEnabled() : isMissionsV2FlagEnabled()) {
    return;
  }
  // A false read from a fallback (failed refresh) is not the org's answer.
  if (getFeatureFlagsRefreshState() === FeatureFlagsRefreshState.Failed) {
    throw new MetaError('Workstream access could not be verified. Try again.', {
      reason: 'missions_v2_access_unavailable',
    });
  }
  throw new MetaError('Workstreams are not available for this organization', {
    reason: 'missions_v2_disabled',
  });
}
