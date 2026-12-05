import { DroidIdleActivity, DroidWorkingState } from './enums';

import type { DroidDisplayState, WorkingStateActivity } from './types';

/** The turn state a report means: Authenticating refines Thinking/Streaming. */
export function decodeWorkingState(
  state: DroidWorkingState,
  activity?: WorkingStateActivity
): DroidWorkingState {
  return activity === DroidWorkingState.Authenticating &&
    (state === DroidWorkingState.Thinking ||
      state === DroidWorkingState.StreamingAssistantMessage)
    ? activity
    : state;
}

/** The display state a report means: AwaitingBackgroundWork refines Idle. */
export function decodeDisplayState(
  state: DroidWorkingState,
  activity?: WorkingStateActivity
): DroidDisplayState {
  return activity === DroidIdleActivity.AwaitingBackgroundWork &&
    state === DroidWorkingState.Idle
    ? activity
    : decodeWorkingState(state, activity);
}

/** The turn state behind a display state; the only lossy direction. */
export function toTurnState(state: DroidDisplayState): DroidWorkingState {
  return state === DroidIdleActivity.AwaitingBackgroundWork
    ? DroidWorkingState.Idle
    : state;
}
