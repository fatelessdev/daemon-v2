/**
 * Enums for secure storage.
 */

/**
 * Token source type for authentication.
 */
export enum TokenSourceType {
  Prem = 'prem',
  ApiKey = 'api-key',
  WorkOS = 'workos',
}

/**
 * Why the OS key store refused an operation. Only the macOS `security` CLI
 * reports a specific reason; every other failure is `Unknown`.
 */
export enum KeyringFailureReason {
  /**
   * The keychain is locked in this login session and no unlock prompt can be
   * shown: SSH sessions and processes started outside the desktop session
   * have their own keychain lock state.
   */
  InteractionNotAllowed = 'interaction_not_allowed',
  /**
   * The user canceled the keychain unlock dialog in a desktop session.
   * `security` items carry the `apple-tool:` partition, so there is no
   * per-item access prompt to deny.
   */
  UserCanceled = 'user_canceled',
  /** The keychain rejected its password. */
  AuthFailed = 'auth_failed',
  Unknown = 'unknown',
}
