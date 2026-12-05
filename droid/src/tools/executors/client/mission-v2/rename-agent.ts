import { JsonRpcRequestError } from '@factory/daemon-sdk';
import { TOOL_LLM_ID_RENAME_AGENT } from '@factory/droid-sdk-core/protocol/tools';
import { MetaError } from '@factory/logging/errors';
import { sanitizeSessionTitle } from '@factory/utils/session';

import { DelegationCore } from '@/services/delegation/DelegationCore';
import {
  findMissionSession,
  readDaemonMissionV2Session,
} from '@/services/mission-v2/agents';
import {
  dropMissionAgentTitleRequest,
  recordMissionAgentTitle,
  recordMissionAgentTitleRequest,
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

/**
 * Whether the agent's machine now has `title`, read afresh after a call
 * whose answer was lost; false when the machine can't be read either.
 */
async function hasMachineTitle(
  target: string | undefined,
  sessionId: string,
  title: string
): Promise<boolean> {
  try {
    const listed = await readDaemonMissionV2Session(
      new DelegationCore(target),
      sessionId
    );
    return (
      listed?.entry.title != null &&
      sanitizeSessionTitle(listed.entry.title).trim() === title
    );
  } catch {
    // The rename's own error is the one the caller reports.
    return false;
  }
}

/** Records a rename that landed on the agent's machine and lists it. */
async function commitRename(
  identity: MissionV2SessionTagMetadata,
  dependencies: CliClientToolDependencies,
  sessionId: string,
  title: string
): Promise<void> {
  dependencies.onSideEffectCommitted?.();
  recordMissionAgentTitle(identity.missionId, sessionId, title);
  await syncMissionSessionTitle(sessionId, title);
}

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
  const target = await getMissionDelegationTarget(agent.computerId);
  const core = new DelegationCore(target);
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
    if (
      agent.title !== null &&
      sanitizeSessionTitle(agent.title).trim() === title
    ) {
      return {
        sessionId: agent.sessionId,
        title,
        message: `Agent ${agent.sessionId} is already titled "${title}"; nothing changed.`,
      };
    }
    // A rename whose answer was lost landed on the agent's machine but was
    // never recorded or sent to the mission's listing.
    await commitRename(identity, dependencies, agent.sessionId, title);
    return {
      sessionId: agent.sessionId,
      title,
      message: `Agent ${agent.sessionId} already had the title "${title}" on its machine; ListAgents now shows it too.`,
    };
  }
  recordMissionAgentTitleRequest(identity.missionId, agent.sessionId, title);
  let success: boolean;
  try {
    ({ success } = await core.withController((controller) =>
      controller.renameSession(agent.sessionId, title)
    ));
  } catch (error) {
    // A connection that drops mid-call loses the answer to a rename that may
    // have landed; the agent's machine says whether it did.
    if (!(await hasMachineTitle(target, agent.sessionId, title))) {
      // An error the machine answered with means nothing landed there. A
      // dropped connection can leave the rename queued to land after this
      // read, so its request is kept until a later read shows it didn't.
      if (error instanceof JsonRpcRequestError) {
        dropMissionAgentTitleRequest(identity.missionId, agent.sessionId);
      }
      throw error;
    }
    success = true;
  }
  if (!success) {
    dropMissionAgentTitleRequest(identity.missionId, agent.sessionId);
    throw new MetaError("The agent's machine did not rename it.", {
      missionId: identity.missionId,
      sessionId: agent.sessionId,
    });
  }
  await commitRename(identity, dependencies, agent.sessionId, title);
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
      toolName: TOOL_LLM_ID_RENAME_AGENT,
      action: (identity) => renameAgent(identity, dependencies, parameters),
    });
  }
}
