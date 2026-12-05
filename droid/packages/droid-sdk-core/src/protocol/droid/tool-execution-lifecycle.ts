import { ToolExecutionLifecyclePhase } from './enums';

const PHASE_RANK: Record<ToolExecutionLifecyclePhase, number> = {
  [ToolExecutionLifecyclePhase.StreamingInput]: 0,
  [ToolExecutionLifecyclePhase.Queued]: 1,
  [ToolExecutionLifecyclePhase.Executing]: 2,
  [ToolExecutionLifecyclePhase.SettledAfterExecution]: 3,
  [ToolExecutionLifecyclePhase.SettledWithoutExecution]: 3,
  [ToolExecutionLifecyclePhase.SettledUnknown]: 3,
};

export function getToolExecutionLifecyclePhaseRank(
  phase: ToolExecutionLifecyclePhase
): number {
  return PHASE_RANK[phase];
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
