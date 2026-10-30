import {
  FactoryFeatureFlags,
  NESTED_TASK_DELEGATION_DEFAULT_LIMITS,
  NESTED_TASK_DELEGATION_LIMITS,
} from '@factory/common/feature-flags';
import { logWarn } from '@factory/logging';
import { getFlag, readDynamicConfig } from '@factory/runtime/feature-flags';

import { getSessionService } from '@/services/SessionService';
import { MAX_SUPPORTED_TASK_INVOCATION_DEPTH } from '@/services/task-invocations/constants';
import { NestedTaskScopeViolation } from '@/services/task-invocations/enums';
import {
  getTaskInvocationByChildSessionId,
  getTaskInvocationCapacity,
} from '@/services/task-invocations/taskInvocationStore';
import type { TaskInvocationLimits } from '@/services/task-invocations/types';

/**
 * Resolve live limits through the common validated dynamic-config owner, then
 * reapply the compiled client depth ceiling. Call immediately before atomic
 * admission; values are intentionally not persisted for depth-one trees.
 */
export function getNestedTaskInvocationLimits(): TaskInvocationLimits {
  const config =
    readDynamicConfig(NESTED_TASK_DELEGATION_LIMITS) ??
    NESTED_TASK_DELEGATION_DEFAULT_LIMITS;
  return {
    maxDepth: Math.min(config.max_depth, MAX_SUPPORTED_TASK_INVOCATION_DEPTH),
    maxActiveDescendantsPerRoot: config.max_active_descendants_per_root,
  };
}

/**
 * Whether the current session may expose the Task tool for nested delegation.
 * Gates only on *permanent* ineligibility (flag off, Spec Mode, no session,
 * root session, depth ceiling). Transient active-descendant
 * saturation is deliberately excluded: it is enforced atomically at
 * reservation, and hiding the tool on saturation would deny the model both the
 * retry error and the chance to delegate again once a sibling completes. Fails
 * closed (and logs) on any ledger read or lineage error so a corrupt store
 * disables nesting instead of breaking the tool catalog.
 */
export function isNestedTaskAvailable(): boolean {
  if (!getFlag(FactoryFeatureFlags.NestedTaskDelegation)) {
    return false;
  }
  const sessionService = getSessionService();
  if (sessionService.isSpecMode()) {
    return false;
  }
  const sessionId = sessionService.getCurrentSessionId();
  if (!sessionId) {
    return false;
  }
  try {
    const capacity = getTaskInvocationCapacity(sessionId);
    const limits = getNestedTaskInvocationLimits();
    if (capacity.lineage.depth === 0) {
      return false;
    }
    return capacity.lineage.depth < limits.maxDepth;
  } catch (error) {
    logWarn(
      '[Agent] Nested Task availability check failed; disabling delegation',
      {
        sessionId,
        cause: error,
      }
    );
    return false;
  }
}

/**
 * Runtime scope enforcement for a Task call once the caller lineage is known.
 * Applies to fresh and resumed calls alike, so a stale or direct invocation
 * from a nested subagent cannot bypass the catalog. Returns the first
 * violation, or undefined for a root (non-nested) caller.
 * Fails closed on any ledger read error: a nested-looking call whose lineage
 * cannot be read is rejected rather than admitted, while a call from a session
 * with no ledger entry (a genuine root) is allowed through to reservation.
 */
export function evaluateNestedTaskScopeViolation(params: {
  parentSessionId: string;
}): NestedTaskScopeViolation | undefined {
  if (!getTaskInvocationByChildSessionId(params.parentSessionId)) {
    return undefined;
  }
  let depth: number;
  try {
    depth = getTaskInvocationCapacity(params.parentSessionId).lineage.depth;
  } catch (error) {
    logWarn('[Agent] Nested Task scope check failed; rejecting call', {
      sessionId: params.parentSessionId,
      cause: error,
    });
    return NestedTaskScopeViolation.OverDepth;
  }
  if (depth === 0) {
    return undefined;
  }
  if (
    !getFlag(FactoryFeatureFlags.NestedTaskDelegation) ||
    depth >= getNestedTaskInvocationLimits().maxDepth
  ) {
    return NestedTaskScopeViolation.OverDepth;
  }
  return undefined;
}
