import { useMemo, useSyncExternalStore } from 'react';

import { SessionStateEvent } from '../state/enums';
import { createSessionStoreSubscribe } from './createSessionStoreSubscribe';

import type { MultiSessionStateManager } from '../state/MultiSessionStateManager';

const SHARED_FOLDER_PATH_EVENTS = [
  SessionStateEvent.SessionRegistered,
  SessionStateEvent.LoadStateChanged,
  SessionStateEvent.SettingsUpdated,
];

/**
 * The workstream's local shared folder on the orchestrator's machine, as the
 * orchestrator session's daemon reports it; undefined until it has one.
 */
export function useSessionSharedFolderPath(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): string | undefined {
  const subscribe = useMemo(
    () =>
      createSessionStoreSubscribe(ssm, sessionId, SHARED_FOLDER_PATH_EVENTS),
    [ssm, sessionId]
  );
  const getSnapshot = () =>
    (sessionId &&
      ssm?.getSessionManager(sessionId)?.getStore().getSharedFolderPath()) ||
    undefined;

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
