/**
 * Parent edges a Task session may sit below its root. A Task subagent cannot
 * delegate: it never sees the Task tool, and a Task call from one is refused.
 */
export const MAX_SUPPORTED_TASK_INVOCATION_DEPTH = 1;

/**
 * Hard ceiling on parent edges any lineage walk follows before failing closed.
 * A malformed or corrupt ledger could otherwise force an arbitrarily deep walk
 * repeated for every invocation. A well-formed lineage never exceeds the depth
 * limit, so one extra edge is enough to detect and reject over-depth chains.
 */
export const MAX_TASK_INVOCATION_LINEAGE_EDGES =
  MAX_SUPPORTED_TASK_INVOCATION_DEPTH + 1;

/**
 * How long an unreachable daemon's active Task generation still counts as a
 * live process without renewed process-membership evidence.
 */
export const TASK_INVOCATION_PROCESS_LEASE_MS = 5 * 60_000;

/**
 * Time a subagent keeps after its Task time limit to send the report it was
 * asked for. A worker inside a long blocking tool call only sees the limit
 * notice when that call returns, so the stop must not land on the deadline.
 */
export const TASK_TIME_LIMIT_GRACE_MS = 2 * 60_000;

/** Piece limit for a foreground Fusion worker Task whose lead set none. */
export const FUSION_WORKER_DEFAULT_TIME_LIMIT_MINUTES = 20;

/** Background completion is owed from admission, even before Script handoff. */
export const TASK_INVOCATION_BACKGROUND_COMPLETION_VERSION = 2;

/**
 * How long after a generation is published its parent is assumed to be mid
 * handoff (settings reconciled, prompt not yet accepted), during which the
 * child still reads idle to anyone else.
 */
export const TASK_INVOCATION_HANDOFF_GRACE_MS = 15_000;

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

/** Closing-line note of a completion prompt for a Task the user stopped. */
export const TASK_COMPLETION_USER_STOP_NOTE =
  'The user stopped it on purpose: do not relaunch it unless they ask.';
