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
