import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';

import {
  getDefaultReplRunsRoot,
  hasPersistedReplRunForSession,
} from '@/repl/persistence';
import { isReplWorkerAvailable } from '@/repl/worker/processClient';
import { getSessionService } from '@/services/SessionService';
import type { ToolExecutionSurfacePolicy } from '@/utils/toolAvailability/types';

/**
 * Apply runtime availability without changing the captured session
 * preference. Pass `sessionMode` to evaluate a mode the session has not
 * adopted yet, such as the one a destination model will resolve to.
 */
export function getEffectiveToolExecutionMode(
  sessionMode?: ToolExecutionMode
): ToolExecutionMode {
  if (!isReplWorkerAvailable()) return ToolExecutionMode.DirectOnly;
  return sessionMode ?? getSessionService().getToolExecutionMode();
}

/** Whether Task is part of new Script evaluation binding snapshots. */
export function areSubagentsAllowedInScripts(): boolean {
  if (!isReplWorkerAvailable()) return false;
  return (
    getEffectiveToolExecutionMode() !== ToolExecutionMode.DirectOnly &&
    getSessionService().getAllowSubagentsInScripts()
  );
}

export function getToolExecutionSurfacePolicy(): ToolExecutionSurfacePolicy {
  return {
    mode: getEffectiveToolExecutionMode(),
    allowSubagentsInScripts: areSubagentsAllowedInScripts(),
  };
}

/** Whether this session may launch a new Script run. */
export function isScriptStartToolAvailable(): boolean {
  return getEffectiveToolExecutionMode() !== ToolExecutionMode.DirectOnly;
}

/** Lifecycle availability follows the immutable session tool surface. */
export function isReplLifecycleToolAvailable(): boolean {
  if (isScriptStartToolAvailable()) {
    return true;
  }
  const sessionId = getSessionService().getCurrentSessionId();
  return (
    sessionId !== null &&
    hasPersistedReplRunForSession(getDefaultReplRunsRoot(), sessionId)
  );
}
