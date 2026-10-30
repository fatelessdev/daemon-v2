import { useEffect, useState } from 'react';

import { logWarn } from '@factory/logging';

import {
  listDaemonMissionV2Sessions,
  readUnlistedMissionLeadTitles,
} from '@/services/mission-v2/agents';
import { canListMissionSessionsElsewhere } from '@/services/mission-v2/mode';
import { getMissionAgentLabels } from '@/services/mission-v2/roster';
import type { SessionMetadata } from '@/services/types';

const NO_LABELS: ReadonlyMap<string, string> = new Map();

/**
 * "agent · <mission>" for the listed sessions that are Missions 2.0 agents.
 * The local daemon is asked only when the list holds a mission session, and
 * again when the list's mission sessions or their titles change, since a
 * renamed lead renames its agents' labels. A lead on another machine is
 * named from the backend where it lists sessions on every machine.
 */
export function useMissionAgentLabels(
  sessions: readonly SessionMetadata[]
): ReadonlyMap<string, string> {
  const missionSessionsKey = sessions
    .filter((session) => session.isMissionV2)
    .map(({ id, title }) => JSON.stringify([id, title]))
    .sort()
    .join('\n');
  const [labels, setLabels] = useState(NO_LABELS);
  useEffect(() => {
    if (!missionSessionsKey) return undefined;
    let cancelled = false;
    listDaemonMissionV2Sessions().then(
      async (listed) => {
        if (cancelled) return;
        setLabels(getMissionAgentLabels(listed));
        if (!canListMissionSessionsElsewhere()) return;
        const leadTitles = await readUnlistedMissionLeadTitles(listed);
        if (!cancelled && leadTitles.size > 0) {
          setLabels(getMissionAgentLabels(listed, leadTitles));
        }
      },
      (error: unknown) => {
        logWarn('Could not label mission agents in the session list', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [missionSessionsKey]);
  return labels;
}
