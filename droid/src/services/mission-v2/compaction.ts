import { MissionV2SessionKind } from '@factory/common/session';
import { resolveMissionOrchestratorCompactionTokenLimit } from '@factory/utils/mission';
import { getMissionV2SessionTagMetadata } from '@factory/utils/session';

import { getCachedMissionDefaults } from '@/api/missionDefaults';
import { getSessionService } from '@/services/SessionService';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

let currentSessionTags: (() => SessionTag[] | undefined) | undefined;

/**
 * The session service registers the live tags of the current session here;
 * the settings service cannot import it, and the tags must be read at check
 * time because a session becomes an orchestrator after it is created.
 */
export function setMissionSessionTagsSource(
  source: (() => SessionTag[] | undefined) | undefined
): void {
  currentSessionTags = source;
}

/**
 * The compaction budget of a Missions 2.0 orchestrator, in context tokens,
 * read live from the user's mission defaults so a change applies on the next
 * check; undefined for every other session.
 */
export function getMissionOrchestratorCompactionTokenLimit(
  /** Daemon, airgapped: the budget saved in settings, no backend to ask. */
  localLimit?: number
): number | undefined {
  const identity = getMissionV2SessionTagMetadata(currentSessionTags?.());
  if (identity?.kind !== MissionV2SessionKind.Orchestrator) return undefined;
  const sessionLimit = getSessionService().getOrchestratorCompactionTokenLimit?.();
  if (sessionLimit !== undefined) {
    return resolveMissionOrchestratorCompactionTokenLimit({
      orchestratorCompactionTokenLimit: sessionLimit,
    });
  }
  return resolveMissionOrchestratorCompactionTokenLimit(
    getCachedMissionDefaults() ?? {
      orchestratorCompactionTokenLimit: localLimit,
    }
  );
}
