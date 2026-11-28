import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { MissionV2SessionKind } from '@factory/common/session';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';

import { isHackbotAirgapSession } from '@/sandbox/hackbotAirgap';
import {
  createListenerConfig,
  createLocalListenerConfig,
  getListenerOpeningPrompt,
  getLocalListenerOpeningPrompt,
  requireMissionSpaceId,
} from '@/services/mission-v2/listeners';
import { resolveSpawnAgentMachine } from '@/services/mission-v2/machines';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import { spawnMissionAgent } from '@/tools/executors/client/mission-v2/spawn-agent';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import { generateUUID } from '@/utils/uuid';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type {
  CreateListenerInput,
  CreateListenerResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

async function createListener({
  identity,
  dependencies,
  parameters,
}: {
  identity: MissionV2SessionTagMetadata;
  dependencies: CliClientToolDependencies;
  parameters: CreateListenerInput;
}): Promise<CreateListenerResult> {
  const localAirgap = isHackbotAirgapSession();
  if (!localAirgap && !getFlag(FactoryFeatureFlags.Listeners)) {
    throw new MetaError('Listeners are not enabled for this workstream.', {
      reason: 'listeners_disabled',
    });
  }
  if (identity.kind !== MissionV2SessionKind.Orchestrator) {
    throw new MetaError(
      'Only the workstream orchestrator can create listeners'
    );
  }
  // An unknown target fails here, before a config is published for a
  // listener that could never start.
  resolveSpawnAgentMachine({
    machines: identity.machines,
    defaultMachineLabel: identity.defaultMachineLabel,
    target: parameters.target,
  });
  // The listener id is the listener's session id, and the listener's tag
  // must carry it from spawn on, so the id exists before the session does.
  const listenerId = generateUUID();
  if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
  let slug: string;
  let openingPrompt: string;
  if (localAirgap) {
    const local = await createLocalListenerConfig({
      cwd: dependencies.workingDirectoryFullPath,
      listenerId,
      name: parameters.name,
      description: parameters.goal,
    });
    slug = local.slug;
    openingPrompt = getLocalListenerOpeningPrompt({
      listenerId,
      slug,
      name: parameters.name,
      goal: parameters.goal,
      dir: local.dir,
    });
  } else {
    const spaceId = await requireMissionSpaceId(identity);
    if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
    const remote = await createListenerConfig({
      spaceId,
      listenerId,
      name: parameters.name,
      description: parameters.goal,
    });
    slug = remote.slug;
    openingPrompt = getListenerOpeningPrompt({
      listenerId,
      slug,
      name: parameters.name,
      goal: parameters.goal,
    });
  }
  dependencies.onSideEffectCommitted?.();
  await spawnMissionAgent({
    identity,
    dependencies,
    title: parameters.name,
    prompt: openingPrompt,
    target: parameters.target,
    sessionId: listenerId,
    listenerId,
  });
  return { listenerId, slug };
}

export class CreateListenerExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  CreateListenerResult,
  never,
  CreateListenerInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: CreateListenerInput
  ): AsyncGenerator<DraftToolFeedback<CreateListenerResult>> {
    return runMissionTool(dependencies, {
      allowedKinds: [MissionV2SessionKind.Orchestrator],
      action: (identity) =>
        createListener({ identity, dependencies, parameters }),
    });
  }
}
