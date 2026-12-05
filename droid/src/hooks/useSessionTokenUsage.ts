/**
 * Hook to read token usage from the daemon's SessionStateManager (SSM).
 *
 * Uses useSyncExternalStore to efficiently subscribe to token usage changes
 * for a specific session. Returns the latest main-conversation call's token
 * count (input + output + cache read).
 *
 * @param sessionId - Session to read token usage from (null if no active session)
 * @returns Last-call compaction token count, or null if no data is available
 */

import { useMemo, useSyncExternalStore } from 'react';

import { SessionStateEvent } from '@factory/daemon-sdk/session';

import { createSessionStoreSubscribe } from '@/hooks/utils/sessionStoreSubscribe';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';
import { computeLastCallCompactionTokens } from '@/utils/contextUsage';
import type { LastCallCompactionTokensInput } from '@/utils/types';

/**
 * The per-session SSM store is only populated after the async post-mount load,
 * so on resume read the already-restored last-call usage from the in-process
 * SessionService for the current session until the store catches up.
 */
function readInProcessLastCall(
  sessionId: string
): LastCallCompactionTokensInput | null {
  const sessionService = getSessionService();
  return sessionService.getCurrentSessionId() === sessionId
    ? sessionService.getLastCallTokenUsage()
    : null;
}

/**
 * Create a getSnapshot function for a given sessionId. Reads last-call token
 * usage from the SSM store, falling back to the in-process SessionService, and
 * returns the compaction count.
 */
function createGetSnapshot(sessionId: string | null) {
  return (): number | null => {
    if (!sessionId) return null;
    const adapter = getTuiDaemonAdapter();
    const ssm = adapter.getSessionStateManager();
    const mgr = ssm.getSessionManager(sessionId);

    const lastCall =
      mgr?.getStore().getLastCallTokenUsage?.() ??
      readInProcessLastCall(sessionId);
    if (!lastCall) return null;
    const tokenCount = computeLastCallCompactionTokens(lastCall);
    return tokenCount > 0 ? tokenCount : null;
  };
}

/**
 * Hook that reads the latest main-conversation call's token usage from the
 * active session's SSM using useSyncExternalStore.
 *
 * Returns null if:
 * - No sessionId provided
 * - Session manager doesn't exist
 * - No token usage data available
 *
 * @param sessionId - Session ID to read token usage from
 * @returns Last-call compaction token count, or null
 */
export function useSessionTokenUsage(sessionId: string | null): number | null {
  const subscribe = useMemo(
    () =>
      createSessionStoreSubscribe(sessionId, [
        SessionStateEvent.SessionRegistered,
        SessionStateEvent.SessionMetadataUpdated,
      ]),
    [sessionId]
  );
  const getSnapshot = useMemo(() => createGetSnapshot(sessionId), [sessionId]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Share of the context window the session's last call filled (0-1), or null
 * before any call. Meters fall back to it when the last call's token counts
 * are hidden from the viewer and read as zero.
 */
export function useSessionContextUsageRatio(
  sessionId: string | null
): number | null {
  const subscribe = useMemo(
    () =>
      createSessionStoreSubscribe(sessionId, [
        SessionStateEvent.SessionRegistered,
        SessionStateEvent.SessionMetadataUpdated,
      ]),
    [sessionId]
  );
  const getSnapshot = useMemo(
    () => (): number | null => {
      if (!sessionId) return null;
      const store = getTuiDaemonAdapter()
        .getSessionStateManager()
        .getSessionManager(sessionId)
        ?.getStore();
      const storeRatio = store?.getContextUsageRatio?.() ?? null;
      if (storeRatio !== null || store?.getLastCallTokenUsage?.()) {
        return storeRatio;
      }
      const sessionService = getSessionService();
      return sessionService.getCurrentSessionId() === sessionId
        ? (sessionService.getContextUsageRatio() ?? null)
        : null;
    },
    [sessionId]
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
