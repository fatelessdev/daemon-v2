import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { getFlag } from '@factory/runtime/feature-flags';

import { startAgentHostMemoryDiagnostics } from '@/exec/agentHostTelemetry';
import {
  createProcessDroidAgentHostFactory,
  RoutingDroidAgentHost,
} from '@/exec/RoutingDroidAgentHost';
import type { InProcessDroidAgentHostFactory } from '@/exec/types';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';

import type {
  DroidAgentHost,
  DroidAgentHostFactory,
  DroidAgentHostOptions,
} from '@factory/daemon-core/same-process';

const processHostFactory: DroidAgentHostFactory =
  createProcessDroidAgentHostFactory;

let factory = Promise.resolve<DroidAgentHostFactory>(processHostFactory);

// One spare per process. The module behind it is the agent runtime itself,
// so it is loaded by the first host that connects or the spare warm-up,
// never by resolving the factory the daemon core is handed at startup.
let inProcessFactory: Promise<InProcessDroidAgentHostFactory> | undefined;

function getInProcessFactory(): Promise<InProcessDroidAgentHostFactory> {
  inProcessFactory ??= import('@/exec/AsyncTaskJsonRpcDroidHost').then(
    ({ createDroidAgentHostFactory }) => createDroidAgentHostFactory()
  );
  return inProcessFactory;
}

const inProcessHostFactory: DroidAgentHostFactory = (
  options: DroidAgentHostOptions
): DroidAgentHost =>
  new RoutingDroidAgentHost(options, async (launch, signal) =>
    (await getInProcessFactory()).acquire(launch, signal)
  );

export function resolveDaemonAgentHostFactory(): DroidAgentHostFactory {
  if (!getFlag(FactoryFeatureFlags.SharedProcessAgents)) {
    startAgentHostMemoryDiagnostics('subprocess');
    return processHostFactory;
  }
  startAgentHostMemoryDiagnostics('shared_process');
  return inProcessHostFactory;
}

/**
 * Keep one connected in-process host ready for the daemon's own runtime
 * identity, the daemon's working directory, so its first session claims a
 * runtime instead of building one. No-op while in-process hosting is gated
 * off.
 */
export async function warmDaemonAgentHost(): Promise<void> {
  if (!getFlag(FactoryFeatureFlags.SharedProcessAgents)) {
    return;
  }
  const inProcess = await getInProcessFactory();
  // The daemon owns the process, so its identity is the process working
  // directory, never an ambient agent scope's.
  await inProcess.warmSpare({ cwd: getOwnedProcessHost().cwd() });
}

/** Retire the spare host; never instantiates the factory to do so. */
export async function disposeDaemonAgentHosts(): Promise<void> {
  await (await inProcessFactory)?.dispose();
}

export function configureDaemonAgentHostFactory(
  configuredFactory: Promise<DroidAgentHostFactory>
): void {
  factory = configuredFactory;
}

export function getDaemonAgentHostFactory(): Promise<DroidAgentHostFactory> {
  return factory;
}

/**
 * The Task subagents a session started, from this machine's Task ledger,
 * which loads on first use rather than at daemon startup.
 */
export async function listSubagentSessionIds(
  parentSessionId: string
): Promise<string[]> {
  const { getTaskSubagentSessionIds } =
    await import('@/services/task-invocations/taskInvocationStore');
  return getTaskSubagentSessionIds(parentSessionId);
}
