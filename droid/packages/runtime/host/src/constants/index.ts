/**
 * Directory, relative to the Factory host directory, that holds only the X25519
 * identity. Atomic writes stage the private key as a sibling temp file, so the
 * sandbox denies this whole directory rather than the final filename.
 */
export const COMPUTER_IDENTITY_DIRNAME = 'computer-identity';

/** Filename, within `COMPUTER_IDENTITY_DIRNAME`, for the X25519 identity. */
export const COMPUTER_IDENTITY_FILENAME = 'identity.json';

/** Start time placeholder for processes whose creation time the OS withholds. */
export const UNKNOWN_START_TOKEN = 'unknown';

/** `struct kinfo_proc` size on 64-bit Darwin. */
export const KINFO_PROC_SIZE = 648;
