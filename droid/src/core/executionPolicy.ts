import { MetaError } from '@factory/logging/errors';

import type { ExecutionPolicy } from '@/core/types';

function createLiveExecutionPolicy(): ExecutionPolicy {
  return {
    decideToolExecution: ({ toolInput }) => ({ kind: 'live', toolInput }),
    allowsLoopGeneratedTurns: () => true,
  };
}

/** Production behavior: execute every tool live and deliver every wake. */
export const LIVE_EXECUTION_POLICY: ExecutionPolicy =
  createLiveExecutionPolicy();

let installedPolicy: ExecutionPolicy | undefined;

/**
 * Installs the process-wide execution policy. Must run before the
 * application loads so no tool can execute before the policy is active.
 */
export function installExecutionPolicy(policy: ExecutionPolicy): void {
  if (installedPolicy !== undefined) {
    throw new MetaError('Execution policy is already installed');
  }
  installedPolicy = policy;
}

/** The active execution policy; live behavior until a harness installs one. */
export function getExecutionPolicy(): ExecutionPolicy {
  return installedPolicy ?? LIVE_EXECUTION_POLICY;
}
