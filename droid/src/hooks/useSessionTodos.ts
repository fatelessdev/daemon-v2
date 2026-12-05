import { useMemo, useSyncExternalStore } from 'react';

import { SessionStateEvent } from '@factory/daemon-sdk/session';

import { createSessionStoreSubscribe } from '@/hooks/utils/sessionStoreSubscribe';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

import type { TodoWriteToolParams } from '@factory/droid-core/tools/definitions/todo';

/**
 * The plan the session currently has applied. The daemon-SDK owns which
 * TodoWrite is applied: it withdraws a call whose result is an interrupted
 * error and keeps the last applied plan under a completion still pending, so
 * this reads that state rather than re-deriving it from tool inputs here. A
 * second scan of the transcript cannot see results and would pin a plan the
 * daemon has already withdrawn.
 */
function createGetSnapshot(sessionId: string | null) {
  return (): TodoWriteToolParams | null => {
    if (!sessionId) return null;
    const manager = getTuiDaemonAdapter()
      .getSessionStateManager()
      .getSessionManager(sessionId);
    return manager?.getCurrentTodos() ?? null;
  };
}

export function useSessionTodos(
  sessionId: string | null
): TodoWriteToolParams | null {
  const subscribe = useMemo(
    () =>
      createSessionStoreSubscribe(sessionId, [
        SessionStateEvent.SessionRegistered,
        SessionStateEvent.MessageThreadUpdated,
        SessionStateEvent.TodoListUpdated,
      ]),
    [sessionId]
  );
  const getSnapshot = useMemo(() => createGetSnapshot(sessionId), [sessionId]);

  return useSyncExternalStore(subscribe, getSnapshot);
}
