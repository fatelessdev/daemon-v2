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
 * suppresses stale artifacts after a session exits mission mode. A mission
 * whose session the caller filtered out (archived, another organization)
 * stays hidden with it rather than being listed as artifact-only.
 */
export async function listLocalMissionSessionsPage({
  missionsDir,
  sessionsById,
  emptySessionsById,
  hiddenSessionIds,
  readMissionMetadata,
  missionStateFilter,
  includeSession,
  endBefore,
  limit,
}: {
  missionsDir: string;
  sessionsById: ReadonlyMap<string, SessionIndexEntry>;
  /**
   * Sessions with no messages yet. One is listed only when it has a mission
   * folder, which then carries the session's archive state and tags.
   */
  emptySessionsById: ReadonlyMap<string, SessionIndexEntry>;
  /** Sessions that exist on disk but that the caller filtered out. */
  hiddenSessionIds: ReadonlySet<string>;
  readMissionMetadata: (
    sessionId: string
  ) => FactoryMissionArtifactMetadata | undefined;
  missionStateFilter: ReadonlySet<FactoryMissionArtifactMetadata['state']>;
  /** The request's filters other than the mission ones. */
  includeSession: (session: SessionIndexEntry) => Promise<boolean>;
  endBefore?: number;
  limit: number;
}): Promise<LocalMissionSessionsPage> {
  const artifactSessionIds = listMissionArtifactSessionIds(missionsDir).filter(
    (sessionId) => !hiddenSessionIds.has(sessionId)
  );
  const missionEntries: MissionSessionIndexEntry[] = mergeLocalMissionEntries({
    artifactSessionIds,
    readMissionMetadata,
    sessions: [
      ...sessionsById.values(),
      ...artifactSessionIds.flatMap((sessionId) => {
        const session = emptySessionsById.get(sessionId);
        return session ? [session] : [];
      }),
    ].map((session) => ({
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

  // The page runs through every entry in the second of its last one, plus
  // one more so the caller can detect another page.
  const entries: MissionSessionIndexEntry[] = [];
  let boundarySecond: number | undefined;
  for (const entry of paginatedEntries) {
    if (!(await includeSession(entry))) continue;
    entries.push(entry);
    const second = Math.floor(entry.mtime / 1000);
    if (boundarySecond !== undefined && second !== boundarySecond) {
      return { entries, pageSize: entries.length - 1 };
    }
    if (entries.length === limit) boundarySecond = second;
  }
  return { entries, pageSize: entries.length };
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
