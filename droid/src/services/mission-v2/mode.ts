import { MissionV2SessionKind } from '@factory/common/session';
import {
  isMissionV2Lead,
  MissionMachineTargetKind,
} from '@factory/droid-sdk-core/protocol/session';
import { LOCAL_CONTEXT_API_ORIGIN_ENV } from '@factory/daemon-core/context-store/origin';
import { getCachedPremBaseHost } from '@factory/runtime/auth';

import { isAirgapEnabled } from '@/environment';
import { MissionStorageMode } from '@/services/mission-v2/enums';
import type { MissionStorageModeInputs } from '@/services/mission-v2/types';
import { getSettingsService } from '@/services/SettingsService';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';

/** Selects one discovery/storage source; local-only missions never need HTTP. */
export function resolveMissionStorageMode({
  premRouted,
  cloudSessionSync,
  machines,
  removedMachines,
  orchestratorComputerId,
}: MissionStorageModeInputs): MissionStorageMode {
  if (premRouted || cloudSessionSync) return MissionStorageMode.PremOrSyncOn;
  // Removed machines count, so removing the last one never hides its agents.
  return orchestratorComputerId !== undefined ||
    [...(machines ?? []), ...(removedMachines ?? [])].some(
      (machine) => machine.target.kind !== MissionMachineTargetKind.Local
    )
    ? MissionStorageMode.SyncOffMultiMachine
    : MissionStorageMode.SyncOffSingleMachine;
}

/**
 * Whether Workstreams here reach nothing beyond this machine. Airgap Mode has
 * no backend, no Prem and no other computer, so sessions stay on the daemon,
 * a workstream's shared folder is a directory here and every agent runs here,
 * whatever the Cloud Sync setting or a session's tags say.
 */
export function isLocalOnlyDeployment(): boolean {
  return isAirgapEnabled();
}

/**
 * Our build: whether this process reaches the local Context API `droid daemon`
 * serves under Airgap Mode (its context store). Only the daemon sets the
 * variable, once it has bound (`advertiseLocalContextApi`), for itself and
 * the sessions it starts; `localContextApiOrigin()` always has a fallback, so
 * it cannot answer this. With it, a workstream's shared folder is a space in
 * that store, as on Prem, and shared context (tasks, comments, the
 * shared-context skill) stays on; without it (a plain `droid` from a shell)
 * Factory's local directory is the folder.
 */
export function hasLocalContextApi(): boolean {
  return (
    isLocalOnlyDeployment() &&
    process.env[LOCAL_CONTEXT_API_ORIGIN_ENV] !== undefined
  );
}

/**
 * Whether a workstream's shared folder must be a directory here: nothing
 * beyond this machine is reachable and no local Context API stands in for
 * Prem.
 */
export function usesLocalFolderOnly(): boolean {
  return isLocalOnlyDeployment() && !hasLocalContextApi();
}

function readMissionStorageSettings(): Pick<
  MissionStorageModeInputs,
  'premRouted' | 'cloudSessionSync'
> {
  if (isLocalOnlyDeployment()) {
    return { premRouted: false, cloudSessionSync: false };
  }
  return {
    premRouted: !!getCachedPremBaseHost(),
    // Airgap has no backend to sync with, so missions discover locally.
    cloudSessionSync:
      !isAirgapEnabled() &&
      (getSettingsService().getSettings().general?.cloudSessionSync ?? true),
  };
}

/**
 * Whether the backend lists this user's mission sessions on every machine:
 * through Prem, or with Cloud Sync on.
 */
export function canListMissionSessionsElsewhere(): boolean {
  const { premRouted, cloudSessionSync } = readMissionStorageSettings();
  return premRouted || cloudSessionSync;
}

/** Uses the already hydrated routing/settings state without a whoami request. */
export function getMissionStorageMode(
  identity: MissionV2SessionTagMetadata
): MissionStorageMode {
  if (isLocalOnlyDeployment()) return MissionStorageMode.SyncOffSingleMachine;
  return resolveMissionStorageMode({
    ...readMissionStorageSettings(),
    machines: isMissionV2Lead(identity) ? identity.machines : undefined,
    removedMachines: isMissionV2Lead(identity)
      ? identity.removedMachines
      : undefined,
    orchestratorComputerId:
      identity.kind === MissionV2SessionKind.Agent
        ? identity.orchestratorComputerId
        : undefined,
  });
}
