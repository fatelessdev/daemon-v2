import { useMemo, useSyncExternalStore } from 'react';

import { DroidWorkingState } from '@factory/droid-sdk-core/protocol/droid';

import { WORKING_STATE_EVENTS } from '@/hooks/constants';
import { AgentStatusState } from '@/hooks/enums';
import { createSessionStoreSubscribe } from '@/hooks/utils/sessionStoreSubscribe';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

/**
 * Map DroidWorkingState from the daemon to AgentStatusState used by CLI components.
 */
export function mapWorkingState(state: DroidWorkingState): AgentStatusState {
  switch (state) {
    case DroidWorkingState.Idle:
      return AgentStatusState.Idle;
    case DroidWorkingState.Thinking:
    case DroidWorkingState.Authenticating:
      return AgentStatusState.Thinking;
    case DroidWorkingState.StreamingAssistantMessage:
      return AgentStatusState.Streaming;
    case DroidWorkingState.ExecutingTool:
      return AgentStatusState.ExecutingTool;
    case DroidWorkingState.WaitingForToolConfirmation:
      return AgentStatusState.ToolConfirmation;
    case DroidWorkingState.CompactingConversation:
      return AgentStatusState.Compressing;
    default: {
      // Exhaustive check
      const _exhaustive: never = state;
      return AgentStatusState.Idle;
    }
  }
}

/**
 * Create a getSnapshot function for a given sessionId that reads the raw
 * DroidWorkingState from the SessionStateManager. Since the return is a
 * primitive enum value, no memoization is needed — useSyncExternalStore uses
 * Object.is comparison which handles primitives correctly.
 */
function createGetSnapshot(sessionId: string | null) {
  return (): DroidWorkingState => {
    if (!sessionId) return DroidWorkingState.Idle;
    const adapter = getTuiDaemonAdapter();
    const ssm = adapter.getSessionStateManager();
    const mgr = ssm.getSessionManager(sessionId);
    return mgr?.getDroidWorkingState() ?? DroidWorkingState.Idle;
  };
}

/**
 * Hook that reads the raw DroidWorkingState of a session from the SSM.
 * Idle when sessionId is null or the session is not registered.
 */
export function useSessionDroidWorkingState(
  sessionId: string | null
): DroidWorkingState {
  // Memoize subscribe and getSnapshot so useSyncExternalStore doesn't
  // re-subscribe on every render — only when sessionId changes.
  const subscribe = useMemo(
    () => createSessionStoreSubscribe(sessionId, WORKING_STATE_EVENTS),
    [sessionId]
  );
  const getSnapshot = useMemo(() => createGetSnapshot(sessionId), [sessionId]);

  return useSyncExternalStore(subscribe, getSnapshot);
}

function createGetChangedAtSnapshot(sessionId: string | null) {
  return (): number => {
    if (!sessionId) return 0;
    const adapter = getTuiDaemonAdapter();
    const manager = adapter
      .getSessionStateManager()
      .getSessionManager(sessionId);
    return manager?.getDroidWorkingStateChangedAtMs() ?? 0;
  };
}

/**
 * Hook that reads DroidWorkingState from the active session's SSM using
 * useSyncExternalStore and maps it to AgentStatusState for CLI components.
 *
 * Follows the pattern established in useSessionMessages.ts with
 * memoized subscribe/getSnapshot functions for referential stability.
 *
 * @param sessionId - The active session ID, or null if no session is active.
 * @returns AgentStatusState — Idle when sessionId is null or session not found.
 */
export function useSessionWorkingState(
  sessionId: string | null
): AgentStatusState {
  return mapWorkingState(useSessionDroidWorkingState(sessionId));
}

export function useSessionWorkingStateChangedAt(
  sessionId: string | null
): number {
  const subscribe = useMemo(
    () => createSessionStoreSubscribe(sessionId, WORKING_STATE_EVENTS),
    [sessionId]
  );
  const getSnapshot = useMemo(
    () => createGetChangedAtSnapshot(sessionId),
    [sessionId]
  );

  return useSyncExternalStore(subscribe, getSnapshot);
}
