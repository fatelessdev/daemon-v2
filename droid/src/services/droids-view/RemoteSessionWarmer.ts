import { SessionLoadState } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';

import { ComputerConnectIntent } from '@/services/daemon/enums';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { DROIDS_VIEW_WARM_RETRY_GAP_MS } from '@/services/droids-view/constants';
import {
  logRemoteCall,
  scopedToOwner,
} from '@/services/droids-view/droidState';
import {
  type RemoteCallSource,
  RemoteCallTarget,
  WarmerCallReason,
} from '@/services/droids-view/enums';
import { RemoteSessionWarmerHold } from '@/services/droids-view/RemoteSessionWarmerHold';
import type {
  RemoteSessionLoad,
  RemoteSessionWarmerDeps,
} from '@/services/droids-view/types';
import { MachineState } from '@/services/machines/enums';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import { getRoutableMachines } from '@/services/machines/utils';

/**
 * Dials, without waking, the machines of the droids a view shows, so
 * opening one finds its machine connected, and loads the droids that work
 * or wait there, so their rows follow their live sessions. A computer a
 * dial found paused is woken when a droid there is likely to be opened
 * next. Views hold it while open. A dial that ignores a recent failure, for
 * a droid that works, waits or is selected, runs at most once per
 * {@link DROIDS_VIEW_WARM_RETRY_GAP_MS} per machine across views; within
 * that gap the machine is dialed only if no recent failure holds it off.
 */
export class RemoteSessionWarmer {
  private readonly deps: RemoteSessionWarmerDeps;

  private readonly retriedAt = new Map<string, number>();

  /**
   * Sessions loaded or loading on their machine's current connection. A
   * failed load isn't retried until its machine connects again; one that
   * finished is reused until its session unloads.
   */
  private readonly loads = new Map<string, RemoteSessionLoad>();

  private unsubscribeMachines: (() => void) | undefined;

  private disposed = false;

  constructor(deps: RemoteSessionWarmerDeps) {
    this.deps = deps;
  }

  /** A view's hold. */
  hold(): RemoteSessionWarmerHold {
    return new RemoteSessionWarmerHold(this.deps, this);
  }

  /**
   * Whether a dial may ignore a recent failure of this machine now; claims
   * the machine's retry when it may.
   */
  claimRetry(machineId: string): boolean {
    const now = this.deps.now();
    const last = this.retriedAt.get(machineId);
    if (last !== undefined && now - last < DROIDS_VIEW_WARM_RETRY_GAP_MS) {
      return false;
    }
    this.retriedAt.set(machineId, now);
    return true;
  }

  /** The session's load on its machine's current connection, if any. */
  getLoad(sessionId: string): RemoteSessionLoad | undefined {
    return this.loads.get(sessionId);
  }

  /**
   * Loads, without opening, a session on a connected machine; one its daemon
   * has closed starts a worker there. Returns the session's load, reusing the
   * one already started. When that load finished but the session has since
   * unloaded (this TUI evicted it or its daemon closed it), starts a new one.
   * `source` names the caller in the call log.
   */
  load(
    sessionId: string,
    machineId: string,
    source: RemoteCallSource
  ): RemoteSessionLoad {
    const existing = this.loads.get(sessionId);
    const unloadedSince = existing?.loaded && this.deps.isUnloaded(sessionId);
    if (existing && !unloadedSince) return existing;
    if (!this.disposed) {
      this.unsubscribeMachines ??= this.deps.subscribeMachines(() =>
        this.dropDisconnectedLoads()
      );
    }
    logRemoteCall({
      source,
      target: RemoteCallTarget.Daemon,
      method: 'load_session',
      machine: { id: machineId, machines: this.deps.getMachines() },
      reason: WarmerCallReason.Preload,
    });
    const load: RemoteSessionLoad = {
      machineId,
      loaded: false,
      done: this.deps.loadSession(sessionId, machineId).then(
        () => {
          load.loaded = true;
          return true;
        },
        (error: unknown) => {
          logWarn('[DroidsView] Could not load a droid working elsewhere', {
            sessionId,
            machineId,
            cause: error,
          });
          return false;
        }
      ),
    };
    this.loads.set(sessionId, load);
    return load;
  }

  /**
   * Loads a session its machine's daemon listed as opened, unless this TUI
   * already holds it or loads it, even one its daemon has since closed:
   * loading that again is left to {@link load}.
   */
  preload(
    sessionId: string,
    machineId: string,
    source: RemoteCallSource
  ): void {
    if (this.loads.has(sessionId) || this.deps.hasSession(sessionId)) return;
    this.load(sessionId, machineId, source);
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeMachines?.();
    this.unsubscribeMachines = undefined;
    this.loads.clear();
  }

  /** A machine that drops loses its loads, so they load again once it is back. */
  private dropDisconnectedLoads(): void {
    const connected = new Set(
      this.deps
        .getMachines()
        .filter(({ state }) => state === MachineState.Connected)
        .map(({ id }) => id)
    );
    for (const [sessionId, { machineId }] of this.loads) {
      if (!connected.has(machineId)) this.loads.delete(sessionId);
    }
  }
}

/** The daemon adapter's warmer, whose loads belong to that adapter. */
const getAdapterWarmer = scopedToOwner(
  () => getTuiDaemonAdapter(),
  (adapter) => {
    const inventory = getMachineInventory();
    return new RemoteSessionWarmer({
      discoverMachines: (machineIds, options) =>
        inventory.discoverMachines(machineIds, options),
      wakeMachine: (machineId) => {
        inventory
          .connect(machineId, ComputerConnectIntent.Wake)
          .catch((error: unknown) => {
            logWarn('[DroidsView] Could not wake a computer ahead of opening', {
              machineId,
              cause: error,
            });
          });
      },
      getMachines: () => getRoutableMachines(inventory.getState()),
      subscribeMachines: (listener) => inventory.subscribe(listener),
      hasSession: (sessionId) =>
        adapter.getSessionStateManager().getSessionManager(sessionId) !== null,
      isUnloaded: (sessionId) =>
        adapter.getSessionStateManager().getSessionLoadState(sessionId) ===
        SessionLoadState.NotLoaded,
      loadSession: async (sessionId, machineId) => {
        // A load the user didn't ask for keeps the session's attribution.
        await adapter.loadSession({
          sessionId,
          machineId,
          sessionOriginHint: undefined,
          background: true,
        });
      },
      now: Date.now,
    });
  }
);

export function getRemoteSessionWarmer(): RemoteSessionWarmer {
  return getAdapterWarmer();
}
