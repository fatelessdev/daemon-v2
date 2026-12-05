import { useMemo, useSyncExternalStore } from 'react';

import { SessionStateEvent } from '../state/enums';
import { createSessionStoreSubscribe } from './createSessionStoreSubscribe';

import type { MultiSessionStateManager } from '../state/MultiSessionStateManager';
import type { LlmRetryInfo } from '@factory/droid-sdk-core/protocol/droid';

/**
 * Shared banner copy for an in-progress LLM retry so the CLI spinner and the
 * web/desktop composer status cannot drift. Callers must gate rendering on
 * their own working-state model: the status may linger in the store after
 * lifecycle events that end a session without progress, so it must not render
 * for an idle session.
 */
export function formatLlmRetryBanner(
  status: Pick<LlmRetryInfo, 'attempt'>
): string {
  return `Retrying the model request (attempt ${status.attempt})...`;
}

function getLlmRetryStatusSnapshot(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): LlmRetryInfo | null {
  if (!ssm || !sessionId) return null;
  const mgr = ssm.getSessionManager(sessionId);
  if (!mgr) return null;
  return mgr.getStore().getLlmRetryStatus();
}

function createGetSnapshot(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
) {
  return (): LlmRetryInfo | null => getLlmRetryStatusSnapshot(ssm, sessionId);
}

/**
 * Hook that reads the active session's transient LLM retry status from the SSM.
 * Returns `null` when no retry is in progress (or the SSM/session is
 * unavailable). Lets chat surfaces show "retrying" during provider overload
 * backoff instead of an apparent hang.
 */
export function useSessionLlmRetryStatus(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): LlmRetryInfo | null {
  const subscribe = useMemo(
    () =>
      createSessionStoreSubscribe(ssm, sessionId, [
        SessionStateEvent.SessionRegistered,
        SessionStateEvent.LoadStateChanged,
        SessionStateEvent.SessionMetadataUpdated,
      ]),
    [ssm, sessionId]
  );
  const getSnapshot = useMemo(
    () => createGetSnapshot(ssm, sessionId),
    [ssm, sessionId]
  );

  return useSyncExternalStore(subscribe, getSnapshot);
}
