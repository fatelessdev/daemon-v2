import { MissionV2SessionKind } from '@factory/common/session';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import {
  isMissionV2Lead,
  MissionMachineTargetKind,
} from '@factory/droid-sdk-core/protocol/session';
import { LOCAL_CONTEXT_API_ORIGIN_ENV } from '@factory/daemon-core/context-store/origin';
import { EnvironmentVariable } from '@factory/environment/constants';
import { getCachedPremBaseHost } from '@factory/runtime/auth';

import { getEnv, isAirgapEnabled } from '@/environment';
import { getAgentEnvironmentVariable } from '@/runtime/agent/AgentRuntimeScope';
import { MissionStorageMode } from '@/services/mission-v2/enums';
import type {
  MissionLeadMachineLists,
  MissionStorageModeInputs,
} from '@/services/mission-v2/types';
import { getSettingsService } from '@/services/SettingsService';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type { MissionV2LeadTagMetadata } from '@factory/droid-sdk-core/protocol/session';

/**
 * Whether a lead's machine lists name a machine other than its own. Removed
 * machines count, so removing the last one never hides its agents.
 */
export function listsMachineElsewhere({
  machines,
  removedMachines,
}: MissionLeadMachineLists): boolean {
  return [...(machines ?? []), ...(removedMachines ?? [])].some(
    (machine) => machine.target.kind !== MissionMachineTargetKind.Local
  );
}

/**
 * Selects one discovery/storage source; local-only missions never need HTTP.
 * A lead decides by its own machine lists, and so does an agent naming a
 * computer whose lead is found where it runs. Agents naming no computer
 * read as one machine. An agent whose lead is not found reads as one machine
 * when it runs on the computer it names, where its lead was when it was
 * spawned, and otherwise as more than one.
 */
export function resolveMissionStorageMode({
  premRouted,
  cloudSessionSync,
  identity,
  readLead,
  runsOnNamedComputer,
}: MissionStorageModeInputs): MissionStorageMode {
  if (premRouted || cloudSessionSync) return MissionStorageMode.PremOrSyncOn;
  if (
    identity.kind === MissionV2SessionKind.Agent &&
    identity.orchestratorComputerId === undefined
  ) {
    return MissionStorageMode.SyncOffSingleMachine;
  }
  const lead = isMissionV2Lead(identity) ? identity : readLead();
  if (lead) {
    return listsMachineElsewhere(lead)
      ? MissionStorageMode.SyncOffMultiMachine
      : MissionStorageMode.SyncOffSingleMachine;
  }
  return runsOnNamedComputer()
    ? MissionStorageMode.SyncOffSingleMachine
    : MissionStorageMode.SyncOffMultiMachine;
}

/**
 * Whether `agent`, on `machineId`, runs on the computer its tag names.
 * Another machine's daemon is reached by its computer's id. This machine's
 * sessions run as the computer this process's environment names: a Factory
 * computer's, or the one the Remote Control daemon that started it serves.
 * A daemon that names none is reachable from no other machine, so every
 * agent on it was spawned there, beside its lead.
 */
function isOnNamedComputer(
  agent: MissionV2SessionTagMetadata,
  machineId: string
): boolean {
  if (agent.kind !== MissionV2SessionKind.Agent) return false;
  if (machineId !== LOCAL_MACHINE_ID) {
    return agent.orchestratorComputerId === machineId;
  }
  const computerId =
    getEnv().extras.remoteMachineId ??
    getAgentEnvironmentVariable(EnvironmentVariable.FACTORY_COMPUTER_ID);
  return (
    computerId === undefined || computerId === agent.orchestratorComputerId
  );
}

/**
 * The lead of `identity`'s workstream on the machine the agent runs on, with
 * `readIdentity` reading a session's identity there: this machine's saved
 * sessions for an agent here, or the listing of its daemon for one on
 * another machine. A lead is its own lead, and an agent's is the
 * lead under its mission id. A lead's session is saved where the
 * lead runs, so this holds whatever becomes of a computer registration.
 * Undefined for an agent whose lead is not among those sessions.
 */
export function findMissionLead(
  identity: MissionV2SessionTagMetadata,
  readIdentity: (sessionId: string) => MissionV2SessionTagMetadata | undefined
): MissionV2LeadTagMetadata | undefined {
  if (isMissionV2Lead(identity)) return identity;
  const lead = readIdentity(identity.missionId);
  return isMissionV2Lead(lead) && lead.missionId === identity.missionId
    ? lead
    : undefined;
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

/**
 * The storage mode of the workstream of `identity`, whose lead `readLead`
 * looks up as {@link findMissionLead} finds it on `machineId`, from the
 * already hydrated routing and settings state without a whoami request.
 * Without `machineId`, where nothing could be read, an agent whose lead is
 * not found reads as more than one machine.
 */
export function getMissionStorageMode(
  identity: MissionV2SessionTagMetadata,
  readLead: () => MissionV2LeadTagMetadata | undefined,
  machineId?: string
): MissionStorageMode {
  if (isLocalOnlyDeployment()) return MissionStorageMode.SyncOffSingleMachine;
  return resolveMissionStorageMode({
    ...readMissionStorageSettings(),
    identity,
    readLead,
    runsOnNamedComputer: () =>
      machineId !== undefined && isOnNamedComputer(identity, machineId),
  });
}
