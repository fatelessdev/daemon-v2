/**
 * Wait before another reclaim pass while the sampled band stays under
 * pressure, whatever the last pass estimated it freed.
 */
export const RECLAIM_BACKOFF_MS = 60_000;

/**
 * How long a disk consumer scan runs and how long its reporter waits for it:
 * one number, so a scan that can end has ended when the wait does.
 */
export const DISK_CONSUMER_SCAN_BUDGET_MS = 5_000;

/**
 * The same on a Computer, whose scan also totals the owner's home. `du`
 * starts over in the same order each time, so a scan cut short never reaches
 * what the one before it was cut before: the budget has to cover a whole
 * pass. A home `du` totals in 18 s was cut at the same 15 of its 24 folders
 * by every 5 s scan.
 */
export const COMPUTER_DISK_CONSUMER_SCAN_BUDGET_MS = 30_000;

/** Retain recent Script output even when disk pressure calls for reclaim. */
export const SCRIPT_ARTIFACT_RETENTION_MS = 7 * 24 * 60 * 60_000;

/**
 * How long one listening-ports read answers later requests. Clients poll
 * every few seconds, so this only folds several clients into one read.
 */
export const LISTENING_PORTS_CACHE_MS = 1_000;

/** Upper bound on the `lsof` spawn, which answers in well under a second. */
export const LISTENING_PORTS_LSOF_TIMEOUT_MS = 2_000;

/** Upper bound on the `ps` spawn that reads macOS listeners' command lines. */
export const LISTENING_PORTS_PS_TIMEOUT_MS = 2_000;

/**
 * How long after a macOS listing the command lines read for it still name
 * its processes. A PID goes to another process only once every other PID has
 * been handed out, which takes minutes on a busy machine, and clients poll
 * every few seconds. Within this, a PID that still listens under the same
 * name is the same process; after a longer gap `ps` is asked again.
 */
export const LISTENING_PORTS_COMMAND_LINE_REUSE_MS = 10_000;

/** Upper bound on the `sysctl` spawn that reads macOS's ephemeral port range. */
export const LISTENING_PORTS_SYSCTL_TIMEOUT_MS = 2_000;

/**
 * How old a read may be and still answer for one that failed, such as an
 * `lsof` that ran past its timeout on a busy machine. Past this, the failure
 * reaches the caller rather than a list that may no longer be true.
 */
export const LISTENING_PORTS_STALE_FALLBACK_MS = 30_000;

/**
 * The window over which walks of every process's descriptors, to name new
 * listeners, are counted. A process that keeps binding fresh ports would
 * otherwise make every poll a full walk; past the budget, its ports are
 * listed without a name until a walk falls out of the window.
 */
export const LISTENING_PORTS_OWNER_WALK_INTERVAL_MS = 30_000;

/**
 * Owner walks allowed per {@link LISTENING_PORTS_OWNER_WALK_INTERVAL_MS}, so
 * servers started a few seconds apart are each named as they appear. New
 * listeners only in the ephemeral range, such as a test run's, do not spend
 * it: they wait until no walk is left in the window.
 */
export const LISTENING_PORTS_OWNER_WALKS_PER_INTERVAL = 4;

/**
 * Descriptor links an owner walk reads at once from one process, which can
 * hold tens of thousands of them.
 */
export const LISTENING_PORTS_OWNER_WALK_READLINK_BATCH = 64;

export const LISTENING_PROCESS_NAME_MAX_LENGTH = 64;
