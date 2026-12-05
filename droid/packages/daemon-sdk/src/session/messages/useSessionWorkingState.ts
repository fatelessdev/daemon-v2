import { useMemo, useSyncExternalStore } from 'react';

import {
  DroidWorkingState,
  type DroidDisplayState,
} from '@factory/droid-sdk-core/protocol/droid';

import { SessionStateEvent } from '../state/enums';
import { createSessionStoreSubscribe } from './createSessionStoreSubscribe';

import type { MultiSessionStateManager } from '../state/MultiSessionStateManager';
import type { SessionStateManager } from '../state/SessionStateManager';
import type {
  SessionPromptAnswer,
  SessionStateEventName,
} from '../state/types';

const WORKING_STATE_EVENTS = [
  SessionStateEvent.SessionRegistered,
  SessionStateEvent.LoadStateChanged,
  SessionStateEvent.WorkingStateChanged,
];

const PROMPT_ANSWER_EVENTS = [
  SessionStateEvent.SessionRegistered,
  SessionStateEvent.LoadStateChanged,
  SessionStateEvent.PromptAnswered,
];

/** Reads `read(manager)` on each of `events`, or `fallback` without a manager. */
function useSessionWorkingStateValue<T>(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null,
  read: (manager: SessionStateManager) => T,
  fallback: T,
  events: readonly SessionStateEventName[] = WORKING_STATE_EVENTS
): T {
  const subscribe = useMemo(
    () => createSessionStoreSubscribe(ssm, sessionId, events),
    [ssm, sessionId, events]
  );
  const getSnapshot = useMemo(
    () => (): T => {
      const manager =
        ssm && sessionId ? ssm.getSessionManager(sessionId) : null;
      return manager ? read(manager) : fallback;
    },
    [ssm, sessionId, read, fallback]
  );

  return useSyncExternalStore(subscribe, getSnapshot);
}

const readWorkingState = (manager: SessionStateManager): DroidWorkingState =>
  manager.getDroidWorkingState();
const readDisplayState = (manager: SessionStateManager): DroidDisplayState =>
  manager.getDisplayState();
const readIsIdle = (manager: SessionStateManager): boolean =>
  manager.getDroidWorkingState() === DroidWorkingState.Idle;
const readWorkingStateChangedAt = (manager: SessionStateManager): number =>
  manager.getDroidWorkingStateChangedAtMs();
const readLastPromptAnswer = (
  manager: SessionStateManager
): SessionPromptAnswer | undefined => manager.getLastPromptAnswer();

/**
 * Hook that reads `DroidWorkingState` from the active session's SSM. Returns
 * `DroidWorkingState.Idle` when the SSM or session is not available.
 */
export function useSessionWorkingState(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): DroidWorkingState {
  return useSessionWorkingStateValue(
    ssm,
    sessionId,
    readWorkingState,
    DroidWorkingState.Idle
  );
}

/**
 * Like {@link useSessionWorkingState}, refined while Idle by what the worker
 * still owes. For labels and status dots, not for turn decisions.
 */
export function useSessionDisplayState(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): DroidDisplayState {
  return useSessionWorkingStateValue(
    ssm,
    sessionId,
    readDisplayState,
    DroidWorkingState.Idle
  );
}

/**
 * Whether the session's Droid is idle. A turn moves through several busy
 * states per tool call, so a consumer that only tells idle from busy reads
 * this instead of `useSessionWorkingState` to skip the busy-to-busy changes.
 * `true` when the SSM or session is not available.
 */
export function useSessionIsIdle(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): boolean {
  return useSessionWorkingStateValue(ssm, sessionId, readIsIdle, true);
}

export function useSessionWorkingStateChangedAt(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): number {
  return useSessionWorkingStateValue(
    ssm,
    sessionId,
    readWorkingStateChangedAt,
    0
  );
}

/**
 * The user's latest decision on a permission or question prompt the session
 * surfaced, a relayed subagent prompt included. `undefined` until one is
 * made, and when the SSM or session is not available.
 */
export function useSessionLastPromptAnswer(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null
): SessionPromptAnswer | undefined {
  return useSessionWorkingStateValue(
    ssm,
    sessionId,
    readLastPromptAnswer,
    undefined,
    PROMPT_ANSWER_EVENTS
  );
}
