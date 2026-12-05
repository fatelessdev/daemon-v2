/**
 * Enums for the Droid sandbox system.
 */

/** Result of a sandbox permission prompt */
export enum SandboxPromptResult {
  AllowOnce = 'allow_once',
  AllowAlways = 'allow_always',
  /** Like AllowAlways, but persists the exact file path instead of its parent directory. */
  AllowAlwaysForExactPath = 'allow_always_file',
  Deny = 'deny',
}

/**
 * The two shapes a user settings file commit takes on the wire, as frame
 * kinds rather than one kind with an optional field: a supervisor answers a
 * kind it does not know with a refusal, so a prepared write never reaches a
 * peer that would strip its precondition and commit unconditionally.
 */
export enum UserSettingsFileRequestKind {
  Unguarded = 'user_settings_file',
  Guarded = 'user_settings_file_guarded',
}

/** Supported filesystem deny-list kinds in sandbox settings. */
export enum SandboxDenyListKind {
  Read = 'denyRead',
  Write = 'denyWrite',
}
