import type { MissionAccess, OveragePreferenceStatus } from './types';
import type { MissionPolicy } from '@factory/common/settings';

const MISSIONS_RESTRICTED_ACCESS_MESSAGE =
  'Missions have been restricted by your organization admin. Contact your admin to request access.';
const MISSIONS_REQUIRE_OVERAGE_PREFERENCE_MESSAGE =
  'Missions cannot be used until you select an overage preference in billing settings, accessible via `/limits`';
const MISSIONS_OVERAGE_PROBE_FAILED_MESSAGE =
  "Unable to verify your organization's overage preference. Please retry; if the issue persists, contact your admin.";
const MISSIONS_OVERAGE_NETWORK_FAILED_MESSAGE =
  'Unable to reach Factory to verify mission access. This may be a temporary network issue; please retry.';

function getMissionOveragePreferenceBlockMessage(
  overageStatus: OveragePreferenceStatus
): string | null {
  if (overageStatus.type === 'not-set') {
    return MISSIONS_REQUIRE_OVERAGE_PREFERENCE_MESSAGE;
  }
  if (overageStatus.type === 'error') {
    return MISSIONS_OVERAGE_PROBE_FAILED_MESSAGE;
  }
  if (overageStatus.type === 'network-error') {
    return MISSIONS_OVERAGE_NETWORK_FAILED_MESSAGE;
  }
  return null;
}

// Transport failures (`error` / `network-error`) are the caller's concern.
export function deriveOveragePreferenceStatusFromLimits(input: {
  limits?: unknown;
  overagePreference?: 'droidCore' | 'extraUsage' | null;
}): OveragePreferenceStatus {
  if (!input.limits) {
    return { type: 'not-applicable' };
  }
  if (
    input.overagePreference === 'droidCore' ||
    input.overagePreference === 'extraUsage'
  ) {
    return { type: 'set', value: input.overagePreference };
  }
  return { type: 'not-set' };
}

export function isMissionPolicyUserAllowed(
  missionPolicy: MissionPolicy | undefined,
  userId: string | undefined
): boolean {
  return (
    missionPolicy?.restrictedAccess !== true ||
    (userId !== undefined &&
      (missionPolicy.allowedUserIds ?? []).includes(userId))
  );
}

// Restricted access takes precedence over the overage preference.
export function evaluateMissionAccess(input: {
  missionPolicy?: MissionPolicy;
  userId?: string;
  overageStatus: OveragePreferenceStatus;
}): MissionAccess {
  const { missionPolicy, userId, overageStatus } = input;

  if (!isMissionPolicyUserAllowed(missionPolicy, userId)) {
    return {
      allowed: false,
      reason: MISSIONS_RESTRICTED_ACCESS_MESSAGE,
      kind: 'restricted',
    };
  }

  const overageBlockMessage =
    getMissionOveragePreferenceBlockMessage(overageStatus);
  if (overageBlockMessage) {
    return { allowed: false, reason: overageBlockMessage, kind: 'overage' };
  }

  return { allowed: true };
}
