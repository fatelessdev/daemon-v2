/**
 * `code` on a 403 when the caller (or, for a service-account key, the member
 * who created it) lacks the route's role.
 */
export const INSUFFICIENT_ROLE_ERROR_CODE = 'insufficient_role';

/** A full Git object ID: SHA-1 or SHA-256, in lowercase hexadecimal. */
export const GIT_OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
