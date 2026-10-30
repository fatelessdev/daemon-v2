import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import { type SessionTag } from '@factory/droid-sdk-core/protocol/session';
import { DroidInteractionMode } from '@factory/droid-sdk-core/protocol/shared';
import { logInfo } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { SettingsManager } from '@factory/runtime/settings';
import { isMissionPolicyUserAllowed } from '@factory/utils/mission';
import {
  isMissionSessionMetadata,
  isMissionV2SessionMetadata,
} from '@factory/utils/session';

/**
 * Enforce mission access policy at the daemon level.
 * Called before allowing a session to enter mission mode.
 * Reads the resolved settings (which include org-level missionPolicy)
 * and blocks restricted users. The policy governs Missions 1.0 only, so a
 * Missions 2.0 session passes whatever the policy says.
 *
 * @throws {MetaError} If the user is restricted from using missions
 */
export async function enforceMissionPolicyForDaemon(
  interactionMode: DroidInteractionMode | undefined,
  userId: string,
  decompSessionType?: DecompSessionType,
  tags?: SessionTag[]
): Promise<void> {
  const isMissionEntry =
    !isMissionV2SessionMetadata({ tags }) &&
    (interactionMode === DroidInteractionMode.Mission ||
      isMissionSessionMetadata({ decompSessionType, tags }));
  if (!isMissionEntry) {
    return;
  }

  const settingsManager = SettingsManager.getInstance();
  // Disk-intent re-read of missionPolicy; deliberately not refresh(), which
  // also drops the org-settings cache (a managed-settings refetch per mission
  // entry) and tears down folder watchers. See getDefaultSettings. Accepted
  // trade: an org missionPolicy change reaches a running daemon only on
  // restart or explicit refetchOrgSettings(); the freshness bound is CLI-2098.
  settingsManager.invalidateResolvedCache();
  const resolved = await settingsManager.getResolvedSettings();
  const policy = resolved.general?.missionPolicy;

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
  });

  if (!isAllowed) {
    throw new MetaError(
      'Missions have been restricted by your organization admin. Contact your admin to request access.'
    );
  }
}
