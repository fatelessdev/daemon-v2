import { listBackendSessionMessages, readBackendSession } from '@/api/sessions';
import { getRemoteComputerDaemonService } from '@/services/daemon/RemoteComputerDaemonService';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { scopedToOwner } from '@/services/droids-view/droidState';
import { getLiveRemoteSessionStore } from '@/services/droids-view/LiveRemoteSessionStore';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import { getRoutableMachines } from '@/services/machines/utils';
import { isMissionsV2TuiFlagEnabled } from '@/services/mission/missionV2Access';
import {
  listLocalMissionRoster,
  listMissionRoster,
  readMissionAgentCwds,
  readMissionLead,
} from '@/services/mission-v2/agents';
import { MissionStorageMode } from '@/services/mission-v2/enums';
import { getMissionLocalComputerId } from '@/services/mission-v2/machines';
import {
  canListMissionSessionsElsewhere,
  getMissionStorageMode,
} from '@/services/mission-v2/mode';
import {
  loadMissionPreviews,
  saveMissionPreviews,
} from '@/services/mission-v2/previewCache';
import { MissionRosterStore } from '@/services/mission-v2/rosterStore';
import { resolveMissionV2Identity } from '@/services/mission-v2/session';
import type { MissionRosterStoreDeps } from '@/services/mission-v2/types';
import { createChangeSignal } from '@/utils/changeSignal';

/**
 * One roster store per mission, created as each is first asked for, so
 * missions list side by side: the one on screen and any the Droids view
 * shows.
 */
export class MissionRosterStores {
  private readonly stores = new Map<string, MissionRosterStore>();

  private readonly changes = createChangeSignal('MissionRosterStores');

  /** The held stores, replaced whenever one is held, let go or relisted. */
  private held: readonly MissionRosterStore[] = [];

  /** The remote machines each mission's store holds connections to. */
  private readonly connections = new Map<string, readonly string[]>();

  private readonly deps: MissionRosterStoreDeps;

  constructor(deps: MissionRosterStoreDeps) {
    this.deps = deps;
  }

  get(missionId: string): MissionRosterStore {
    let store = this.stores.get(missionId);
    if (!store) {
      store = new MissionRosterStore(
        missionId,
        {
          ...this.deps,
          holdConnections: (machineIds) =>
            this.holdConnections(missionId, machineIds),
        },
        () => this.publishHeld()
      );
      store.subscribe(() => {
        if (store?.isHeld()) this.publishHeld();
      });
      this.stores.set(missionId, store);
    }
    return store;
  }

  readonly subscribe = this.changes.subscribe;

  /** The stores something holds; a new array on every change to one. */
  readonly getHeld = (): readonly MissionRosterStore[] => this.held;

  dispose(): void {
    for (const store of this.stores.values()) store.dispose();
    this.stores.clear();
    this.changes.clear();
  }

  /**
   * The daemon service holds one set of mission connections, so it gets
   * every mission's machines at once.
   */
  private holdConnections(
    missionId: string,
    machineIds: readonly string[]
  ): void {
    this.connections.set(missionId, machineIds);
    this.deps.holdConnections([
      ...new Set([...this.connections.values()].flat()),
    ]);
  }

  private publishHeld(): void {
    this.held = [...this.stores.values()].filter((store) => store.isHeld());
    this.changes.notify();
  }
}

/**
 * The daemon adapter's roster stores, with that adapter's missions, computer
 * id, titles and previews.
 */
const getAdapterRosterStores = scopedToOwner(
  () => getTuiDaemonAdapter(),
  (adapter) =>
    new MissionRosterStores({
      listRoster: (identity, sessionMachineId) =>
        listMissionRoster(identity, { machineId: sessionMachineId }),
      readLead: readMissionLead,
      listLocalRoster: listLocalMissionRoster,
      readAgentCwds: readMissionAgentCwds,
      listsOnSessionMachine: (identity) =>
        getMissionStorageMode(identity) ===
        MissionStorageMode.SyncOffSingleMachine,
      getLocalComputerId: getMissionLocalComputerId,
      registerSession: (sessionId, machineId) =>
        adapter.registerMissionSession(sessionId, machineId),
      forgetSessions: (sessionIds) => adapter.forgetMissionSessions(sessionIds),
      isMachineConnected: (machineId) => adapter.isMachineConnected(machineId),
      readDaemonMessages: async (query) =>
        (await adapter.getSessionMessages(query)).messages,
      readBackendMessages: (query) => listBackendSessionMessages(query),
      canReadBackend: canListMissionSessionsElsewhere,
      getSessionManager: (sessionId) =>
        adapter.getSessionStateManager().getSessionManager(sessionId),
      listOpenedLocally: async () =>
        (await adapter.listOpenedSessions()).map(({ sessionId }) => sessionId),
      getHostComputerId: () =>
        getMachineInventory().getState().hostComputer?.id,
      getLiveSessions: getLiveRemoteSessionStore,
      holdConnections: (machineIds) =>
        getRemoteComputerDaemonService().holdMissionConnections(machineIds),
      loadPreviews: loadMissionPreviews,
      savePreviews: saveMissionPreviews,
      getMachines: () => getRoutableMachines(getMachineInventory().getState()),
    })
);

export function getMissionRosterStores(): MissionRosterStores {
  return getAdapterRosterStores();
}

export function getMissionRosterStore(missionId: string): MissionRosterStore {
  return getAdapterRosterStores().get(missionId);
}

/**
 * Starts listing the mission of a session on another computer that a launch
 * resumes, from the tags its backend row carries, so the roster lists while
 * that computer connects and the session loads. Nothing outside a mission.
 */
export async function primeMissionRoster(
  sessionId: string,
  machineId: string
): Promise<void> {
  if (!isMissionsV2TuiFlagEnabled()) return;
  const row = await readBackendSession(sessionId);
  const identity = resolveMissionV2Identity(row?.tags ?? undefined, sessionId);
  if (identity) {
    getMissionRosterStore(identity.missionId).prime(identity, machineId);
  }
}
