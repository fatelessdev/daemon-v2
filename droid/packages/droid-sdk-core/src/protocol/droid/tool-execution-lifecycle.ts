import { ToolExecutionLifecyclePhase } from './enums';

export function getToolExecutionLifecyclePhaseRank(
  phase: ToolExecutionLifecyclePhase
): number {
  switch (phase) {
    case ToolExecutionLifecyclePhase.StreamingInput:
      return 0;
    case ToolExecutionLifecyclePhase.Queued:
      return 1;
    case ToolExecutionLifecyclePhase.Executing:
      return 2;
    case ToolExecutionLifecyclePhase.SettledAfterExecution:
    case ToolExecutionLifecyclePhase.SettledWithoutExecution:
    case ToolExecutionLifecyclePhase.SettledUnknown:
      return 3;
  }
}

export function mergeToolExecutionLifecyclePhase(
  current: ToolExecutionLifecyclePhase | undefined,
  next: ToolExecutionLifecyclePhase | undefined
): ToolExecutionLifecyclePhase | undefined {
  if (!current) return next;
  if (!next) return current;
  return getToolExecutionLifecyclePhaseRank(next) >
    getToolExecutionLifecyclePhaseRank(current)
    ? next
    : current;
}

export function settleToolExecutionLifecyclePhase(
  phase: ToolExecutionLifecyclePhase | undefined
): ToolExecutionLifecyclePhase {
  if (
    phase === ToolExecutionLifecyclePhase.SettledAfterExecution ||
    phase === ToolExecutionLifecyclePhase.SettledWithoutExecution ||
    phase === ToolExecutionLifecyclePhase.SettledUnknown
  ) {
    return phase;
  }
  if (phase === ToolExecutionLifecyclePhase.Executing) {
    return ToolExecutionLifecyclePhase.SettledAfterExecution;
  }
  if (
    phase === ToolExecutionLifecyclePhase.StreamingInput ||
    phase === ToolExecutionLifecyclePhase.Queued
  ) {
    return ToolExecutionLifecyclePhase.SettledWithoutExecution;
  }
  return ToolExecutionLifecyclePhase.SettledUnknown;
}
