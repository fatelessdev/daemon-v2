/**
 * Nested result text at least this large is matched against later text()
 * output; the closing line reports how many emitted bytes were results passed
 * through unfiltered, so the cost of echoing is a readout, not a rule.
 */
export const REPL_ECHOED_RESULT_MIN_BYTES = 1024;

/** Echo text one process keeps across its sessions; the oldest is evicted first. */
export const REPL_RETAINED_RESULTS_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Per-session bound on the Script logs kept on disk (one file per Script,
 * every nested result whole). A Script's own log stops growing at it, and
 * the session's older logs that nothing points at any more are removed to
 * keep the total under it; logs a live Script writes or a retained result
 * still names are kept whatever they cost.
 */
export const REPL_SCRIPT_LOG_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Stable first line of the post-compaction running-Scripts reminder, and the
 * marker its consumers key on.
 */
export const RUNNING_SCRIPTS_REMINDER_HEADER =
  'Scripts that were still running when this conversation was compacted:';

/** Every Script terminal delivery id, per run or batched, starts with this. */
export const SCRIPT_DELIVERY_ID_PREFIX = 'script-completion';
