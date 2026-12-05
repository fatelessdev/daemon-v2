/** A full SHA-1 or SHA-256 Git commit ID. */
export const COMMIT_ID_PATTERN = /^(?:[\da-f]{40}|[\da-f]{64})$/i;

/** The submission failure a regenerated manifest can repair. */
export const MANIFEST_REJECTED_CODE = 'manifest_rejected';

/**
 * Most bytes of cited files read to check their lines.
 * Smaller files are read first, so only the largest go unread.
 */
export const MAX_READ_CITED_FILE_BYTES = 32 * 1024 * 1024;
