import fs from 'fs';
import path from 'path';

import { TOOL_LLM_ID_LIST_AGENTS } from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';
import { readMissionAgentRoster } from '@factory/runtime/mission';
import { getMissionV2SpaceId } from '@factory/utils/session';

import { listMissionAgentTargets } from '@/services/mission-v2/agents';
import { getMissionLocalComputerId } from '@/services/mission-v2/machines';
import { isListedMissionAgentActive } from '@/services/mission-v2/roster';
import type { MissionAgentRosterEntry } from '@/services/mission-v2/types';
import { getSessionService } from '@/services/SessionService';
import { getSpaceLayout, isContextId } from '@/services/space-sync/layout';
import {
  readMissionSessionTags,
  runMissionTool,
} from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  ListAgentsInput,
  ListAgentsResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import type { MissionAgentRosterRecord } from '@factory/runtime/mission';

/**
 * Where the agent's transcript can be read on this machine: its own session
 * file when it runs here, otherwise the shared folder's copy when its
 * transcript is published there. With Cloud Sync off, an agent on another
 * machine has neither.
 */
function findTranscriptPath(
  sessionId: string,
  spaceId: string | undefined
): string | null {
  const sessionFile = getSessionService().getSessionTranscriptPath(sessionId);
  if (sessionFile) return sessionFile;
  if (!spaceId || !isContextId(spaceId)) return null;
  const copy = path.join(
    getSpaceLayout(spaceId).sessionsDir,
    `${sessionId}.jsonl`
  );
  return fs.existsSync(copy) ? copy : null;
}

/**
 * The computer is routing state for the other tools, not something the
 * model addresses; agents are reached by session id only. The pull request
 * records, folder, working state and usage are for the TUI's roster.
 */
function toListedAgent(
  {
    computerId: _computerId,
    templateId: _templateId,
    machineLabel: _machineLabel,
    pullRequestArtifacts: _pullRequestArtifacts,
    cwd: _cwd,
    workingState: _workingState,
    usage: _usage,
    ...agent
  }: MissionAgentRosterEntry,
  spaceId: string | undefined
): ListAgentsResult['agents'][number] {
  return {
    ...agent,
    transcriptPath: findTranscriptPath(agent.sessionId, spaceId),
  };
}

/**
 * The title an agent goes by: its session's own on this machine, where a
 * person's rename lands, when `checksLocalTitle` is set or the orchestrator
 * has no record of it; otherwise the title the orchestrator recorded. The
 * local lookup searches every project, so callers skip it for an agent
 * known to run elsewhere.
 */
function knownTitle({
  sessionId,
  record,
  checksLocalTitle,
}: {
  sessionId: string;
  record: MissionAgentRosterRecord | undefined;
  checksLocalTitle: boolean;
}): string | null {
  if (checksLocalTitle || !record) {
    const local = getSessionService().getSessionTitle(sessionId)?.trim();
    if (local) return local;
  }
  return record?.title || null;
}

/**
 * The server lists agents untitled when the organization stores no session
 * titles; this machine and the orchestrator's records still know them.
 */
async function withKnownTitles(
  missionId: string,
  roster: readonly MissionAgentRosterEntry[]
): Promise<MissionAgentRosterEntry[]> {
  if (roster.every((agent) => agent.title)) return [...roster];
  const recorded = readMissionAgentRoster(missionId);
  let localComputerId: string | undefined;
  try {
    localComputerId = await getMissionLocalComputerId();
  } catch (error) {
    // Unknown here, agents with a computer read as remote and use the record.
    logWarn("[Tool] ListAgents couldn't tell this machine's computer", {
      missionId,
      cause: error,
    });
  }
  return roster.map((agent) =>
    agent.title
      ? agent
      : {
          ...agent,
          title: knownTitle({
            sessionId: agent.sessionId,
            record: recorded.get(agent.sessionId),
            checksLocalTitle:
              agent.computerId === null || agent.computerId === localComputerId,
          }),
        }
  );
}

const LOCAL_ROSTER_NOTE =
  "The agent list couldn't be read, so these are the agents this orchestrator recorded on this machine. Their status is unknown, and archived agents are not marked.";

/**
 * The agents this orchestrator recorded on its own machine, standing in for
 * an agent list that couldn't be read. It knows each one's title and when it
 * spawned it, not how it is doing.
 */
function listRecordedAgents(missionId: string): ListAgentsResult['agents'] {
  return [...readMissionAgentRoster(missionId)].map(([sessionId, record]) => ({
    sessionId,
    // Where each agent runs is unknown here, so every one checks.
    title: knownTitle({ sessionId, record, checksLocalTitle: true }),
    status: null,
    waitingOn: 'unknown',
    createdAt: record.spawnedAt ?? null,
    updatedAt: null,
    fromLocalRoster: true,
  }));
}

export class ListAgentsExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  ListAgentsResult,
  never,
  ListAgentsInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: ListAgentsInput
  ): AsyncGenerator<DraftToolFeedback<ListAgentsResult>> {
    return runMissionTool(dependencies, {
      toolName: TOOL_LLM_ID_LIST_AGENTS,
      action: async (identity) => {
        let listed: MissionAgentRosterEntry[];
        try {
          listed = await listMissionAgentTargets(identity, {
            requireCompleteRoster: true,
            readLocalDaemon: true,
          });
        } catch (error) {
          const recorded = listRecordedAgents(identity.missionId);
          if (recorded.length === 0) throw error;
          logWarn('[Tool] ListAgents fell back to the local roster', {
            missionId: identity.missionId,
            cause: error,
          });
          return { agents: recorded, localRosterNote: LOCAL_ROSTER_NOTE };
        }
        const roster = await withKnownTitles(identity.missionId, listed);
        const spaceId = getMissionV2SpaceId(
          readMissionSessionTags(dependencies)
        );
        const list = (agents: MissionAgentRosterEntry[]) =>
          agents.map((agent) => toListedAgent(agent, spaceId));
        if (parameters.includeArchived) {
          return { agents: list(roster) };
        }
        // Live state wins: an archived agent that works or waits on the
        // user is listed with the active ones.
        const active = roster.filter(
          (agent) => !agent.archived || isListedMissionAgentActive(agent)
        );
        const archived = roster.length - active.length;
        return {
          agents: list(active),
          ...(archived > 0 && {
            archivedNote: `${archived} archived agent${archived === 1 ? '' : 's'}; pass includeArchived to list ${archived === 1 ? 'it' : 'them'}.`,
          }),
        };
      },
    });
  }
}
