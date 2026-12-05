import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import { type SessionTag } from '@factory/droid-sdk-core/protocol/session';
import { DroidInteractionMode } from '@factory/droid-sdk-core/protocol/shared';
import { logInfo } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { SettingsManager } from '@factory/runtime/settings';
import {
  isMissionPolicyUserAllowed,
  MISSIONS_RESTRICTED_ACCESS_MESSAGE,
  ORG_ACCESS_SETTINGS_UNVERIFIED_MESSAGE,
  WORKSTREAMS_RESTRICTED_ACCESS_MESSAGE,
} from '@factory/utils/mission';
import {
  isMissionSessionMetadata,
  isMissionV2SessionMetadata,
} from '@factory/utils/session';

import { refreshDaemonSettingsRead } from './settings-read';

/**
 * Enforce the org's access policy before a session enters mission mode:
 * Workstream Access (`workstreamPolicy`) for a Missions 2.0 session, Mission
 * Access (`missionPolicy`) for a Missions 1.0 one, and block restricted
 * users.
 *
 * @throws {MetaError} If the user is restricted from the session's kind
 */
export async function enforceMissionPolicyForDaemon(
  interactionMode: DroidInteractionMode | undefined,
  userId: string,
  decompSessionType?: DecompSessionType,
  tags?: SessionTag[]
): Promise<void> {
  const isWorkstream = isMissionV2SessionMetadata({ tags });
  const isMissionEntry =
    isWorkstream ||
    interactionMode === DroidInteractionMode.Mission ||
    isMissionSessionMetadata({ decompSessionType, tags });
  if (!isMissionEntry) {
    return;
  }

  const settingsManager = SettingsManager.getInstance();
  // Re-pulls a stale org snapshot in the background. The access read waits
  // for the first org load to settle, since before it there is no org
  // snapshot to rule on, then falls back to the saved copy.
  await refreshDaemonSettingsRead(settingsManager);
  const orgAccess = await settingsManager.readOrgAccessSettings();
  if (!orgAccess.verified) {
    throw new MetaError(ORG_ACCESS_SETTINGS_UNVERIFIED_MESSAGE, {
      version: isWorkstream ? 2 : 1,
      reason: 'org_access_settings_unverified',
    });
  }
  const policy = isWorkstream
    ? orgAccess.workstreamPolicy
    : orgAccess.missionPolicy;

  if (!policy || !policy.restrictedAccess) {
    return;
  }

  const allowedUserIds = policy.allowedUserIds ?? [];
  const isAllowed = isMissionPolicyUserAllowed(policy, userId);

  logInfo('[Daemon] Enforcing mission policy', {
    userId,
    success: isAllowed,
    isEnabled: !policy.restrictedAccess,
    count: allowedUserIds.length,
    version: isWorkstream ? 2 : 1,
  });

  if (!isAllowed) {
    throw new MetaError(
      isWorkstream
        ? WORKSTREAMS_RESTRICTED_ACCESS_MESSAGE
        : MISSIONS_RESTRICTED_ACCESS_MESSAGE
    );
  }
}
