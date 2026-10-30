import { useMemo, useSyncExternalStore } from 'react';

import { DroidWorkingState } from '@factory/droid-sdk-core/protocol/droid';

import { createSessionStoreSubscribe } from './createSessionStoreSubscribe';
import { SessionStateEvent } from '../state/enums';

import type { MultiSessionStateManager } from '../state/MultiSessionStateManager';

const WORKING_STATE_EVENTS = [
  SessionStateEvent.SessionRegistered,
  SessionStateEvent.LoadStateChanged,
  SessionStateEvent.WorkingStateChanged,
];

function getWorkingStateSnapshot(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): DroidWorkingState {
  if (!ssm || !sessionId) return DroidWorkingState.Idle;
  const mgr = ssm.getSessionManager(sessionId);
  if (!mgr) return DroidWorkingState.Idle;
  return mgr.getDroidWorkingState();
}

function createGetSnapshot(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
) {
  return (): DroidWorkingState => getWorkingStateSnapshot(ssm, sessionId);
}

function getWorkingStateChangedAtSnapshot(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): number {
  if (!ssm || !sessionId) return 0;
  return (
    ssm.getSessionManager(sessionId)?.getDroidWorkingStateChangedAtMs() ?? 0
  );
}

/**
 * Hook that reads `DroidWorkingState` from the active session's SSM. Returns
 * `DroidWorkingState.Idle` when the SSM or session is not available.
 */
export function useSessionWorkingState(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): DroidWorkingState {
  const subscribe = useMemo(
    () => createSessionStoreSubscribe(ssm, sessionId, WORKING_STATE_EVENTS),
    [ssm, sessionId]
  );
  const getSnapshot = useMemo(
    () => createGetSnapshot(ssm, sessionId),
    [ssm, sessionId]
  );

  return useSyncExternalStore(subscribe, getSnapshot);
}

export function useSessionWorkingStateChangedAt(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): number {
  const subscribe = useMemo(
    () => createSessionStoreSubscribe(ssm, sessionId, WORKING_STATE_EVENTS),
    [ssm, sessionId]
  );
  const getSnapshot = useMemo(
    () => () => getWorkingStateChangedAtSnapshot(ssm, sessionId),
    [ssm, sessionId]
  );

  return useSyncExternalStore(subscribe, getSnapshot);
}
