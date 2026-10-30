import { MissionV2SessionKind } from '@factory/common/session';
import { MetaError } from '@factory/logging/errors';
import { sanitizeSessionTitle } from '@factory/utils/session';

import { DelegationCore } from '@/services/delegation/DelegationCore';
import {
  findMissionSession,
  readDaemonMissionV2Session,
} from '@/services/mission-v2/agents';
import {
  recordMissionAgentTitle,
  wasMissionAgentRenamedByUser,
} from '@/services/mission-v2/agentTitles';
import { getMissionDelegationTarget } from '@/services/mission-v2/machines';
import { syncMissionSessionTitle } from '@/services/mission-v2/session';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type {
  RenameAgentInput,
  RenameAgentResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

async function renameAgent(
  identity: MissionV2SessionTagMetadata,
  dependencies: CliClientToolDependencies,
  parameters: RenameAgentInput
): Promise<RenameAgentResult> {
  const { agent } = await findMissionSession(identity, parameters.sessionId);
  if (!agent) {
    throw new MetaError(
      'RenameAgent renames agents; the orchestrator cannot rename itself.',
      { missionId: identity.missionId }
    );
  }
  const title = sanitizeSessionTitle(parameters.title).trim();
  // Its own machine has its title as a rename lands first, so only its title
  // tells a person's rename apart; the mission's listing may lag behind it.
  const core = new DelegationCore(
    await getMissionDelegationTarget(agent.computerId)
  );
  const machineTitle =
    (await readDaemonMissionV2Session(core, agent.sessionId))?.entry.title ??
    null;
  if (
    machineTitle &&
    wasMissionAgentRenamedByUser(
      identity.missionId,
      agent.sessionId,
      machineTitle
    )
  ) {
    throw new MetaError(
      `The user renamed agent ${agent.sessionId} to "${machineTitle}", so its title stays. Keep using that name.`,
      { missionId: identity.missionId, reason: 'agent_renamed_by_user' }
    );
  }
  const currentTitle = machineTitle ?? agent.title;
  if (
    currentTitle !== null &&
    sanitizeSessionTitle(currentTitle).trim() === title
  ) {
    return {
      sessionId: agent.sessionId,
      title,
      message: `Agent ${agent.sessionId} is already titled "${title}"; nothing changed.`,
    };
  }
  const { success } = await core.withController((controller) =>
    controller.renameSession(agent.sessionId, title)
  );
  if (!success) {
    throw new MetaError("The agent's machine did not rename it.", {
      missionId: identity.missionId,
      sessionId: agent.sessionId,
    });
  }
  dependencies.onSideEffectCommitted?.();
  recordMissionAgentTitle(identity.missionId, agent.sessionId, title);
  await syncMissionSessionTitle(agent.sessionId, title);
  return {
    sessionId: agent.sessionId,
    title,
    message: `Renamed agent ${agent.sessionId} to "${title}". Earlier messages keep the old name in their [From agent "..."] headers.`,
  };
}

export class RenameAgentExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  RenameAgentResult,
  never,
  RenameAgentInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: RenameAgentInput
  ): AsyncGenerator<DraftToolFeedback<RenameAgentResult>> {
    return runMissionTool(dependencies, {
      allowedKinds: [MissionV2SessionKind.Orchestrator],
      action: (identity) => renameAgent(identity, dependencies, parameters),
    });
  }
}
