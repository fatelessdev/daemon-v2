import {
  FactoryFeatureFlags,
  WORKSTREAM_TASKS_FLAGS,
} from '@factory/common/feature-flags';
import {
  SHARED_FOLDER_REFUSAL_MESSAGES,
  SharedFolderRefusalMessageKey,
} from '@factory/common/organization';
import { MissionV2SessionKind } from '@factory/common/session';
import { ClientType } from '@factory/common/shared';
import { MetaError } from '@factory/logging/errors';
import { getAuthedUser } from '@factory/runtime/auth';
import {
  FeatureFlagsRefreshState,
  getFeatureFlagsRefreshState,
  getFlag,
} from '@factory/runtime/feature-flags';
import { assertNever } from '@factory/utils/errors';
import {
  isMissionPolicyUserAllowed,
  ORG_ACCESS_SETTINGS_UNVERIFIED_MESSAGE,
  WORKSTREAMS_ACCESS_UNVERIFIED_MESSAGE,
  WORKSTREAMS_RESTRICTED_ACCESS_MESSAGE,
  WORKSTREAMS_UNAVAILABLE_MESSAGE,
} from '@factory/utils/mission';
import { isSharedFolderAllowed } from '@factory/utils/organization/compliance/utils';
import {
  getMissionV2SessionTagMetadata,
  getMissionV2SpaceId,
} from '@factory/utils/session';

import { getAttributedClientType } from '@/api/config';
import { getRuntimeAuthConfig, isAirgapEnabled } from '@/environment';
import { getI18n, loadUserLocale } from '@/i18n';
import { MissionV2EntryAvailability } from '@/services/mission/enums';
import { usesLocalFolderOnly } from '@/services/mission-v2/mode';
import { getSettingsService } from '@/services/SettingsService';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/**
 * Missions 2.0 entry points and surfaces in the TUI: the `missions_v2_tui`
 * rollout, or Airgap Mode, which fetches no rollout and ships Workstreams on.
 * An administrator restricts them there with the managed Workstream Access
 * policy.
 */
export function isMissionsV2TuiEnabled(): boolean {
  return isAirgapEnabled() || getFlag(FactoryFeatureFlags.MissionsV2Tui);
}

/**
 * Mission turns and tools, which a daemon runs for TUI and desktop sessions
 * alike: `missions_v2`, or `missions_v2_tui` for a session attributed to the
 * CLI. A billing-only unknown's legacy HTTP `cli` default is not proof that
 * an SDK/desktop worker is a CLI for this operational gate. Airgap Mode also
 * admits a session attributed to Factory Desktop, which ships Workstreams on
 * there as the TUI does; an SDK session stays out.
 */
export function isMissionsV2FlagEnabled(): boolean {
  if (getFlag(FactoryFeatureFlags.MissionsV2)) return true;
  if (!isMissionsV2TuiEnabled()) return false;
  const client = getAttributedClientType();
  return (
    client === ClientType.CLI ||
    (isAirgapEnabled() && client === ClientType.WebDesktop)
  );
}

/**
 * Shared context spaces and what lives in them: Space sync, tasks, comments,
 * the shared-context skill and the cve-remediation skill, alongside
 * `droid space`. They stay on `missions_v2` alone, so a session under
 * `missions_v2_tui` alone gets none of them, and they live on Prem, so a
 * deployment that reaches nothing beyond this machine gets none of them
 * whatever a flag snapshot says.
 */
export function isMissionsV2SharedContextEnabled(): boolean {
  // Our build: a daemon's local Context API stands in for Prem under Airgap
  // Mode (mode.ts `usesLocalFolderOnly`).
  return getFlag(FactoryFeatureFlags.MissionsV2) && !usesLocalFolderOnly();
}

/**
 * Workstream tasks, which live in the mission's shared space: any of
 * `WORKSTREAM_TASKS_FLAGS`, on top of shared context.
 */
export function isWorkstreamTasksEnabled(): boolean {
  return (
    isMissionsV2SharedContextEnabled() &&
    WORKSTREAM_TASKS_FLAGS.some((flag) => getFlag(flag))
  );
}

/**
 * Whether SpawnAgent requires a task: `workstream_spawn_requires_task`, on top
 * of workstream tasks, since without them there is no task to name.
 */
export function isSpawnAgentTaskRequired(): boolean {
  return (
    isWorkstreamTasksEnabled() &&
    getFlag(FactoryFeatureFlags.WorkstreamSpawnRequiresTask)
  );
}

/** Workstream doc collaboration M2: RequestAttention and the steering that names it. */
export function isWorkstreamDocCollabM2Enabled(): boolean {
  return (
    isMissionsV2SharedContextEnabled() &&
    getFlag(FactoryFeatureFlags.WorkstreamDocCollabM2)
  );
}

/** Top-Level Droid sessions, which need shared context as well as their own flag. */
export function isTopLevelDroidEnabled(): boolean {
  return (
    isMissionsV2SharedContextEnabled() &&
    getFlag(FactoryFeatureFlags.TopLevelDroid)
  );
}

/**
 * Whether Workstreams are on here decides first, then the organization's
 * Workstream Access policy, which must be verified. Mission Access governs
 * Missions 1.0 only, so it plays no part here. Workstream Access lists
 * people: a service account, which runs an agent profile's workstreams, its
 * API key and automations, has no person to check here; whoever started the
 * workstream was checked where they started it.
 */
async function resolveMissionV2Access(
  enabled: boolean
): Promise<MissionV2EntryAvailability> {
  if (!enabled) {
    // A false read from a fallback (failed refresh) is not the org's answer.
    return getFeatureFlagsRefreshState() === FeatureFlagsRefreshState.Failed
      ? MissionV2EntryAvailability.Unavailable
      : MissionV2EntryAvailability.Disabled;
  }
  const orgAccess = await getSettingsService().getOrgAccessSettings();
  if (
    orgAccess.verified &&
    orgAccess.workstreamPolicy?.restrictedAccess !== true
  ) {
    return MissionV2EntryAvailability.Allowed;
  }
  const user = await getAuthedUser(getRuntimeAuthConfig());
  if (user?.principalKind === 'service') {
    return MissionV2EntryAvailability.Allowed;
  }
  if (!orgAccess.verified) {
    return MissionV2EntryAvailability.Unverified;
  }
  return isMissionPolicyUserAllowed(orgAccess.workstreamPolicy, user?.userId)
    ? MissionV2EntryAvailability.Allowed
    : MissionV2EntryAvailability.Restricted;
}

/** Resolves TUI entry visibility. */
export async function checkMissionV2EntryAvailability(): Promise<MissionV2EntryAvailability> {
  return await resolveMissionV2Access(isMissionsV2TuiEnabled());
}

/**
 * Enforces Missions 2.0 access before a Mission turn or, with `tuiEntry`,
 * before the TUI enters a Mission.
 */
export async function assertMissionV2Access({
  tuiEntry = false,
}: { tuiEntry?: boolean } = {}): Promise<void> {
  const availability = await resolveMissionV2Access(
    tuiEntry ? isMissionsV2TuiEnabled() : isMissionsV2FlagEnabled()
  );
  switch (availability) {
    case MissionV2EntryAvailability.Allowed:
      return;
    case MissionV2EntryAvailability.Unavailable:
      throw new MetaError(WORKSTREAMS_ACCESS_UNVERIFIED_MESSAGE, {
        reason: 'missions_v2_access_unavailable',
      });
    case MissionV2EntryAvailability.Disabled:
      throw new MetaError(WORKSTREAMS_UNAVAILABLE_MESSAGE, {
        reason: 'missions_v2_disabled',
      });
    case MissionV2EntryAvailability.Unverified:
      throw new MetaError(ORG_ACCESS_SETTINGS_UNVERIFIED_MESSAGE, {
        reason: 'missions_v2_access_unverified',
      });
    case MissionV2EntryAvailability.Restricted:
      throw new MetaError(WORKSTREAMS_RESTRICTED_ACCESS_MESSAGE, {
        reason: 'missions_v2_access_restricted',
      });
    default:
      return assertNever(availability);
  }
}

/**
 * Refuses a turn in a top-level session while Top-Level Droid is off for the
 * user.
 *
 * Also refuses an orchestrator turn in an agent-profile workstream when its
 * organization keeps shared folders off Factory's servers. Those workstreams
 * are shared, and sharing needs the folder on Prem. A workstream that already
 * has its Prem folder keeps running, because the folder can't move; its tag
 * may lack the space when saving it failed after the space was attached.
 */
export async function assertSharedWorkstreamAllowed(
  tags: readonly SessionTag[] | undefined,
  hasMissionAttachment: (orchestratorSessionId: string) => Promise<boolean>
): Promise<void> {
  const identity = getMissionV2SessionTagMetadata(tags);
  if (
    identity?.kind === MissionV2SessionKind.TopLevel &&
    !isTopLevelDroidEnabled()
  ) {
    throw new MetaError('Personal Partner is not enabled for your account.', {
      reason: 'top_level_droid_disabled',
    });
  }
  if (
    identity?.kind !== MissionV2SessionKind.Orchestrator ||
    getMissionV2SpaceId(tags) !== undefined
  ) {
    return;
  }
  const user = await getAuthedUser(getRuntimeAuthConfig());
  if (user?.principalKind !== 'service') return;
  if (
    isSharedFolderAllowed(
      await getSettingsService().getOrgSharedFolderPolicy()
    ) ||
    (await hasMissionAttachment(identity.missionId))
  ) {
    return;
  }
  throw new MetaError(
    SHARED_FOLDER_REFUSAL_MESSAGES[
      SharedFolderRefusalMessageKey.NoSharedWorkstreams
    ],
    { reason: 'shared_workstream_refused' }
  );
}

/**
 * Where nothing beyond this machine can be reached, refuses a turn of a
 * workstream whose folder is a Prem space, named by the tag or by the lead's
 * attachment on this machine, or whose agent's lead runs on another
 * computer: this machine reaches neither.
 */
export async function assertWorkstreamReachableHere(
  tags: readonly SessionTag[] | undefined,
  {
    hasMissionAttachment,
    isSavedHere,
  }: {
    hasMissionAttachment: (orchestratorSessionId: string) => Promise<boolean>;
    /** Whether the session is saved on this machine. */
    isSavedHere: (sessionId: string) => boolean;
  }
): Promise<void> {
  // Our build: a space in the daemon's local Context API is reachable here.
  if (!usesLocalFolderOnly()) return;
  const identity = getMissionV2SessionTagMetadata(tags);
  if (!identity) return;
  const unreachable =
    getMissionV2SpaceId(tags) !== undefined ||
    // An agent can carry its lead's computer even on the lead's own machine.
    (identity.kind === MissionV2SessionKind.Agent &&
      identity.orchestratorComputerId !== undefined &&
      !isSavedHere(identity.missionId)) ||
    (await hasMissionAttachment(identity.missionId));
  if (!unreachable) return;
  // The worker's i18n starts in English, so the refusal names the language.
  const lng = await loadUserLocale(
    getSettingsService().getLanguagePreference()
  );
  throw new MetaError(
    getI18n().t('errors:workstreams.unreachableInAirgap', { lng }),
    { reason: 'workstream_unreachable_in_airgap' }
  );
}
