import {
  MissionAgentAttentionKind,
  MissionV2SessionKind,
} from '@factory/common/session';
import { MetaError } from '@factory/logging/errors';

import { DelegationCore } from '@/services/delegation/DelegationCore';
import {
  findMissionSession,
  readDaemonMissionV2Session,
} from '@/services/mission-v2/agents';
import { syncMissionAgentArchive } from '@/services/mission-v2/archive';
import { getMissionDelegationTarget } from '@/services/mission-v2/machines';
import { isListedMissionAgentActive } from '@/services/mission-v2/roster';
import type { ListedMissionV2Session } from '@/services/mission-v2/types';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type {
  ArchiveAgentResult,
  InterruptAgentInput,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

/**
 * Why the agent can't be archived now, or undefined when it can, from its
 * own machine's listing and its worker's current background work count. A
 * session with no worker there runs nothing.
 */
function getBusyReason(
  { entry, open }: ListedMissionV2Session,
  backgroundWorkCount: number | undefined
): string | undefined {
  if (entry.waitingOn === MissionAgentAttentionKind.Permission) {
    return 'it is waiting for a tool approval';
  }
  if (entry.waitingOn === MissionAgentAttentionKind.AskUser) {
    return 'it is waiting for the user to answer a question';
  }
  if (entry.waitingOn === 'unknown') {
    return "its pending prompts couldn't be read";
  }
  if (isListedMissionAgentActive(entry)) {
    return 'it is still working, or a subagent it started is';
  }
  if (!open) return undefined;
  if (backgroundWorkCount === undefined) {
    return "its machine runs an older Droid that doesn't report background commands and Scripts, so it can't be confirmed idle";
  }
  if (backgroundWorkCount > 0) {
    return 'a background command, Script or subagent it started is still running';
  }
  return undefined;
}

/**
 * The agent's machine for the daemon calls, or `gone` when its computer no
 * longer exists or never finished provisioning, so no daemon can run it.
 */
async function resolveAgentMachine(
  computerId: string | null
): Promise<{ gone: true } | { gone: false; target: string | undefined }> {
  try {
    return {
      gone: false,
      target: await getMissionDelegationTarget(computerId),
    };
  } catch (error) {
    if (
      error instanceof MetaError &&
      (error.metadata?.reason === 'unknown_computer' ||
        error.metadata?.reason === 'computer_provisioning_failed')
    ) {
      return { gone: true };
    }
    throw error;
  }
}

async function archiveAgent(
  identity: MissionV2SessionTagMetadata,
  dependencies: CliClientToolDependencies,
  parameters: InterruptAgentInput
): Promise<ArchiveAgentResult> {
  const { agent } = await findMissionSession(identity, parameters.sessionId);
  if (!agent) {
    throw new MetaError(
      'ArchiveAgent archives agents; the orchestrator cannot archive itself.',
      { missionId: identity.missionId }
    );
  }
  const label = agent.title
    ? `${agent.sessionId} ("${agent.title}")`
    : agent.sessionId;
  if (agent.archived) {
    return {
      sessionId: agent.sessionId,
      message: `Agent ${label} is already archived.`,
    };
  }
  const machine = await resolveAgentMachine(agent.computerId);
  if (machine.gone) {
    // No daemon is left to run the agent, so only its record is archived.
    const sync = await syncMissionAgentArchive(identity, agent.sessionId, {
      archived: true,
    });
    if (!sync.synced) {
      throw new MetaError(
        `Can't archive agent ${label}: its computer no longer exists, and the server refused the archive: ${sync.reason}`,
        { missionId: identity.missionId, reason: 'agent_archive_not_synced' }
      );
    }
    dependencies.onSideEffectCommitted?.();
    return {
      sessionId: agent.sessionId,
      message: `Archived agent ${label}, whose computer no longer exists. ListAgents leaves it out.`,
    };
  }
  // The idle check needs the agent's live state, so its machine is reached
  // even when that wakes a paused computer; one that can't be reached fails
  // the call with the connection's reason.
  const core = new DelegationCore(machine.target);
  const listed = await readDaemonMissionV2Session(core, agent.sessionId);
  if (!listed) {
    throw new MetaError(
      `Can't archive agent ${label}: its machine no longer has the session.`,
      { missionId: identity.missionId, reason: 'agent_session_missing' }
    );
  }
  if (listed.archived) {
    // Written again in case an earlier archive's server write failed.
    const sync = await syncMissionAgentArchive(identity, agent.sessionId, {
      archived: true,
    });
    return {
      sessionId: agent.sessionId,
      message: sync.synced
        ? `Agent ${label} is already archived.`
        : `Agent ${label} is already archived on its machine, but the server refused the archive (${sync.reason}), so the workstream's list may still show it.`,
    };
  }
  // The count the listing has is from when the agent last went idle, so it
  // can still hold work that ended since, such as a background command that
  // exited without a completion wake. Loading the open session counts it
  // afresh.
  const backgroundWorkCount = listed.open
    ? (await core.loadSession({ sessionId: agent.sessionId, messageLimit: 1 }))
        .backgroundWork
    : 0;
  const busyReason = getBusyReason(listed, backgroundWorkCount);
  if (busyReason) {
    throw new MetaError(
      `Can't archive agent ${label}: ${busyReason}. Archive only an agent that is idle with nothing pending.`,
      { missionId: identity.missionId, reason: 'agent_busy' }
    );
  }
  // The daemon refuses a session that started working since the check.
  await core.withController((controller) =>
    controller.archiveSession(agent.sessionId, { force: false })
  );
  dependencies.onSideEffectCommitted?.();
  const sync = await syncMissionAgentArchive(identity, agent.sessionId, {
    archived: true,
  });
  return {
    sessionId: agent.sessionId,
    message: sync.synced
      ? `Archived agent ${label}. ListAgents leaves it out, and SendMessage to it restores it.`
      : `Archived agent ${label} on its machine, but the server refused the archive (${sync.reason}), so the workstream's list may still show it. SendMessage to it restores it.`,
  };
}

export class ArchiveAgentExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  ArchiveAgentResult,
  never,
  InterruptAgentInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: InterruptAgentInput
  ): AsyncGenerator<DraftToolFeedback<ArchiveAgentResult>> {
    return runMissionTool(dependencies, {
      allowedKinds: [MissionV2SessionKind.Orchestrator],
      action: (identity) => archiveAgent(identity, dependencies, parameters),
    });
  }
}
