export const KEYRING_CREDENTIALS_FILE = 'auth.v2.keyring';
export const SECURITY_CLI_CREDENTIALS_FILE = 'auth.v2.loginkeychain';
export const PLAINTEXT_CREDENTIALS_FILE = 'auth.v2.file';
/** An update a credential file could not take, kept beside it. */
export const PENDING_COMMIT_FILE = 'auth.v2.pending';
/**
 * Directory, under the credentials base, that holds the API-key identity seed.
 * The seed is written through a staging file beside it, so protecting the seed
 * means protecting the whole directory.
 */
export const API_KEY_IDENTITY_SEED_DIRNAME = 'api-key-identity';
/** Filename, within `API_KEY_IDENTITY_SEED_DIRNAME`, for the seed. */
export const API_KEY_IDENTITY_SEED_FILE = 'seed.json';
