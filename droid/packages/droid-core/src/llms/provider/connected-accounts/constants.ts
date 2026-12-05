/**
 * Leased tokens are treated as expired this long before `expiresAt`, so a
 * token is never handed to a request that could outlive it.
 */
export const LEASED_CREDENTIAL_EXPIRY_SKEW_MS = 60_000;

/**
 * Minimum remaining validity required to reuse an unexpired cached token when
 * a proactive refresh inside the expiry skew window fails transiently.
 */
export const LEASED_CREDENTIAL_STALE_FALLBACK_MARGIN_MS = 5_000;

/**
 * A turn waits at most this long for the backend to issue a leased credential.
 * Covers the backend's worst-case contended refresh budget: up to 15s waiting
 * on the distributed refresh lock plus a 10s upstream OAuth refresh, with 1s
 * response margin, so valid refreshes complete instead of aborting prematurely.
 */
export const LEASED_CREDENTIAL_LEASE_TIMEOUT_MS = 26_000;

/** Default cooldown after a 429 lease response when Retry-After is absent. */
export const LEASED_CREDENTIAL_RATE_LIMIT_DEFAULT_COOLDOWN_MS = 30_000;

/** Lower bound for parsed Retry-After cooldowns on 429 lease responses. */
export const LEASED_CREDENTIAL_RATE_LIMIT_MIN_COOLDOWN_MS = 1_000;

/** Upper bound for parsed Retry-After cooldowns on 429 lease responses. */
export const LEASED_CREDENTIAL_RATE_LIMIT_MAX_COOLDOWN_MS = 300_000;
