import { isDeepStrictEqual } from 'node:util';

import { MissionV2SessionKind } from '@factory/common/session';
import { logWarn } from '@factory/logging';
import {
  normalizeMissionAgentTitle as normalizeTitle,
  readMissionAgentRoster,
  retitleMissionAgentRecord as retitled,
  writeMissionAgentRoster,
} from '@factory/runtime/mission';
import { withTimeout } from '@factory/utils/function';
import { getMissionV2SessionTagMetadata } from '@factory/utils/session';

import {
  getAgentScopedService,
  runOutsideAgentRuntimeScope,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { listMissionAgentTargets } from '@/services/mission-v2/agents';
import { MISSION_AGENT_RENAME_READ_TIMEOUT_MS } from '@/services/mission-v2/constants';
import { MissionStorageMode } from '@/services/mission-v2/enums';
import { getMissionStorageMode } from '@/services/mission-v2/mode';
import type {
  MissionAgentRename,
  MissionAgentRenameCheck,
  MissionAgentRenameChecks,
  MissionAgentRenameReminder,
  MissionAgentRosterEntry,
} from '@/services/mission-v2/types';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';
import type { MissionAgentRosterRecord } from '@factory/runtime/mission';

/** The record of an agent whose title is now `title`, the orchestrator's. */
function orchestratorTitleRecord(
  previous: MissionAgentRosterRecord | undefined,
  title: string
): MissionAgentRosterRecord {
  const previousTitles = previous
    ? [...new Set([...(previous.previousTitles ?? []), previous.title])].filter(
        (replaced) => replaced !== title
      )
    : [];
  return retitled(previous, {
    title,
    ...(previousTitles.length > 0 && { previousTitles }),
  });
}

/**
 * The roster writes this process has made, and how many there were as each
 * agent's record was last written, by mission and agent. A record that
 * changes and changes back while a listing runs, as RenameAgent can, compares
 * equal to the one before it, so the listing would show the title in between
 * as a person's rename.
 */
let rosterWrites = 0;
const recordWrittenAt = new Map<string, number>();
const recordKey = (missionId: string, sessionId: string) =>
  JSON.stringify([missionId, sessionId]);

function writeRoster(
  missionId: string,
  records: ReadonlyMap<string, MissionAgentRosterRecord>,
  sessionIds: Iterable<string>
): void {
  writeMissionAgentRoster(missionId, records);
  rosterWrites += 1;
  for (const sessionId of sessionIds) {
    recordWrittenAt.set(recordKey(missionId, sessionId), rosterWrites);
  }
}

/** Records a title the orchestrator gave an agent, with SpawnAgent or RenameAgent. */
export function recordMissionAgentTitle(
  missionId: string,
  sessionId: string,
  title: string
): void {
  const records = readMissionAgentRoster(missionId);
  records.set(
    sessionId,
    orchestratorTitleRecord(records.get(sessionId), normalizeTitle(title))
  );
  writeRoster(missionId, records, [sessionId]);
}

/**
 * Records an agent SpawnAgent started: its title, when it started it, and
 * the agent profile's instructions it is owed until they are stored on it.
 */
export function recordMissionAgentSpawn(
  missionId: string,
  sessionId: string,
  title: string,
  owedProfileInstructions?: string
): void {
  const records = readMissionAgentRoster(missionId);
  records.set(sessionId, {
    title: normalizeTitle(title),
    spawnedAt: Date.now(),
    ...(owedProfileInstructions !== undefined && { owedProfileInstructions }),
  });
  writeRoster(missionId, records, [sessionId]);
}

/**
 * The agent profile's instructions an agent is still owed: its spawn stopped
 * before they were stored on it, so they go ahead of the next message to it.
 */
export function readOwedProfileInstructions(
  missionId: string,
  sessionId: string
): string | undefined {
  return readMissionAgentRoster(missionId).get(sessionId)
    ?.owedProfileInstructions;
}

/** Forgets the instructions an agent was owed, once they are stored on it. */
export function settleOwedProfileInstructions(
  missionId: string,
  sessionId: string
): void {
  const records = readMissionAgentRoster(missionId);
  const record = records.get(sessionId);
  if (record?.owedProfileInstructions === undefined) return;
  const { owedProfileInstructions: _owed, ...settled } = record;
  records.set(sessionId, settled);
  writeRoster(missionId, records, [sessionId]);
}

/**
 * Notes a title RenameAgent is about to ask the agent's machine for, before
 * it asks: a connection that drops mid-call loses the answer to a rename
 * that may have landed. An agent with no record has no title of the
 * orchestrator's to tell a person's apart from yet.
 */
export function recordMissionAgentTitleRequest(
  missionId: string,
  sessionId: string,
  title: string
): void {
  const records = readMissionAgentRoster(missionId);
  const record = records.get(sessionId);
  if (!record || record.renamedByUser) return;
  records.set(sessionId, { ...record, pendingTitle: normalizeTitle(title) });
  writeRoster(missionId, records, [sessionId]);
}

/**
 * Forgets the title RenameAgent asked for once the agent's machine answered
 * that it didn't rename it, so a person who later picks it isn't taken for
 * the orchestrator.
 */
export function dropMissionAgentTitleRequest(
  missionId: string,
  sessionId: string
): void {
  const records = readMissionAgentRoster(missionId);
  const record = records.get(sessionId);
  if (record?.pendingTitle === undefined) return;
  const { pendingTitle: _pendingTitle, ...rest } = record;
  records.set(sessionId, rest);
  writeRoster(missionId, records, [sessionId]);
}

/**
 * Whether a person renamed the agent: they did before, or its title on its
 * own machine, where a rename lands first, differs from the one the
 * orchestrator last gave it, even if it is one the orchestrator gave before.
 * Marks the agent when the title shows it for the first time. A title
 * RenameAgent asked for without learning the outcome is the orchestrator's,
 * now known to have landed. If the machine still shows the orchestrator's
 * last title instead, that request never landed and is forgotten, so a
 * person who picks the title later isn't taken for the orchestrator. An
 * agent with no record, started before records were kept, is recorded with
 * its title as the orchestrator's.
 */
export function wasMissionAgentRenamedByUser(
  missionId: string,
  sessionId: string,
  machineTitle: string
): boolean {
  const records = readMissionAgentRoster(missionId);
  const record = records.get(sessionId);
  const title = normalizeTitle(machineTitle);
  if (record?.renamedByUser) return true;
  if (record && title === record.pendingTitle) {
    records.set(sessionId, orchestratorTitleRecord(record, title));
    writeRoster(missionId, records, [sessionId]);
    return false;
  }
  if (record?.pendingTitle !== undefined && title === record.title) {
    const { pendingTitle: _pendingTitle, ...rest } = record;
    records.set(sessionId, rest);
    writeRoster(missionId, records, [sessionId]);
    return false;
  }
  if (record && title !== record.title) {
    records.set(sessionId, retitled(record, { title, renamedByUser: true }));
    writeRoster(missionId, records, [sessionId]);
    return true;
  }
  if (!record) {
    records.set(sessionId, { title });
    writeRoster(missionId, records, [sessionId]);
  }
  return false;
}

/**
 * The renames a person made to listed agents since the orchestrator last
 * looked, going by its `records`, which are brought up to date with the
 * listing. An agent with no record yet is recorded as listed. A listing from
 * the server that still shows a title the orchestrator replaced is not a
 * rename, until one shows its latest title: Cloud Sync may not have caught
 * up. A person who restored a replaced title before then is told apart only
 * by the agent's machine, as RenameAgent does.
 */
function noteListedAgentTitles(
  missionId: string,
  records: Map<string, MissionAgentRosterRecord>,
  agents: readonly Pick<MissionAgentRosterEntry, 'sessionId' | 'title'>[],
  { listingLags }: { listingLags: boolean }
): MissionAgentRename[] {
  const renames: MissionAgentRename[] = [];
  const changed = new Set<string>();
  for (const agent of agents) {
    if (!agent.title) continue;
    const title = normalizeTitle(agent.title);
    const record = records.get(agent.sessionId);
    if (!record) {
      records.set(agent.sessionId, { title });
      changed.add(agent.sessionId);
    } else if (record.previousTitles !== undefined && title === record.title) {
      // The listing has caught up, so it no longer shows a replaced title.
      const { previousTitles: _previousTitles, ...caughtUp } = record;
      records.set(agent.sessionId, caughtUp);
      changed.add(agent.sessionId);
    } else if (title === record.pendingTitle) {
      // The listing has caught up with the orchestrator's latest title.
      records.set(agent.sessionId, retitled(record, { title }));
      changed.add(agent.sessionId);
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
  if (changed.size > 0) writeRoster(missionId, records, changed);
  return renames;
}

function recordUserRenames(
  missionId: string,
  renames: readonly MissionAgentRename[]
): void {
  const records = readMissionAgentRoster(missionId);
  for (const { sessionId, to } of renames) {
    records.set(
      sessionId,
      retitled(records.get(sessionId), { title: to, renamedByUser: true })
    );
  }
  writeRoster(
    missionId,
    records,
    renames.map(({ sessionId }) => sessionId)
  );
}

/**
 * Renames a person made on another machine, whose client recorded them in
 * `records`, that the orchestrator hasn't been told of.
 */
function recordedUserRenames(
  records: ReadonlyMap<string, MissionAgentRosterRecord>
): MissionAgentRename[] {
  return [...records].flatMap(
    ([sessionId, { title, unannouncedRenameFrom }]) =>
      unannouncedRenameFrom === undefined
        ? []
        : [{ sessionId, from: unannouncedRenameFrom, to: title }]
  );
}

/**
 * Marks recorded renames as told. One recorded since the reminder was read
 * is still to be told, from the title the orchestrator now knows.
 */
function markRecordedRenamesTold(
  missionId: string,
  renames: readonly MissionAgentRename[]
): void {
  const records = readMissionAgentRoster(missionId);
  for (const { sessionId, to } of renames) {
    const record = records.get(sessionId);
    if (record?.unannouncedRenameFrom === undefined) continue;
    const { unannouncedRenameFrom: _told, ...told } = record;
    records.set(
      sessionId,
      record.title === to ? told : { ...told, unannouncedRenameFrom: to }
    );
  }
  writeRoster(
    missionId,
    records,
    renames.map(({ sessionId }) => sessionId)
  );
}

/**
 * The reminder of what an orchestrator's rename check has found by now,
 * naming each agent a person renamed, with `commit` to call once it is
 * persisted. Renames are read from those a client recorded on this machine,
 * which the server may not list when it stores no titles, and from the
 * check's listing of the agents once it has answered. Undefined when
 * nothing was renamed.
 */
function readRenameReminder({
  identity,
  rosterBefore,
  writesBefore,
  agents,
}: MissionAgentRenameCheck): MissionAgentRenameReminder | undefined {
  const { missionId } = identity;
  const roster = readMissionAgentRoster(missionId);
  // Read before the listing is noted, which may catch a record up with a
  // rename.
  const recorded = recordedUserRenames(roster);
  let listed: MissionAgentRename[] = [];
  if (agents) {
    // No request waited for the listing, so an agent's record may have
    // changed since it started: RenameAgent retitled the agent, or a request
    // told a rename a client recorded. The listing would show the title
    // before that as a person's rename, so the agent is left to the next one.
    listed = noteListedAgentTitles(
      missionId,
      roster,
      agents.filter(
        ({ sessionId }) =>
          (recordWrittenAt.get(recordKey(missionId, sessionId)) ?? 0) <=
            writesBefore &&
          isDeepStrictEqual(rosterBefore.get(sessionId), roster.get(sessionId))
      ),
      {
        // A single machine's mission is listed from its own daemon, which
        // has each rename as soon as it lands.
        listingLags:
          getMissionStorageMode(identity) !==
          MissionStorageMode.SyncOffSingleMachine,
      }
    );
  }
  const listedIds = new Set(listed.map(({ sessionId: id }) => id));
  const recordedOnly = recorded.filter(
    ({ sessionId: id }) => !listedIds.has(id)
  );
  const renames = [...listed, ...recordedOnly];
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
    commit: () => {
      if (listed.length > 0) recordUserRenames(missionId, listed);
      if (recordedOnly.length > 0)
        markRecordedRenamesTold(missionId, recordedOnly);
    },
  };
}

const createRenameChecks = (): MissionAgentRenameChecks => ({
  checks: new Map(),
  telling: new Set(),
});
const renameChecksDescriptor = createAgentServiceDescriptor({
  name: 'MissionAgentRenameChecks',
  lifecycle: 'agent',
  create: createRenameChecks,
});
const processRenameChecks = createRenameChecks();

/**
 * The rename checks of the agent running here. An agent that shares its
 * process with others has checks of its own, which end with it: whatever
 * they found and had not told is dropped, as is what a listing still
 * running finds, for the orchestrator's next turn to find again.
 */
function getRenameChecks(): MissionAgentRenameChecks {
  return getAgentScopedService(renameChecksDescriptor) ?? processRenameChecks;
}

/**
 * Lists the agents for the session's next rename check. While its last
 * check is in flight or untold, the listing starts once a request has told
 * that one.
 */
function listAgentsForRenames(
  { checks }: MissionAgentRenameChecks,
  sessionId: string,
  identity: MissionV2SessionTagMetadata
): void {
  const last = checks.get(sessionId);
  if (last !== undefined && last.agents !== null) {
    last.listAgainAs = identity;
    return;
  }
  const check: MissionAgentRenameCheck = {
    identity,
    rosterBefore: readMissionAgentRoster(identity.missionId),
    writesBefore: rosterWrites,
  };
  checks.set(sessionId, check);
  // The listing reads its agent's settings and daemon link, so it starts in
  // the agent's scope. Its time bound and its answer can outlive the agent,
  // so they are kept out of that scope.
  const listing = listMissionAgentTargets(identity);
  runOutsideAgentRuntimeScope(() => {
    void withTimeout(listing, MISSION_AGENT_RENAME_READ_TIMEOUT_MS).then(
      (agents) => {
        check.agents = agents;
      },
      (error: unknown) => {
        logWarn("[MissionV2] Couldn't check the agents' titles for renames", {
          missionId: identity.missionId,
          cause: error,
        });
        check.agents = null;
      }
    );
  });
}

/**
 * Starts a mission orchestrator's check, for its turn, of which agents a
 * person renamed since its last one. The check lists the agents within
 * {@link MISSION_AGENT_RENAME_READ_TIMEOUT_MS} and nothing waits for it:
 * the listing can take longer than the rest of the turn takes to start.
 * {@link persistMissionAgentRenameReminder} tells what the check finds. A
 * session lists its agents once at a time, and not again until a request
 * has told what the last listing showed, so a listing slower than its turn
 * is still told. A turn that starts before then has the agents listed for
 * it once a request has. A listing that failed is tried again. Does nothing
 * for any other session.
 */
export function startMissionAgentRenameCheck(
  sessionId: string,
  tags: readonly SessionTag[] | undefined
): void {
  const identity = getMissionV2SessionTagMetadata(tags);
  if (
    identity?.kind === MissionV2SessionKind.Orchestrator &&
    identity.missionId === sessionId
  ) {
    listAgentsForRenames(getRenameChecks(), sessionId, identity);
  }
}

/**
 * Persists, with `persist`, a reminder of the renames the session's check
 * has found by now, and commits it. Renames a client recorded on this
 * machine are told by the first request and those the listing shows by the
 * first one after it answers, so no request waits for the listing. A
 * reminder that can't be persisted stays with its check, for the next
 * request to tell.
 */
export async function persistMissionAgentRenameReminder(
  sessionId: string,
  persist: (text: string) => Promise<boolean>
): Promise<void> {
  const renameChecks = getRenameChecks();
  const { checks, telling } = renameChecks;
  const check = checks.get(sessionId);
  if (!check || telling.has(sessionId)) return;
  const reminder = readRenameReminder(check);
  // A check whose listing has answered or failed has nothing left to find.
  // Decided here: a listing that answers while the reminder is persisted
  // has not been read.
  const ended = check.agents !== undefined;
  if (reminder) {
    telling.add(sessionId);
    try {
      if (!(await persist(reminder.text))) return;
      reminder.commit();
    } finally {
      telling.delete(sessionId);
    }
  }
  // A turn that started meanwhile has replaced a check whose listing failed.
  if (!ended || checks.get(sessionId) !== check) return;
  checks.delete(sessionId);
  // Only now, so the new listing starts from the records as just committed.
  if (check.listAgainAs) {
    listAgentsForRenames(renameChecks, sessionId, check.listAgainAs);
  }
}
