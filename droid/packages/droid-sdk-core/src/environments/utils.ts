import { SANDBOX_ENVIRONMENT_REPOSITORY_SCRIPTS_MAX_BYTES } from './constants';
import { SandboxEnvironmentStatus } from './enums';

import type { SandboxEnvironment } from './types';

/** Preserve an explicitly empty launch-authorized repository snapshot. */
export function getSandboxEnvironmentLaunchRepositories(
  environment: Pick<SandboxEnvironment, 'activeRepositories' | 'repositories'>
): SandboxEnvironment['repositories'] {
  return environment.activeRepositories ?? environment.repositories;
}

/** Fall back to the desired source only when no active snapshot exists. */
export function getSandboxEnvironmentLaunchSource(
  environment: Pick<SandboxEnvironment, 'activeSource' | 'source'>
): SandboxEnvironment['source'] {
  return environment.activeSource ?? environment.source;
}

export function isSandboxEnvironmentLaunchable(
  environment: Pick<SandboxEnvironment, 'status' | 'activeSource' | 'source'>
): boolean {
  return (
    environment.status === SandboxEnvironmentStatus.Ready &&
    getSandboxEnvironmentLaunchSource(environment).unavailable !== true
  );
}

const repositoryScriptEncoder = new TextEncoder();

export function repositoryScriptBudgetError(
  rows: readonly { script: string; check?: string | null }[]
) {
  let bytes = 0;
  for (const { script, check } of rows) {
    bytes +=
      repositoryScriptEncoder.encode(script).length +
      repositoryScriptEncoder.encode(check ?? '').length;
    if (bytes > SANDBOX_ENVIRONMENT_REPOSITORY_SCRIPTS_MAX_BYTES)
      return `Repository setup scripts and checks must total at most ${SANDBOX_ENVIRONMENT_REPOSITORY_SCRIPTS_MAX_BYTES / 1024} KiB.`;
  }
}
