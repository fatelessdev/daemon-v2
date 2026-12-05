import { useEffect, useRef } from 'react';

import { useMountEffect } from '@/hooks/useMountEffect';
import {
  getRemoteDaemonMachineId,
  getUnreachableMachines,
  isDroidActive,
} from '@/services/droids-view/droidState';
import { RemoteCallSource } from '@/services/droids-view/enums';
import { getLiveRemoteSessionStore } from '@/services/droids-view/LiveRemoteSessionStore';
import { getRemoteSessionWarmer } from '@/services/droids-view/RemoteSessionWarmer';
import type { RemoteSessionWarmerHold } from '@/services/droids-view/RemoteSessionWarmerHold';
import type { DroidNode, WarmCandidate } from '@/services/droids-view/types';
import { MachineState } from '@/services/machines/enums';
import type { MachineEntry } from '@/services/machines/types';
import {
  MISSION_IDLE_PRELOAD_LIMIT,
  MISSION_PRELOAD_LIMIT,
} from '@/services/mission-v2/constants';

const byLatestActivity = (left: WarmCandidate, right: WarmCandidate): number =>
  right.lastActivityAt - left.lastActivityAt;

/**
 * The droids of `nodes` on remote computers the inventory lists. A computer
 * it doesn't list yet is left out until it does, so the warmer dials it then.
 * Unless `wakes` is false, a participant that works or waits, or one of the
 * {@link MISSION_IDLE_PRELOAD_LIMIT} latest idle ones on a reachable
 * computer, wakes its computer: the user is likely to open it next.
 */
function listWarmCandidates(
  nodes: readonly DroidNode[],
  machinesById: ReadonlyMap<string, MachineEntry>,
  wakes: boolean
): WarmCandidate[] {
  const candidates = nodes.flatMap(({ droid, prompt }) => {
    const machineId = getRemoteDaemonMachineId(droid.machineId);
    // A daemon refuses to load an archived session, so waking it is waste.
    if (!machineId || !machinesById.has(machineId) || droid.archived) {
      return [];
    }
    const active = isDroidActive(droid.workingState, prompt);
    return [
      {
        sessionId: droid.sessionId,
        machineId,
        active,
        wake: wakes && active,
        lastActivityAt: droid.lastActivityAt,
      },
    ];
  });
  if (!wakes) return candidates;
  const unreachable = getUnreachableMachines([...machinesById.values()]);
  for (const candidate of candidates
    .filter(({ active, machineId }) => !active && !unreachable.has(machineId))
    .sort(byLatestActivity)
    .slice(0, MISSION_IDLE_PRELOAD_LIMIT)) {
    candidate.wake = true;
  }
  return candidates;
}

/**
 * Loads up to {@link MISSION_PRELOAD_LIMIT} of `candidates` that work or
 * wait, the latest active first, once their daemons list them as opened;
 * and the latest idle ones once their computers are listed, while the
 * roster's visit has started fewer than {@link MISSION_IDLE_PRELOAD_LIMIT}
 * such loads (`idleLoads`). Loading an idle participant its daemon has
 * closed starts a worker for it there.
 */
function preload(
  candidates: readonly WarmCandidate[],
  idleLoads: Set<string>
): void {
  const sessions = getLiveRemoteSessionStore();
  const warmer = getRemoteSessionWarmer();
  const active = candidates
    .filter((candidate) => candidate.active)
    .sort(byLatestActivity)
    .slice(0, MISSION_PRELOAD_LIMIT);
  for (const { sessionId, machineId } of active) {
    if (sessions.isOpened(sessionId, machineId)) {
      warmer.preload(sessionId, machineId, RemoteCallSource.MissionRoster);
    }
  }
  for (const { sessionId, machineId, active: isActive, wake } of candidates) {
    if (isActive || !wake || !sessions.getListing(machineId)) continue;
    if (!idleLoads.has(sessionId)) {
      // Newer participants can displace one from the latest while its load
      // runs on, so the budget counts every load the visit started.
      if (idleLoads.size >= MISSION_IDLE_PRELOAD_LIMIT) continue;
      if (warmer.getLoad(sessionId)) continue;
    }
    warmer.preload(sessionId, machineId, RemoteCallSource.MissionRoster);
    if (warmer.getLoad(sessionId)) idleLoads.add(sessionId);
  }
}

function isConnectedIn(
  machinesById: ReadonlyMap<string, MachineEntry>
): (machineId: string) => boolean {
  return (machineId) =>
    machinesById.get(machineId)?.state === MachineState.Connected;
}

/**
 * While a view is open, dials the computers of `nodes`, the sessions it
 * opens, without waking them, the selected one's first, and again whenever
 * the selection moves to one whose computer isn't connected. A computer a
 * dial found paused is woken when a participant there works or waits on the
 * user, or is one of the latest idle participants. The live remote session
 * store dials them while a mission is on screen, roster open or not.
 * Also loads those participants ahead of being opened (see {@link preload}),
 * so opening one from the roster finds it loaded; with the roster closed, a
 * mission loads none. `dialOnly` only dials: it never wakes a computer or
 * loads a session, for a view that loads what it shows itself.
 */
export function useMissionRosterWarmup(
  nodes: readonly DroidNode[],
  machinesById: ReadonlyMap<string, MachineEntry>,
  selectedSessionId: string | undefined,
  { dialOnly = false }: { dialOnly?: boolean } = {}
): void {
  const holdRef = useRef<RemoteSessionWarmerHold | null>(null);
  const candidatesRef = useRef<readonly WarmCandidate[]>([]);
  const idleLoadsRef = useRef(new Set<string>());
  useMountEffect(() => {
    const hold = getRemoteSessionWarmer().hold();
    holdRef.current = hold;
    idleLoadsRef.current = new Set();
    // A listing can find a participant opened without changing its row.
    const unsubscribe = getLiveRemoteSessionStore().subscribe(() => {
      if (!dialOnly) preload(candidatesRef.current, idleLoadsRef.current);
    });
    return () => {
      unsubscribe();
      hold.release();
      holdRef.current = null;
    };
  });
  useEffect(() => {
    const hold = holdRef.current;
    if (!hold) return;
    const candidates = listWarmCandidates(nodes, machinesById, !dialOnly);
    candidatesRef.current = candidates;
    hold.warm(candidates, {
      isConnected: isConnectedIn(machinesById),
      priority: selectedSessionId,
    });
    if (!dialOnly) preload(candidates, idleLoadsRef.current);
  }, [nodes, machinesById, selectedSessionId, dialOnly]);
}
