import { useMemo, useSyncExternalStore } from 'react';

import { createSessionStoreSubscribe } from './createSessionStoreSubscribe';
import { SessionStateEvent } from '../state/enums';

import type { MultiSessionStateManager } from '../state/MultiSessionStateManager';
import type { SessionArtifact } from '@factory/droid-sdk-core/protocol/session';

const ARTIFACT_STATE_EVENTS = [
  SessionStateEvent.SessionRegistered,
  SessionStateEvent.SettingsUpdated,
];

/** Artifacts the session created through integrations, oldest first. */
export function useSessionArtifacts(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): SessionArtifact[] | null {
  const subscribe = useMemo(
    () => createSessionStoreSubscribe(ssm, sessionId, ARTIFACT_STATE_EVENTS),
    [ssm, sessionId]
  );
  // The store replaces the array on every update, so its reference is a
  // stable snapshot between updates.
  const getSnapshot = () =>
    (sessionId &&
      ssm?.getSessionManager(sessionId)?.getStore().getArtifacts()) ||
    null;

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
