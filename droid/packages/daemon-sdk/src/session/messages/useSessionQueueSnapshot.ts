import { useMemo, useSyncExternalStore } from 'react';

import { SessionStateEvent } from '../state/enums';
import { createSessionStoreSubscribe } from './createSessionStoreSubscribe';

import type { MultiSessionStateManager } from '../state/MultiSessionStateManager';
import type { SessionQueueSnapshotState } from '../state/types';

function createGetSnapshot(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
) {
  return (): SessionQueueSnapshotState | null => {
    if (!ssm || !sessionId) return null;
    return (
      ssm.getSessionManager(sessionId)?.getStore().getQueueSnapshot() ?? null
    );
  };
}

/**
 * Hook that reads the session's whole queue as its runner last reported it,
 * every member's prompts in the order the session takes them. Returns `null`
 * until the runner reports it (older runners never do) or when the SSM or
 * session is unavailable.
 */
export function useSessionQueueSnapshot(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): SessionQueueSnapshotState | null {
  const subscribe = useMemo(
    () =>
      createSessionStoreSubscribe(ssm, sessionId, [
        SessionStateEvent.SessionRegistered,
        SessionStateEvent.LoadStateChanged,
        SessionStateEvent.QueuedMessagesUpdated,
      ]),
    [ssm, sessionId]
  );
  const getSnapshot = useMemo(
    () => createGetSnapshot(ssm, sessionId),
    [ssm, sessionId]
  );

  return useSyncExternalStore(subscribe, getSnapshot);
}
