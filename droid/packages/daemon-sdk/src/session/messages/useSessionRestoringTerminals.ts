import { useMemo, useSyncExternalStore } from 'react';

import { SessionStateEvent } from '../state/enums';
import { createSessionStoreSubscribe } from './createSessionStoreSubscribe';

import type { MultiSessionStateManager } from '../state/MultiSessionStateManager';

/**
 * Whether the session's load has yet to list the terminals the daemon kept
 * running, so its terminal list may be incomplete although it shows as
 * Loaded. `false` when the SSM or session is not available.
 */
export function useSessionRestoringTerminals(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): boolean {
  const subscribe = useMemo(
    () =>
      createSessionStoreSubscribe(ssm, sessionId, [
        SessionStateEvent.SessionRegistered,
        SessionStateEvent.SessionMetadataUpdated,
      ]),
    [ssm, sessionId]
  );
  const getSnapshot = useMemo(
    () => () =>
      ssm && sessionId
        ? (ssm.getSessionManager(sessionId)?.isRestoringTerminals() ?? false)
        : false,
    [ssm, sessionId]
  );

  return useSyncExternalStore(subscribe, getSnapshot);
}
