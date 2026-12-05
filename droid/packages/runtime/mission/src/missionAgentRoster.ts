import { sanitizeSessionTitle } from '@factory/utils/session';

import { getFactoryHomeOperationalPath } from '../../cli/src/home';
import {
  loadJsonFileWithBackup,
  saveJsonFileAtomic,
} from '../../json-store/src';
import {
  MissionAgentRosterFileSchema,
  MissionAgentRosterRecordSchema,
} from './schemas';

import type {
  MissionAgentRosterFile,
  MissionAgentRosterRecord,
  MissionAgentTitleState,
} from './types';

/**
 * Fields are only ever added, optional: a higher version would make CLIs
 * that read version 1 drop every record.
 */
const MISSION_AGENT_ROSTER_VERSION = 1;

/** Mission ids are session ids; anything else never names a file. */
const SAFE_MISSION_ID = /^[\w-]+$/u;

const isMissionAgentRosterFile = (
  data: unknown
): data is MissionAgentRosterFile => {
  const parsed = MissionAgentRosterFileSchema.safeParse(data);
  return parsed.success && parsed.data.version === MISSION_AGENT_ROSTER_VERSION;
};

const emptyRosterFile = (): MissionAgentRosterFile => ({
  version: MISSION_AGENT_ROSTER_VERSION,
  agents: {},
});

function getRosterPaths(
  missionId: string
): { storePath: string; backupPath: string } | undefined {
  if (!SAFE_MISSION_ID.test(missionId)) return undefined;
  const storePath = getFactoryHomeOperationalPath(
    'state',
    // The path older CLIs read and write.
    'mission-agent-titles',
    `${missionId}.json`
  );
  return { storePath, backupPath: `${storePath}.bak` };
}

/**
 * The agents a mission's orchestrator recorded on this machine, by session
 * id. Empty when it recorded none here or the file can't be read.
 */
export function readMissionAgentRoster(
  missionId: string
): Map<string, MissionAgentRosterRecord> {
  const paths = getRosterPaths(missionId);
  if (!paths) return new Map();
  const file = loadJsonFileWithBackup(
    paths.storePath,
    paths.backupPath,
    isMissionAgentRosterFile,
    emptyRosterFile
  );
  const records = new Map<string, MissionAgentRosterRecord>();
  for (const [sessionId, entry] of Object.entries(file.agents)) {
    const parsed = MissionAgentRosterRecordSchema.safeParse(entry);
    if (parsed.success) records.set(sessionId, parsed.data);
  }
  return records;
}

/** Replaces the mission's records. A failed save is logged, not thrown. */
export function writeMissionAgentRoster(
  missionId: string,
  records: ReadonlyMap<string, MissionAgentRosterRecord>
): void {
  const paths = getRosterPaths(missionId);
  if (!paths) return;
  saveJsonFileAtomic(paths.storePath, paths.backupPath, {
    version: MISSION_AGENT_ROSTER_VERSION,
    agents: Object.fromEntries(records),
  });
}

/** A title as a session stores it, so a stored and a listed one compare. */
export function normalizeMissionAgentTitle(title: string): string {
  return sanitizeSessionTitle(title).trim();
}

/**
 * The record with its title bookkeeping replaced by `titleState`. Everything
 * else stays, including fields a newer CLI added.
 */
export function retitleMissionAgentRecord(
  record: MissionAgentRosterRecord | undefined,
  titleState: MissionAgentTitleState
): MissionAgentRosterRecord {
  if (!record) return titleState;
  const {
    title: _title,
    previousTitles: _previousTitles,
    renamedByUser: _renamedByUser,
    pendingTitle: _pendingTitle,
    unannouncedRenameFrom: _unannouncedRenameFrom,
    ...kept
  } = record;
  return { ...kept, ...titleState };
}

/**
 * Records a title a person gave an agent on another machine, which this
 * machine's orchestrator would not otherwise see while the server stores no
 * titles. The orchestrator keeps it as a person's rename and is told of it on
 * its next turn; a listing that still shows the replaced title is lagging,
 * not renaming it back. False when this machine has no record of the agent,
 * or the record already has that title.
 */
export function recordMissionAgentUserTitle({
  missionId,
  agentSessionId,
  title,
}: {
  missionId: string;
  agentSessionId: string;
  title: string;
}): boolean {
  const records = readMissionAgentRoster(missionId);
  const record = records.get(agentSessionId);
  const normalized = normalizeMissionAgentTitle(title);
  if (!record || !normalized || normalized === record.title) return false;
  const renamedFrom = record.unannouncedRenameFrom ?? record.title;
  const previousTitles = [
    ...new Set([...(record.previousTitles ?? []), record.title]),
  ].filter((replaced) => replaced !== normalized);
  records.set(
    agentSessionId,
    retitleMissionAgentRecord(record, {
      title: normalized,
      renamedByUser: true,
      ...(previousTitles.length > 0 && { previousTitles }),
      ...(renamedFrom !== normalized && { unannouncedRenameFrom: renamedFrom }),
    })
  );
  writeMissionAgentRoster(missionId, records);
  return true;
}
