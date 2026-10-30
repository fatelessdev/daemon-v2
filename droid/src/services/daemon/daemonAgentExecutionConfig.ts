import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { getFlag } from '@factory/runtime/feature-flags';

import { startAgentHostMemoryDiagnostics } from '@/exec/agentHostTelemetry';
import { createProcessDroidAgentHostFactory } from '@/exec/RoutingDroidAgentHost';

import type { DroidAgentHostFactory } from '@factory/daemon-core/same-process';

const processHostFactory: DroidAgentHostFactory =
  createProcessDroidAgentHostFactory;

let factory = Promise.resolve<DroidAgentHostFactory>(processHostFactory);

export async function resolveDaemonAgentHostFactory(): Promise<DroidAgentHostFactory> {
  if (!getFlag(FactoryFeatureFlags.SharedProcessAgents)) {
    startAgentHostMemoryDiagnostics('subprocess');
    return processHostFactory;
  }
  startAgentHostMemoryDiagnostics('shared_process');
  const { createDroidAgentHostFactory } =
    await import('@/exec/AsyncTaskJsonRpcDroidHost');
  return createDroidAgentHostFactory();
}

export function configureDaemonAgentHostFactory(
  configuredFactory: Promise<DroidAgentHostFactory>
): void {
  factory = configuredFactory;
}

export function getDaemonAgentHostFactory(): Promise<DroidAgentHostFactory> {
  return factory;
}
