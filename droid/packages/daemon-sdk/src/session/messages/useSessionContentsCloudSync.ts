import { useMemo, useSyncExternalStore } from 'react';

import { SessionStateEvent } from '../state/enums';
import { createSessionStoreSubscribe } from './createSessionStoreSubscribe';

import type { MultiSessionStateManager } from '../state/MultiSessionStateManager';

const CONTENTS_CLOUD_SYNC_EVENTS = [
  SessionStateEvent.SessionRegistered,
  SessionStateEvent.LoadStateChanged,
  SessionStateEvent.SettingsUpdated,
];

/**
 * True once the session's daemon has reported that its cloud session sync
 * carries the session's contents off the machine; false while unknown,
 * including from daemons that never report it.
 */
export function useSessionContentsCloudSync(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): boolean {
  const subscribe = useMemo(
    () =>
      createSessionStoreSubscribe(ssm, sessionId, CONTENTS_CLOUD_SYNC_EVENTS),
    [ssm, sessionId]
  );
  const getSnapshot = () =>
    (sessionId &&
      ssm?.getSessionManager(sessionId)?.getStore().getContentsCloudSync()) ||
    false;

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
