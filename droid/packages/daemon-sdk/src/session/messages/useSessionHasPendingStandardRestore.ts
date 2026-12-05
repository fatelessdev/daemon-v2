import { useMemo, useSyncExternalStore } from 'react';

import { SessionStateEvent } from '../state/enums';
import { createSessionStoreSubscribe } from './createSessionStoreSubscribe';

import type { MultiSessionStateManager } from '../state/MultiSessionStateManager';

// SessionRegistered covers a session whose store was populated before the
// hook could resolve its manager; every later change notifies SettingsUpdated.
const DROID_CORE_FALLBACK_EVENTS = [
  SessionStateEvent.SessionRegistered,
  SessionStateEvent.SettingsUpdated,
];

/** True while the session's CLI waits to switch back from Droid Core to Standard models. */
export function useSessionHasPendingStandardRestore(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): boolean {
  const subscribe = useMemo(
    () =>
      createSessionStoreSubscribe(ssm, sessionId, DROID_CORE_FALLBACK_EVENTS),
    [ssm, sessionId]
  );
  const getSnapshot = () =>
    (sessionId &&
      ssm
        ?.getSessionManager(sessionId)
        ?.getStore()
        .getHasPendingStandardRestore()) ||
    false;

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
