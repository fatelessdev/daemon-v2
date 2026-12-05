import { createContext } from 'react';

import type { ManagerPanesWiring } from '@/components/panes/types';
import type { ConfirmInterruptController } from '@/hooks/types';
import type {
  MissionMetadata,
  MissionV2SessionMetadata,
  RemoteMissionSession,
  RemoteMissionsMachine,
} from '@/services/mission/types';

/**
 * Live app-side wiring for the tall manager bottom panes (§4 Manager variant).
 * Provided by `app.tsx`; null when no provider is mounted, in which case the
 * consuming manager panes render nothing.
 */
export const ManagerPanesContext = createContext<ManagerPanesWiring | null>(
  null
);

interface MissionPaneActionHandlers {
  handleMissionSelect: (mission: MissionMetadata) => void;
  handleNewMission: () => void;
  handleExitMission: () => void;
}

/**
 * Gate every run-abandoning mission action (select an existing mission, begin a
 * new one, exit the current one) behind confirm-interrupt so a mid-run turn is
 * never silently discarded -- nor its session mode/settings changed -- without
 * consent. Grouped so a newly added action can't skip the gate the way "begin
 * new mission" once did.
 */
export function buildMissionPaneCallbacks(
  confirmInterrupt: ConfirmInterruptController,
  handlers: MissionPaneActionHandlers
): Pick<
  ManagerPanesWiring,
  'onMissionSelect' | 'onNewMission' | 'onExitMission'
> {
  return {
    onMissionSelect: (mission) =>
      confirmInterrupt.request(() => handlers.handleMissionSelect(mission)),
    onNewMission: () =>
      confirmInterrupt.request(() => handlers.handleNewMission()),
    onExitMission: () =>
      confirmInterrupt.request(() => handlers.handleExitMission()),
  };
}

/**
 * Missions 1.0 missions listed from a remote droid's machine open there as
 * droids, which leaves the run on screen going, so nothing asks to interrupt
 * it. Renaming one edits artifacts that stay on that machine, so it is off.
 * Missions 2.0 rows route by their own machine, as from a local session.
 */
export function buildRemoteMissionPaneCallbacks(
  remote: RemoteMissionsMachine,
  openRemoteMission: (
    machine: RemoteMissionsMachine,
    mission: RemoteMissionSession
  ) => void
): Pick<
  ManagerPanesWiring,
  'missionsRemoteMachine' | 'onMissionSelect' | 'onMissionRename'
> {
  return {
    missionsRemoteMachine: remote.machine,
    onMissionSelect: (mission) =>
      openRemoteMission(remote, {
        sessionId: mission.baseSessionId,
        ...(mission.workingDirectory ? { cwd: mission.workingDirectory } : {}),
        ...(mission.title ? { title: mission.title } : {}),
      }),
    onMissionRename: undefined,
  };
}

interface MissionsV2Picker {
  requestId: symbol;
  missionsV2: MissionV2SessionMetadata[];
}

interface ListedMissionsV2Picker extends MissionsV2Picker {
  /** The sessions the picker's last listing had. */
  listedMissionV2Ids: ReadonlySet<string>;
  /**
   * Set when the picker listed the leads before the computer list loaded:
   * the leads once it has placed them.
   */
  missionsV2Placed?: Promise<readonly MissionV2SessionMetadata[]>;
}

/**
 * The open picker's Missions 2.0 rows as `missionsV2` lists them again,
 * keeping the titles renamed and the archive state changed since the last
 * listing, and leaving out the rows taken out since. A session that listing
 * didn't have is added.
 */
export function relistMissionsV2(
  picker: ListedMissionsV2Picker,
  missionsV2: readonly MissionV2SessionMetadata[]
): MissionV2SessionMetadata[] {
  const shown = new Map(
    picker.missionsV2.map((mission) => [mission.sessionId, mission])
  );
  return missionsV2.flatMap((mission) => {
    const current = shown.get(mission.sessionId);
    // An archive or restore moves the row between views; this listing
    // predates it, so its own state would move the row back.
    if (current) {
      return [
        { ...mission, title: current.title, archivedAt: current.archivedAt },
      ];
    }
    return picker.listedMissionV2Ids.has(mission.sessionId) ? [] : [mission];
  });
}

/**
 * The remote mission picked in the picker `requestId` opened, as the computer
 * list places it, when the picker listed it before that list loaded: its
 * host may since run as another computer, or be this machine. Undefined when
 * the picker's listing already placed it.
 */
export function placeMissionV2Pick(
  picker: ListedMissionsV2Picker | null,
  requestId: symbol | undefined,
  mission: MissionV2SessionMetadata
): Promise<MissionV2SessionMetadata> | undefined {
  if (!mission.machineId || !picker || picker.requestId !== requestId) {
    return undefined;
  }
  return picker.missionsV2Placed?.then(
    (placed) =>
      placed.find(({ sessionId }) => sessionId === mission.sessionId) ?? mission
  );
}

/**
 * The /missions picker `requestId` opened, with a mission's row shown as
 * given (newest first), replacing the row it had for that mission: an
 * archive or restore moves the row between the Active and Archived views. A
 * picker opened since is left as it is, as it has its own listing.
 */
export function withMissionV2Listed<Picker extends MissionsV2Picker>(
  picker: Picker | null,
  requestId: symbol | undefined,
  mission: MissionV2SessionMetadata
): Picker | null {
  if (!picker || picker.requestId !== requestId) return picker;
  const others = picker.missionsV2.filter(
    ({ sessionId }) => sessionId !== mission.sessionId
  );
  return {
    ...picker,
    missionsV2: [...others, mission].sort(
      (left, right) => right.updatedAt.getTime() - left.updatedAt.getTime()
    ),
  };
}
