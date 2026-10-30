import { MissionV2SessionKind } from '@factory/common/session';
import { logWarn } from '@factory/logging';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import {
  loadJsonFileWithBackup,
  saveJsonFileAtomic,
} from '@factory/runtime/json-store';
import { withTimeout } from '@factory/utils/function';
import {
  getMissionV2SessionTagMetadata,
  sanitizeSessionTitle,
} from '@factory/utils/session';

import { listMissionAgentTargets } from '@/services/mission-v2/agents';
import { MISSION_AGENT_RENAME_READ_TIMEOUT_MS } from '@/services/mission-v2/constants';
import { MissionStorageMode } from '@/services/mission-v2/enums';
import { getMissionStorageMode } from '@/services/mission-v2/mode';
import {
  MissionAgentTitleRecordSchema,
  MissionAgentTitlesFileSchema,
} from '@/services/mission-v2/schemas';
import type {
  MissionAgentRename,
  MissionAgentRenameReminder,
  MissionAgentRosterEntry,
} from '@/services/mission-v2/types';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';
import type { z } from 'zod';

const MISSION_AGENT_TITLES_VERSION = 1;

/** Mission ids are session ids; anything else never names a file. */
const SAFE_MISSION_ID = /^[\w-]+$/u;

type MissionAgentTitleRecord = z.infer<typeof MissionAgentTitleRecordSchema>;
type MissionAgentTitlesFile = z.infer<typeof MissionAgentTitlesFileSchema>;

const isMissionAgentTitlesFile = (
  data: unknown
): data is MissionAgentTitlesFile => {
  const parsed = MissionAgentTitlesFileSchema.safeParse(data);
  return parsed.success && parsed.data.version === MISSION_AGENT_TITLES_VERSION;
};

const emptyTitlesFile = (): MissionAgentTitlesFile => ({
  version: MISSION_AGENT_TITLES_VERSION,
  agents: {},
});

function getTitlesPaths(
  missionId: string
): { storePath: string; backupPath: string } | null {
  if (!SAFE_MISSION_ID.test(missionId)) return null;
  const storePath = getFactoryHomeOperationalPath(
    'state',
    'mission-agent-titles',
    `${missionId}.json`
  );
  return { storePath, backupPath: `${storePath}.bak` };
}

/**
 * What this orchestrator knows about its agents' titles, kept on its own
 * machine: no field says who set a session's title, and the orchestrator
 * leaves a title a person chose alone. Empty when nothing was stored or the
 * file can't be read; an unreadable record is skipped on its own.
 */
function loadTitleRecords(
  missionId: string
): Map<string, MissionAgentTitleRecord> {
  const paths = getTitlesPaths(missionId);
  if (!paths) return new Map();
  const file = loadJsonFileWithBackup(
    paths.storePath,
    paths.backupPath,
    isMissionAgentTitlesFile,
    emptyTitlesFile
  );
  const records = new Map<string, MissionAgentTitleRecord>();
  for (const [sessionId, entry] of Object.entries(file.agents)) {
    const parsed = MissionAgentTitleRecordSchema.safeParse(entry);
    if (parsed.success) records.set(sessionId, parsed.data);
  }
  return records;
}

/**
 * Replaces the mission's title records. A failed save is logged, not
 * thrown: it only costs the orchestrator its knowledge of who set a title.
 */
function saveTitleRecords(
  missionId: string,
  records: ReadonlyMap<string, MissionAgentTitleRecord>
): void {
  const paths = getTitlesPaths(missionId);
  if (!paths) return;
  saveJsonFileAtomic(paths.storePath, paths.backupPath, {
    version: MISSION_AGENT_TITLES_VERSION,
    agents: Object.fromEntries(records),
  });
}

/** A title as a session stores it, so a stored and a listed one compare. */
function normalizeTitle(title: string): string {
  return sanitizeSessionTitle(title).trim();
}

/** Records a title the orchestrator gave an agent, with SpawnAgent or RenameAgent. */
export function recordMissionAgentTitle(
  missionId: string,
  sessionId: string,
  title: string
): void {
  const records = loadTitleRecords(missionId);
  const previous = records.get(sessionId);
  const next = normalizeTitle(title);
  const previousTitles = previous
    ? [...new Set([...(previous.previousTitles ?? []), previous.title])].filter(
        (replaced) => replaced !== next
      )
    : [];
  records.set(sessionId, {
    title: next,
    ...(previousTitles.length > 0 && { previousTitles }),
  });
  saveTitleRecords(missionId, records);
}

/**
 * Whether a person renamed the agent: they did before, or its title on its
 * own machine, where a rename lands first, differs from the one the
 * orchestrator last gave it, even if it is one the orchestrator gave before.
 * Marks the agent when the title shows it for the first time. An agent with
 * no record, started before records were kept, is recorded with its title as
 * the orchestrator's.
 */
export function wasMissionAgentRenamedByUser(
  missionId: string,
  sessionId: string,
  machineTitle: string
): boolean {
  const records = loadTitleRecords(missionId);
  const record = records.get(sessionId);
  const title = normalizeTitle(machineTitle);
  if (record?.renamedByUser) return true;
  if (record && title !== record.title) {
    records.set(sessionId, { title, renamedByUser: true });
    saveTitleRecords(missionId, records);
    return true;
  }
  if (!record) {
    records.set(sessionId, { title });
    saveTitleRecords(missionId, records);
  }
  return false;
}

/**
 * The renames a person made to listed agents since the orchestrator last
 * looked. An agent with no record yet is recorded as listed. A listing from
 * the server that still shows a title the orchestrator replaced is not a
 * rename, until one shows its latest title: Cloud Sync may not have caught
 * up. A person who restored a replaced title before then is told apart only
 * by the agent's machine, as RenameAgent does.
 */
function noteListedAgentTitles(
  missionId: string,
  agents: readonly Pick<MissionAgentRosterEntry, 'sessionId' | 'title'>[],
  { listingLags }: { listingLags: boolean }
): MissionAgentRename[] {
  const records = loadTitleRecords(missionId);
  const renames: MissionAgentRename[] = [];
  let changed = false;
  for (const agent of agents) {
    if (!agent.title) continue;
    const title = normalizeTitle(agent.title);
    const record = records.get(agent.sessionId);
    if (
      !record ||
      (record.previousTitles !== undefined && title === record.title)
    ) {
      records.set(agent.sessionId, { title });
      changed = true;
    } else if (
      title !== record.title &&
      !(listingLags && record.previousTitles?.includes(title))
    ) {
      renames.push({
        sessionId: agent.sessionId,
        from: record.title,
        to: title,
      });
    }
  }
  if (changed) saveTitleRecords(missionId, records);
  return renames;
}

function recordUserRenames(
  missionId: string,
  renames: readonly MissionAgentRename[]
): void {
  const records = loadTitleRecords(missionId);
  for (const { sessionId, to } of renames) {
    records.set(sessionId, { title: to, renamedByUser: true });
  }
  saveTitleRecords(missionId, records);
}

/**
 * For a mission orchestrator's turn, a reminder naming each agent a person
 * renamed since its last turn, with `commit` to call once it is persisted.
 * Reads the roster within {@link MISSION_AGENT_RENAME_READ_TIMEOUT_MS};
 * undefined for any other session, when nothing was renamed, or when the
 * roster can't be read, which the next turn reads again.
 */
export async function readMissionAgentRenameReminder(
  sessionId: string,
  tags: readonly SessionTag[] | undefined
): Promise<MissionAgentRenameReminder | undefined> {
  const identity = getMissionV2SessionTagMetadata(tags);
  if (
    identity?.kind !== MissionV2SessionKind.Orchestrator ||
    identity.missionId !== sessionId
  ) {
    return undefined;
  }
  try {
    const agents = await withTimeout(
      listMissionAgentTargets(identity),
      MISSION_AGENT_RENAME_READ_TIMEOUT_MS
    );
    // A single machine's mission is listed from its own daemon, which has
    // each rename as soon as it lands.
    const renames = noteListedAgentTitles(identity.missionId, agents, {
      listingLags:
        getMissionStorageMode(identity) !==
        MissionStorageMode.SyncOffSingleMachine,
    });
    if (renames.length === 0) return undefined;
    return {
      text: wrapInSystemReminder(
        renames
          .map(
            ({ sessionId: agentId, from, to }) =>
              `The user renamed agent ${agentId} from "${from}" to "${to}".`
          )
          .join('\n')
      ),
      commit: () => recordUserRenames(identity.missionId, renames),
    };
  } catch (error) {
    logWarn("[MissionV2] Couldn't check the agents' titles for renames", {
      missionId: identity.missionId,
      cause: error,
    });
    return undefined;
  }
}
