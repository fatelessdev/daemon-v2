import { DEFAULT_MISSION_ORCHESTRATOR_COMPACTION_TOKEN_LIMIT } from '@factory/common/api/user';

import { missionMachineTargetKey } from './machineLabels';

import type {
  UserMissionDefaultSettings,
  UserMissionMachine,
} from '@factory/common/api/user';

/**
 * The budget an orchestrator compacts at. One place for the fallback, so
 * the settings page and the running orchestrator agree on it.
 */
export function resolveMissionOrchestratorCompactionTokenLimit(
  settings?: Pick<
    UserMissionDefaultSettings,
    'orchestratorCompactionTokenLimit'
  > | null
): number {
  return (
    settings?.orchestratorCompactionTokenLimit ??
    DEFAULT_MISSION_ORCHESTRATOR_COMPACTION_TOKEN_LIMIT
  );
}

/** Whether two lists would store the same machines in the same order. */
export function sameUserMissionMachines(
  a: readonly UserMissionMachine[],
  b: readonly UserMissionMachine[]
): boolean {
  return (
    a.length === b.length &&
    a.every((machine, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        machine.description === other.description &&
        missionMachineTargetKey(machine.target) ===
          missionMachineTargetKey(other.target)
      );
    })
  );
}
