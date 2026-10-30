import path from 'path';

import { MissionV2SessionKind } from '@factory/common/session';
import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, logInfo, logWarn } from '@factory/logging';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  listMissionArtifactSessionIds,
  mergeLocalMissionEntries,
  readMissionArtifactMetadataForSession,
} from '@factory/runtime/mission';
import { getFactoryDirName } from '@factory/utils/environment';
import { MISSION_ARTIFACT_METADATA_FILES } from '@factory/utils/mission';
import {
  getMissionV2SessionTagPointer,
  hasMissionV2SessionTag,
} from '@factory/utils/session';

import { defineCommand } from '@/commands/defineCommand';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { MissionErrorType } from '@/services/mission/enums';
import {
  getMissionV2EntryAvailability,
  isMissionsV2TuiFlagEnabled,
} from '@/services/mission/missionV2Access';
import type {
  MissionMetadata,
  MissionV2SessionMetadata,
} from '@/services/mission/types';
import {
  listAllAvailableSessions,
  listDaemonMissionV2Sessions,
  listMissionAgentTargets,
  listRemoteMissionV2Leads,
  readBackendArchivedSessionIds,
} from '@/services/mission-v2/agents';
import { canListMissionSessionsElsewhere } from '@/services/mission-v2/mode';
import {
  getListedMissionStatus,
  isListedMissionAgentActive,
  pickMissionSessionTitle,
} from '@/services/mission-v2/roster';
import { isMultiMachineMission } from '@/services/mission-v2/session';
import type {
  ListedMissionV2Session,
  MissionAgentRosterEntry,
  RemoteMissionV2Leads,
} from '@/services/mission-v2/types';
import { getSessionService } from '@/services/SessionService';
import type { SessionMetadata } from '@/services/types';
import { getMissionsDir } from '@/utils/getMissionsDir';

import type {
  FactoryMissionArtifactMetadata,
  MissionV2SessionTagMetadata,
} from '@factory/common/session';
import type { DaemonAvailableSessionInfo } from '@factory/droid-sdk-core/protocol/daemon';
import type { MissionArtifactReadError } from '@factory/utils/mission';

/**
 * Get the sessions directory path
 */
function getSessionsDir(): string {
  return path.join(getFactoryHome(), getFactoryDirName(), 'sessions');
}

/**
 * Detect specific error type from a file read error
 */
function detectErrorType(error: unknown): {
  type: MissionErrorType;
  message: string;
} {
  if (error instanceof SyntaxError) {
    return {
      type: MissionErrorType.InvalidJson,
      message: 'Invalid JSON format',
    };
  }

  const nodeError = error as NodeJS.ErrnoException;
  if (nodeError.code === 'EACCES' || nodeError.code === 'EPERM') {
    return {
      type: MissionErrorType.PermissionDenied,
      message: 'Permission denied',
    };
  }

  return {
    type: MissionErrorType.ReadError,
    message: error instanceof Error ? error.message : 'Unknown error',
  };
}

function detectMissionError({
  artifactMission,
  session,
  sessionId,
  source,
  stateFilePath,
  stateReadError,
}: {
  artifactMission?: FactoryMissionArtifactMetadata;
  session?: SessionMetadata;
  sessionId: string;
  source: 'artifact' | 'session-tag';
  stateFilePath: string;
  stateReadError?: MissionArtifactReadError;
}):
  | Pick<MissionMetadata, 'errorType' | 'errorMessage' | 'errorPath'>
  | undefined {
  if (stateReadError) {
    const { type, message } = detectErrorType(stateReadError.error);
    return {
      errorType: type,
      errorMessage: `state.json: ${message}`,
      errorPath: stateFilePath,
    };
  }

  if (source === 'artifact' && !artifactMission) {
    return {
      errorType: MissionErrorType.ReadError,
      errorMessage: 'state.json: Missing or invalid mission state',
      errorPath: stateFilePath,
    };
  }

  if (source === 'artifact' && !session) {
    return {
      errorType: MissionErrorType.MissingTranscript,
      errorMessage: 'Session transcript not found (cannot resume)',
      errorPath: path.join(getSessionsDir(), `${sessionId}.jsonl`),
    };
  }

  return undefined;
}

function toMissionMetadata({
  artifactMission,
  mission,
  missionsDir,
  session,
  sessionId,
  source,
  stateReadError,
  updatedAtMs,
}: {
  artifactMission?: FactoryMissionArtifactMetadata;
  mission: FactoryMissionArtifactMetadata;
  missionsDir: string;
  session?: SessionMetadata;
  sessionId: string;
  source: 'artifact' | 'session-tag';
  stateReadError?: MissionArtifactReadError;
  updatedAtMs: number;
}): MissionMetadata {
  const stateFilePath = path.join(
    missionsDir,
    sessionId,
    MISSION_ARTIFACT_METADATA_FILES.state
  );
  const metadata: MissionMetadata = {
    baseSessionId: sessionId,
    state: mission.state,
    title: mission.title ?? session?.title ?? null,
    workingDirectory: mission.workingDirectory ?? session?.cwd ?? null,
    createdAt: mission?.createdAt ? new Date(mission.createdAt) : null,
    updatedAt: mission.updatedAt
      ? new Date(mission.updatedAt)
      : updatedAtMs > 0
        ? new Date(updatedAtMs)
        : null,
    completedFeatures: mission?.completedFeatures ?? null,
    totalFeatures: mission?.totalFeatures ?? null,
    hasError: false,
  };

  const errorDescriptor = detectMissionError({
    artifactMission,
    session,
    sessionId,
    source,
    stateFilePath,
    stateReadError,
  });

  return errorDescriptor
    ? { ...metadata, hasError: true, ...errorDescriptor }
    : metadata;
}

/**
 * List all missions from the missions directory
 */
async function listMissions(): Promise<MissionMetadata[]> {
  const missionsDir = getMissionsDir();

  try {
    const artifactSessionIds = listMissionArtifactSessionIds(missionsDir);
    const sessions =
      await getSessionService().getMissionListingSessions(artifactSessionIds);
    const artifactReadResults = new Map<
      string,
      {
        mission?: FactoryMissionArtifactMetadata;
        stateReadError?: MissionArtifactReadError;
      }
    >();
    const readMissionMetadata = (sessionId: string) => {
      let stateReadError: MissionArtifactReadError | undefined;
      const mission = readMissionArtifactMetadataForSession({
        missionsDir,
        sessionId,
        onReadError: (error) => {
          if (error.fileName === MISSION_ARTIFACT_METADATA_FILES.state) {
            stateReadError = error;
          }
        },
      });
      artifactReadResults.set(sessionId, {
        ...(mission ? { mission } : {}),
        ...(stateReadError ? { stateReadError } : {}),
      });
      return mission;
    };
    const entries = mergeLocalMissionEntries({
      artifactSessionIds,
      readMissionMetadata,
      sessions: sessions.map((session) => ({
        ...session,
        sessionId: session.id,
        updatedAtMs: session.modifiedTime.getTime(),
        role: session.isMissionRoleKnown
          ? { known: true, role: session.decompSessionType }
          : { known: false },
      })),
    });

    return entries.map((entry) => {
      const artifactReadResult = artifactReadResults.get(entry.sessionId);
      return toMissionMetadata({
        artifactMission: artifactReadResult?.mission,
        mission: entry.mission,
        missionsDir,
        session: entry.session,
        sessionId: entry.sessionId,
        source: entry.source,
        stateReadError: artifactReadResult?.stateReadError,
        updatedAtMs: entry.updatedAtMs,
      });
    });
  } catch (error) {
    logException(error, 'Error listing missions');
    return [];
  }
}

function isListedLead({ identity, archived }: ListedMissionV2Session): boolean {
  return !archived && identity?.kind !== MissionV2SessionKind.Agent;
}

interface ListedMissionV2Leads {
  leads: MissionV2SessionMetadata[];
  /**
   * The leads whose agents run on other machines, counted, by session ID.
   * They settle after the listing, which shows those leads uncounted.
   */
  countedLeads: Promise<ReadonlyMap<string, MissionV2SessionMetadata>>;
}

interface MissionV2Listing extends ListedMissionV2Leads {
  /**
   * The listed leads on this machine the backend has archived, which settles
   * after the listing; empty when it can't tell.
   */
  backendArchivedLeadIds: Promise<ReadonlySet<string>>;
  /**
   * Set when the computer list hadn't loaded: the leads listed again once it
   * has, adding those known only by their host.
   */
  placed?: Promise<ListedMissionV2Leads>;
}

const NO_LEAD_IDS: ReadonlySet<string> = new Set();
const NO_COUNTED_LEADS: ReadonlyMap<string, MissionV2SessionMetadata> =
  new Map();
const NO_REMOTE_LEADS: RemoteMissionV2Leads = { leads: [] };

/**
 * The listed leads on this machine archived from another client. A failed
 * read leaves every lead listed.
 */
async function readArchivedLocalLeadIds(
  leads: readonly ListedMissionV2Session[]
): Promise<ReadonlySet<string>> {
  if (leads.length === 0) return NO_LEAD_IDS;
  try {
    return await readBackendArchivedSessionIds(leads.map(({ entry }) => entry));
  } catch (error) {
    logWarn('[missions] Could not read which mission leads are archived', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return NO_LEAD_IDS;
  }
}

function toListedLead(
  { entry }: ListedMissionV2Session,
  agents: readonly MissionAgentRosterEntry[] | undefined
): MissionV2SessionMetadata {
  return {
    sessionId: entry.sessionId,
    ...(entry.computerId ? { machineId: entry.computerId } : {}),
    title: entry.title ?? '',
    ...(entry.cwd ? { workingDirectory: entry.cwd } : {}),
    createdAt: new Date(entry.createdAt ?? entry.updatedAt ?? 0),
    updatedAt: new Date(entry.updatedAt ?? 0),
    status: getListedMissionStatus(entry, agents ?? []),
    orchestratorWorking: isListedMissionAgentActive(entry),
    ...(agents
      ? {
          agentCount: agents.length,
          workingAgentCount: agents.filter(isListedMissionAgentActive).length,
        }
      : {}),
  };
}

/**
 * The missions' leads, newest first; their agents are only counted. Lists this
 * machine's daemon and the leads on other machines.
 */
async function listMissionV2Sessions(): Promise<MissionV2Listing> {
  if (!isMissionsV2TuiFlagEnabled()) {
    return {
      leads: [],
      backendArchivedLeadIds: Promise.resolve(NO_LEAD_IDS),
      countedLeads: Promise.resolve(NO_COUNTED_LEADS),
    };
  }
  const readsBackend = canListMissionSessionsElsewhere();
  const [sessions, remote] = await Promise.all([
    // A failed Missions 2.0 listing must not take the Missions 1.0 list down.
    listDaemonMissionV2Sessions().catch((error: unknown) => {
      logWarn('[missions] Could not list Missions 2.0 sessions', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return [];
    }),
    readsBackend
      ? listRemoteMissionV2Leads().catch((error: unknown) => {
          logWarn('[missions] Could not list mission leads on other machines', {
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
          return NO_REMOTE_LEADS;
        })
      : NO_REMOTE_LEADS,
  ]);
  const missionAgents = new Map<string, MissionAgentRosterEntry[]>();
  for (const { identity, entry } of sessions) {
    if (identity?.kind === MissionV2SessionKind.Agent) {
      const agents = missionAgents.get(identity.missionId) ?? [];
      agents.push(entry);
      missionAgents.set(identity.missionId, agents);
    }
  }
  const remoteTitles = new Map(
    remote.leads.map(({ entry }) => [entry.sessionId, entry.title])
  );
  // A lead archived from another client leaves the list once the backend
  // says so; the listing doesn't wait for that.
  const unarchivedLocalLeads = sessions.filter(isListedLead);
  const backendArchivedLeadIds = readsBackend
    ? readArchivedLocalLeadIds(unarchivedLocalLeads)
    : Promise.resolve(NO_LEAD_IDS);
  const localLeads = unarchivedLocalLeads.map((lead) => {
    const { sessionId } = lead.entry;
    const title = pickMissionSessionTitle(
      lead.entry.title,
      remoteTitles.get(sessionId)
    );
    // The daemon lists a lead without its name until its first turn, though
    // the name is already in the lead's session file on this machine.
    return {
      ...lead,
      entry: {
        ...lead.entry,
        title: title || getSessionService().getSessionTitle(sessionId),
      },
    };
  });
  // Archived ones too: until the backend hears of an archive made here, it
  // can still list that lead, and place it on another computer.
  const localIds = new Set(sessions.map(({ entry }) => entry.sessionId));
  const localAgents = ({ identity, entry }: ListedMissionV2Session) =>
    missionAgents.get(identity?.missionId ?? entry.sessionId) ?? [];
  // Listing the leads again once they are placed counts each mission once.
  const agentListings = new Map<
    string,
    Promise<readonly MissionAgentRosterEntry[] | undefined>
  >();
  const listAgentsElsewhere = (identity: MissionV2SessionTagMetadata) => {
    let listing = agentListings.get(identity.missionId);
    if (!listing) {
      listing = listMissionAgentTargets(identity, {
        requireCompleteRoster: true,
      }).catch((error: unknown) => {
        logWarn("[missions] Could not count a mission's agents", {
          missionId: identity.missionId,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        return undefined;
      });
      agentListings.set(identity.missionId, listing);
    }
    return listing;
  };
  const listLeads = (
    remoteLeads: readonly ListedMissionV2Session[]
  ): ListedMissionV2Leads => {
    const leads = [
      ...localLeads,
      ...remoteLeads.filter(({ entry }) => !localIds.has(entry.sessionId)),
    ];
    // A multi-machine mission's agents, and a remote lead's, run on other
    // machines, so only its agent listing sees them all; the local ones stand
    // in when that listing fails.
    const countedElsewhere = new Set<string>();
    const countedLeads = Promise.all(
      leads.flatMap((lead) => {
        const { identity, entry } = lead;
        if (
          identity?.kind !== MissionV2SessionKind.Orchestrator ||
          (!isMultiMachineMission(identity) && !entry.computerId)
        ) {
          return [];
        }
        countedElsewhere.add(entry.sessionId);
        return [
          listAgentsElsewhere(identity).then((agents) =>
            toListedLead(lead, agents ?? localAgents(lead))
          ),
        ];
      })
    ).then((counted) => new Map(counted.map((lead) => [lead.sessionId, lead])));
    const listed = leads
      .map((lead) =>
        toListedLead(
          lead,
          countedElsewhere.has(lead.entry.sessionId)
            ? undefined
            : localAgents(lead)
        )
      )
      .sort(
        (left, right) => right.updatedAt.getTime() - left.updatedAt.getTime()
      );
    return { leads: listed, countedLeads };
  };
  return {
    ...listLeads(remote.leads),
    backendArchivedLeadIds,
    ...(remote.placed ? { placed: remote.placed.then(listLeads) } : {}),
  };
}
function fromEpochSeconds(seconds: number | undefined): Date | null {
  return seconds === undefined ? null : new Date(seconds * 1000);
}

function toRemoteMissionMetadata(
  session: DaemonAvailableSessionInfo
): MissionMetadata {
  const { mission } = session;
  return {
    baseSessionId: session.sessionId,
    state: mission?.state ?? null,
    title: mission?.title ?? session.title ?? null,
    workingDirectory: mission?.workingDirectory ?? session.cwd ?? null,
    createdAt: mission?.createdAt
      ? new Date(mission.createdAt)
      : fromEpochSeconds(session.createdAt),
    updatedAt: mission?.updatedAt
      ? new Date(mission.updatedAt)
      : fromEpochSeconds(session.updatedAt),
    completedFeatures: mission?.completedFeatures ?? null,
    totalFeatures: mission?.totalFeatures ?? null,
    hasError: false,
  };
}

/**
 * The Missions 1.0 missions on a remote droid's machine, as its daemon lists
 * them. Their artifacts live on that machine, so only the session's view of
 * each applies.
 */
async function listRemoteMissions(
  machineId: string
): Promise<MissionMetadata[]> {
  const controller =
    await getTuiDaemonAdapter().controllerForMachine(machineId);
  const sessions = await listAllAvailableSessions(
    controller,
    {
      includeMissionMetadata: true,
      filter: { missionSessions: true, missionVersion: 'v1' },
    },
    { machineId }
  );
  return sessions.map(toRemoteMissionMetadata);
}

// eslint-disable-next-line factory/constants-file-organization
export const missionsCommand: SlashCommand = {
  name: 'missions',
  description: 'Enter, manage and resume workstreams and missions; ms',
  execute: async (
    _args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    const { addEphemeralSystemMessage, showMissionsPicker, remoteDroid } =
      context;

    try {
      const remote = remoteDroid
        ? { machineId: remoteDroid.machineId, machine: remoteDroid.machine }
        : undefined;
      const missionsV2Availability = getMissionV2EntryAvailability();
      const [missions, missionsV2] = await Promise.all([
        remote ? listRemoteMissions(remote.machineId) : listMissions(),
        listMissionV2Sessions(),
      ]);

      logInfo('Missions retrieved', {
        totalCount: missions.length,
        errorCount: missions.filter((m) => m.hasError).length,
      });

      // Determine current mission for the unified menu
      const sessionService = getSessionService();
      const isInMission =
        sessionService.getDecompSessionType() ===
        DecompSessionType.Orchestrator;
      const remoteSessionId = remoteDroid?.sessionId;
      const currentMissionId = remoteSessionId
        ? missions.some((m) => m.baseSessionId === remoteSessionId)
          ? remoteSessionId
          : null
        : isInMission
          ? (sessionService.getDecompMissionId() ??
            sessionService.getCurrentSessionId())
          : null;
      // From an agent, the mission is its lead's row.
      const onScreenTags = remoteSessionId
        ? (getTuiDaemonAdapter()
            .getSessionStateManager()
            .getSessionManager(remoteSessionId)
            ?.getStore()
            .getTags() ?? undefined)
        : sessionService.getCurrentSessionTags();
      const currentMissionV2Id = hasMissionV2SessionTag(onScreenTags)
        ? (getMissionV2SessionTagPointer(onScreenTags)?.missionId ??
          remoteSessionId ??
          sessionService.getCurrentSessionId())
        : null;

      // Show the missions picker UI (including for empty state)
      // The picker handles empty state with an in-picker message for consistent UX
      if (showMissionsPicker) {
        let listedLeads = missionsV2.leads;
        let archivedLeadIds = NO_LEAD_IDS;
        let countedLeads = NO_COUNTED_LEADS;
        const placedLeads = missionsV2.placed?.then(({ leads }) => leads);
        const pickerState = () => ({
          currentMissionId,
          currentMissionV2Id,
          missionsV2: listedLeads
            .filter(({ sessionId }) => !archivedLeadIds.has(sessionId))
            .map((lead) => countedLeads.get(lead.sessionId) ?? lead),
          missionsV2Availability,
          ...(placedLeads ? { missionsV2Placed: placedLeads } : {}),
          ...(remote ? { remote } : {}),
        });
        const pickerRequestId = showMissionsPicker(missions, pickerState());
        const updatePicker = () =>
          showMissionsPicker(
            missions,
            pickerState(),
            pickerRequestId ? { onlyIfRequestId: pickerRequestId } : undefined
          );
        // Counts from a listing the placed one replaced are dropped; the
        // placed listing reuses its agent listings.
        const showCounts = ({
          leads,
          countedLeads: counting,
        }: ListedMissionV2Leads) => {
          void counting.then((counted) => {
            if (listedLeads !== leads || counted.size === 0) return;
            countedLeads = counted;
            updatePicker();
          });
        };
        showCounts(missionsV2);
        void missionsV2.placed?.then((placed) => {
          listedLeads = placed.leads;
          // Counted rows name the computers the first listing placed them on.
          countedLeads = NO_COUNTED_LEADS;
          updatePicker();
          showCounts(placed);
        });
        void missionsV2.backendArchivedLeadIds.then((archivedIds) => {
          if (archivedIds.size === 0) return;
          archivedLeadIds = archivedIds;
          updatePicker();
        });
        return { handled: true };
      }

      // Fallback if showMissionsPicker is not available
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.missionsPickerNotAvailable'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );

      return { handled: true };
    } catch (error) {
      logException(error, 'Error loading missions');
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.errorLoadingMissions'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }
  },
};

// Registered only while the Workstreams picker tab exists (see
// `registerMissionsSlashCommand`); typing the product name otherwise matches
// unrelated commands and skills by fuzzy rank.
export const workstreamsCommand: SlashCommand = defineCommand({
  ...missionsCommand,
  name: 'workstreams',
  description: 'Enter, manage and resume workstreams (alias: missions)',
});
