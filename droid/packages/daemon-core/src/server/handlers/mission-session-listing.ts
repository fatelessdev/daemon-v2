import { logInfo, logWarn } from '@factory/logging';
import {
  listMissionArtifactSessionIds,
  mergeLocalMissionEntries,
} from '@factory/runtime/mission';
import { calculateRepoLevel } from '@factory/utils/agentReadiness';
import { getMissionSessionRoleFromTags } from '@factory/utils/session';

import type {
  LocalMissionSessionsPage,
  MissionReadinessLevelLookup,
  MissionSessionIndexEntry,
  SessionIndexEntry,
} from './types';
import type { FactoryAgentReadinessReport } from '@factory/common/agentReadiness';
import type { FactoryMissionArtifactMetadata } from '@factory/common/session';

const MISSION_READINESS_REPORT_TIMEOUT_MS = 5000;

interface AgentReadinessReportsResponse {
  reports: FactoryAgentReadinessReport[];
}

/** Applies the list-sessions mission filter to a single session. */
export function shouldIncludeMissionSession(
  isMissionSession: boolean,
  missionSessionsFilter: boolean | undefined
): boolean {
  if (missionSessionsFilter === undefined) {
    return true;
  }
  return missionSessionsFilter ? isMissionSession : !isMissionSession;
}

/**
 * Builds the authoritative local mission listing by merging persisted mission
 * artifacts with orchestrator-tagged session summaries. Artifact-only missions
 * remain visible for legacy sessions, while a known non-mission tag state
 * suppresses stale artifacts after a session exits mission mode.
 */
export function listLocalMissionSessionsPage({
  missionsDir,
  sessionsById,
  readMissionMetadata,
  missionStateFilter,
  endBefore,
  limit,
}: {
  missionsDir: string;
  sessionsById: ReadonlyMap<string, SessionIndexEntry>;
  readMissionMetadata: (
    sessionId: string
  ) => FactoryMissionArtifactMetadata | undefined;
  missionStateFilter: ReadonlySet<FactoryMissionArtifactMetadata['state']>;
  endBefore?: number;
  limit: number;
}): LocalMissionSessionsPage {
  const missionEntries: MissionSessionIndexEntry[] = mergeLocalMissionEntries({
    artifactSessionIds: listMissionArtifactSessionIds(missionsDir),
    readMissionMetadata,
    sessions: Array.from(sessionsById.values()).map((session) => ({
      ...session,
      role:
        session.tags !== undefined
          ? { known: true, role: getMissionSessionRoleFromTags(session.tags) }
          : { known: false },
      updatedAtMs: session.mtime,
    })),
  })
    .filter(
      ({ mission }) =>
        missionStateFilter.size === 0 || missionStateFilter.has(mission.state)
    )
    .map(({ mission, session, sessionId, updatedAtMs }) => ({
      ...(session ?? { sessionId, mtime: 0 }),
      mtime: updatedAtMs,
      mission,
    }));
  const sortedEntries = missionEntries.sort((a, b) => b.mtime - a.mtime);
  const paginatedEntries =
    endBefore === undefined
      ? sortedEntries
      : sortedEntries.filter((entry) => entry.mtime < endBefore * 1000);

  const boundaryEntry = paginatedEntries[limit - 1];
  let pageSize = Math.min(limit, paginatedEntries.length);
  if (boundaryEntry) {
    const boundarySecond = Math.floor(boundaryEntry.mtime / 1000);
    for (let index = pageSize; index < paginatedEntries.length; index++) {
      const entry = paginatedEntries[index];
      if (entry === undefined) break;
      if (Math.floor(entry.mtime / 1000) !== boundarySecond) break;
      pageSize += 1;
    }
  }

  return {
    // Include one extra entry so the caller can detect another page.
    entries: paginatedEntries.slice(0, pageSize + 1),
    pageSize,
  };
}

/**
 * Fetches the most recent agent readiness report for a repo and derives its
 * achieved readiness level. Fails open: missing API client or lookup failures
 * yield `{ ok: false }` so readiness gating is skipped instead of blocking.
 */
export async function fetchMissionReadinessLevel(
  repoUrl: string
): Promise<MissionReadinessLevelLookup> {
  try {
    const { getApiClient } = await import('../../services/ApiClient');
    const apiClient = getApiClient();
    if (!apiClient) {
      logInfo('[Daemon] Skipping mission readiness report evaluation', {
        reason: 'no_api_client',
      });
      return { ok: false };
    }
    const query = new URLSearchParams({
      repoUrl,
      limit: '1',
    });
    const response = await apiClient.request<AgentReadinessReportsResponse>(
      `/api/organization/agent-readiness-reports?${query}`,
      {
        method: 'GET',
        signal: AbortSignal.timeout(MISSION_READINESS_REPORT_TIMEOUT_MS),
      }
    );
    const report = response.data.reports[0];
    return {
      ok: true,
      level: report ? calculateRepoLevel(report).achievedLevel : undefined,
    };
  } catch (error) {
    logWarn('[Daemon] Failed to evaluate Mission readiness report', {
      cause: error,
    });
    return { ok: false };
  }
}
