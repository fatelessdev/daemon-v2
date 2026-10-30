import { MissionV2SessionKind } from '@factory/common/session';

import { listMissionAgentTargets } from '@/services/mission-v2/agents';
import { MissionStorageMode } from '@/services/mission-v2/enums';
import { getMissionStorageMode } from '@/services/mission-v2/mode';
import { isListedMissionAgentActive } from '@/services/mission-v2/roster';
import type { MissionAgentRosterEntry } from '@/services/mission-v2/types';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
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

/**
 * The computer is routing state for the other tools, not something the
 * model addresses; agents are reached by session id only. The pull request
 * records and folder are for the TUI's roster.
 */
function toListedAgent({
  computerId: _computerId,
  pullRequestArtifacts: _pullRequestArtifacts,
  cwd: _cwd,
  ...agent
}: MissionAgentRosterEntry): ListAgentsResult['agents'][number] {
  return agent;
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
      allowedKinds: [MissionV2SessionKind.Orchestrator],
      action: async (identity) => {
        const roster = await listMissionAgentTargets(identity);
        if (parameters.includeArchived) {
          return {
            agents: roster.map(toListedAgent),
            // Only this machine's daemon lists archived sessions; the
            // server's listing leaves them out.
            ...(getMissionStorageMode(identity) !==
              MissionStorageMode.SyncOffSingleMachine && {
              archivedNote:
                "This workstream's agents are listed from the server, which leaves archived agents out; SendMessage still reaches one by its session id.",
            }),
          };
        }
        // Live state wins: an archived agent that works or waits on the
        // user is listed with the active ones.
        const active = roster.filter(
          (agent) => !agent.archived || isListedMissionAgentActive(agent)
        );
        const archived = roster.length - active.length;
        return {
          agents: active.map(toListedAgent),
          ...(archived > 0 && {
            archivedNote: `${archived} archived agent${archived === 1 ? '' : 's'}; pass includeArchived to list ${archived === 1 ? 'it' : 'them'}.`,
          }),
        };
      },
    });
  }
}
