/**
 * Maximum stdout/stderr buffer for the buffered git reads made by the secret
 * scanner (refs, blobs, grep, index listings). Output larger than this is
 * blocked via the fail-closed branch rather than silently allowed.
 */
export const SECRET_SCANNER_MAX_BUFFER = 64 * 1024 * 1024;
