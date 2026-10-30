/** Prevent repeated cleanup attempts for a worktree that could not be removed. */
export const PRESERVED_WORKTREE_COOLDOWN_MS = 1800000;

/** Minimum interval between maintenance sweeps triggered by session listing. */
export const MAINTENANCE_MIN_INTERVAL_MS = 300000;

/** Minimum age before startup recovery may reclaim an abandoned worktree. */
export const WORKTREE_RECOVERY_GRACE_PERIOD_MS = 24 * 60 * 60 * 1000;

/**
 * Worktree checkouts created at once across all repositories. A checkout's
 * cost is disk writes, so past a few in parallel each one just takes longer:
 * a burst finishes no sooner, and every launch in it waits for the slowest.
 */
export const WORKTREE_CREATION_MAX_CONCURRENT = 4;

/**
 * Worktree checkouts created at once from one repository, whose object store,
 * index locks, and remote-tracking refs every one of them shares.
 */
export const WORKTREE_CREATION_MAX_CONCURRENT_PER_REPO = 2;

/**
 * Worktree checkouts removed at once across all repositories. Removing one
 * unlinks every file it holds, installed dependencies included, so a burst of
 * deletions makes every one of them slower instead of finishing any sooner,
 * and each waits for the slowest.
 */
export const WORKTREE_REMOVAL_MAX_CONCURRENT = 2;

/**
 * Longest a new worktree's checkout (`git worktree add` and the
 * `.worktreeinclude` copy) may run before it is stopped. The checkout runs the
 * repository's filters and hooks, so a Git LFS download stuck on the network
 * can hold it, and its creation slot, indefinitely. Far above the minutes a
 * very large repository takes under a burst of launches.
 */
export const WORKTREE_CHECKOUT_TIMEOUT_MS = 10 * 60_000;
