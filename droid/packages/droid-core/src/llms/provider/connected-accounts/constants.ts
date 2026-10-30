/**
 * Leased tokens are treated as expired this long before `expiresAt`, so a
 * token is never handed to a request that could outlive it.
 */
export const LEASED_CREDENTIAL_EXPIRY_SKEW_MS = 60_000;

/** A turn waits at most this long for the backend to issue a leased credential. */
export const LEASED_CREDENTIAL_LEASE_TIMEOUT_MS = 5_000;
