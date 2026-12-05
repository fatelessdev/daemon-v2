/** How old a lock nobody owns must be before it is reclaimed. */
export const DEFAULT_LOCK_STALE_MS = 10_000;

/**
 * How long an asynchronous acquisition waits by default. It must outlive
 * the stale horizon: an ownerless or corrupt lock is only reclaimable once
 * it is that old, so a waiter with a shorter budget can never win it, and a
 * live holder's critical section of over two seconds (credential writes on
 * a loaded CI host) becomes a spurious `FileLockTimeoutError`.
 */
export const DEFAULT_LOCK_WAIT_MS = DEFAULT_LOCK_STALE_MS + 2_000;
