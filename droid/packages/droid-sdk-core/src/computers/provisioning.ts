import { ProvisioningStepId, ProvisioningStepStatus } from './enums';

import type { Computer } from './types';

const PROVISIONING_STEP_OPTIONAL: Record<ProvisioningStepId, boolean> = {
  [ProvisioningStepId.CreateComputer]: false,
  [ProvisioningStepId.SetupUser]: false,
  [ProvisioningStepId.InstallDroidBinary]: false,
  [ProvisioningStepId.ConfigureEnvironment]: false,
  [ProvisioningStepId.ConfigureCredentials]: false,
  [ProvisioningStepId.SetupDroid]: false,
  [ProvisioningStepId.StartServices]: false,
  [ProvisioningStepId.CloneRepos]: false,
  [ProvisioningStepId.InstallDeps]: true,
};

export function isStepOptional(id: string): boolean {
  const knownId = Object.values(ProvisioningStepId).find(
    (candidate) => candidate === id
  );
  return knownId !== undefined && PROVISIONING_STEP_OPTIONAL[knownId];
}

/** Structural settlement only; callers retain their own status and wake policy. */
export function isProvisioningSettled(
  computer: Pick<Computer, 'provisioningSteps'> | undefined
): boolean {
  return (
    computer !== undefined &&
    (computer.provisioningSteps ?? []).every(
      (step) =>
        step.status === ProvisioningStepStatus.Completed ||
        (step.status === ProvisioningStepStatus.Failed &&
          isStepOptional(step.id))
    )
  );
}
