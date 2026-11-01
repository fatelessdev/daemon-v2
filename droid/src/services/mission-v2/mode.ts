import {
  MissionMachineTargetKind,
  MissionV2SessionKind,
} from '@factory/common/session';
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
  orchestratorComputerId,
}: MissionStorageModeInputs): MissionStorageMode {
  if (premRouted || cloudSessionSync) return MissionStorageMode.PremOrSyncOn;
  return orchestratorComputerId !== undefined ||
    machines?.some(
      (machine) => machine.target.kind !== MissionMachineTargetKind.Local
    )
    ? MissionStorageMode.SyncOffMultiMachine
    : MissionStorageMode.SyncOffSingleMachine;
}

function readMissionStorageSettings(): Pick<
  MissionStorageModeInputs,
  'premRouted' | 'cloudSessionSync'
> {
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
  return resolveMissionStorageMode({
    ...readMissionStorageSettings(),
    machines:
      identity.kind === MissionV2SessionKind.Orchestrator
        ? identity.machines
        : undefined,
    orchestratorComputerId:
      identity.kind === MissionV2SessionKind.Agent
        ? identity.orchestratorComputerId
        : undefined,
  });
}
