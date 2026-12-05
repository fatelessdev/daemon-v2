/**
 * Budget for each phase of a `fetchFeatureFlags()` call that can stall:
 * resolving the principal, and the remote answer (request preparation, the
 * network call, whether requested here or claimed from a startup root, the
 * held-principal read before publication, and any load for a principal the
 * process moved to meanwhile, which runs on what is left of the same
 * budget). A remote answer that overruns it commits the disk or default
 * fallback; a principal resolution that overruns it releases only its
 * caller, with the committed caches when memory is warm and local defaults
 * when it is cold, and so does a caller's wait on a refresh that joined the
 * held principal's. No caller waits longer than two budgets.
 */
export const FEATURE_FLAGS_REMOTE_TIMEOUT_MS = 10_000;
