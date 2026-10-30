import { NESTED_TASK_DELEGATION_ABSOLUTE_LIMITS } from '@factory/common/feature-flags';

/**
 * Hard ceiling on parent edges any lineage walk follows before failing closed.
 * A malformed or corrupt ledger could otherwise force an arbitrarily deep walk
 * repeated for every invocation. A well-formed lineage never exceeds the depth
 * limit, so one extra edge is enough to detect and reject over-depth chains.
 */
export const MAX_TASK_INVOCATION_LINEAGE_EDGES =
  NESTED_TASK_DELEGATION_ABSOLUTE_LIMITS.max_depth + 1;

/** Runtime invariant for this rollout, independent of Statsig values. */
export const MAX_SUPPORTED_TASK_INVOCATION_DEPTH =
  NESTED_TASK_DELEGATION_ABSOLUTE_LIMITS.max_depth;

/**
 * Maximum time an unreachable daemon can leave an active Task generation
 * holding root capacity without renewed process-membership evidence.
 */
export const TASK_INVOCATION_PROCESS_LEASE_MS = 5 * 60_000;

/** Background completion is owed from admission, even before Script handoff. */
export const TASK_INVOCATION_BACKGROUND_COMPLETION_VERSION = 2;

/**
 * Delay before checking durable state when a live Task's terminal notification
 * may have been lost. This leaves the normal event path uncontended.
 */
export const TASK_OUTCOME_RECOVERY_INITIAL_DELAY_MS = 30_000;

/**
 * Maximum delay between exact Task outcome checks during a prolonged outage.
 * Recovery remains live without repeatedly waking an unavailable child.
 */
export const TASK_OUTCOME_RECOVERY_MAX_DELAY_MS = 5 * 60_000;

/**
 * Stable first line of the post-compaction active-subagents reminder, and the
 * marker its consumers key on.
 */
export const ACTIVE_SUBAGENTS_REMINDER_HEADER =
  'Subagents that were still running when this conversation was compacted:';

/** Placeholder for a label the ledger never recorded. Never invent a value. */
export const ACTIVE_SUBAGENT_UNAVAILABLE_LABEL = '(unavailable)';

/** The ledger could not be read, so nothing may be concluded from silence. */
export const ACTIVE_SUBAGENTS_UNAVAILABLE = 'unavailable';
