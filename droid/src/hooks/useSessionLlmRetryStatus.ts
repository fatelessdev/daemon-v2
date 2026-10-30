import { useMemo, useSyncExternalStore } from 'react';

import { SessionStateEvent } from '@factory/daemon-sdk/session';

import { createSessionStoreSubscribe } from '@/hooks/utils/sessionStoreSubscribe';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

import type { LlmRetryInfo } from '@factory/daemon-sdk/messages';

function createGetSnapshot(sessionId: string | null) {
  return (): LlmRetryInfo | null => {
    if (!sessionId) return null;
    const adapter = getTuiDaemonAdapter();
    const ssm = adapter.getSessionStateManager();
    const mgr = ssm.getSessionManager(sessionId);
    if (!mgr) return null;
    return mgr.getStore().getLlmRetryStatus();
  };
}

/**
 * Hook that reads the active session's transient LLM retry status from the SSM,
 * mirroring useSessionWorkingState. Returns `null` when no retry is in progress
 * so the status banner can show "Retrying..." during provider backoff instead
 * of an apparent hang.
 */
export function useSessionLlmRetryStatus(
  sessionId: string | null
): LlmRetryInfo | null {
  const subscribe = useMemo(
    () =>
      createSessionStoreSubscribe(sessionId, [
        SessionStateEvent.SessionRegistered,
        SessionStateEvent.LoadStateChanged,
        SessionStateEvent.SessionMetadataUpdated,
      ]),
    [sessionId]
  );
  const getSnapshot = useMemo(() => createGetSnapshot(sessionId), [sessionId]);

  return useSyncExternalStore(subscribe, getSnapshot);
}
