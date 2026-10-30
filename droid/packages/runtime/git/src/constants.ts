export const WORKTREE_DIR_DEPRECATED_REASON = 'worktree_dir_deprecated';

/**
 * How long a folder stays skipped after its checkout-root lookup timed out, or
 * failed with an unexpected stat error while the folder itself was not found.
 * A timed-out lookup that later gets a definite answer ends the skip early.
 */
export const UNREACHABLE_ROOT_RETRY_MS = 5 * 60_000;
/** How long the async checkout-root lookup waits on the filesystem. */
export const CHECKOUT_ROOT_LOOKUP_TIMEOUT_MS = 2_000;
