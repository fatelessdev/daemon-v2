import { useMemo, useSyncExternalStore } from 'react';

import { SessionStateEvent } from '../state/enums';
import { createSessionStoreSubscribe } from './createSessionStoreSubscribe';

import type { MultiSessionStateManager } from '../state/MultiSessionStateManager';

const MIGRATION_STATE_EVENTS = [
  SessionStateEvent.SessionRegistered,
  SessionStateEvent.LoadStateChanged,
  SessionStateEvent.SettingsUpdated,
];

export function useSessionMigrationActive(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): boolean {
  const subscribe = useMemo(
    () => createSessionStoreSubscribe(ssm, sessionId, MIGRATION_STATE_EVENTS),
    [ssm, sessionId]
  );
  const getSnapshot = () =>
    (sessionId &&
      ssm?.getSessionManager(sessionId)?.getStore().getMigrationActive()) ||
    false;

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** The active migration's records directory, as reported by the session's CLI. */
export function useSessionMigrationDirectory(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): string | undefined {
  const subscribe = useMemo(
    () => createSessionStoreSubscribe(ssm, sessionId, MIGRATION_STATE_EVENTS),
    [ssm, sessionId]
  );
  const getSnapshot = () =>
    (sessionId &&
      ssm?.getSessionManager(sessionId)?.getStore().getMigrationDirectory()) ||
    undefined;

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
