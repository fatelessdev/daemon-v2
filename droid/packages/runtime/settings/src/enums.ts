/**
 * Structured provenance for a settings hierarchy entry. `SettingsLevel` says
 * how strongly an entry binds; `SettingsOrigin` says where it physically came
 * from. Consumers that need to distinguish e.g. project settings.json from
 * project plugins or `.agents` dirs must branch on this, never on the
 * human-readable `label`.
 */
/**
 * Authority of the completed org-policy load for the current credential.
 * `Pending` means no full load has finished; `Degraded` means a load
 * finished but failed, so the resolved value is last-known-good (or
 * nothing), not a server statement. Security-sensitive consumers (update
 * authorization) act only on `Authoritative`.
 */
export enum OrgPolicyAuthority {
  Pending = 'pending',
  Authoritative = 'authoritative',
  Degraded = 'degraded',
}

/**
 * What the installed owner is to this process's org-policy path.
 * - `Open`: a manager that cannot compose a shared-policy scope may still
 *   issue its own managed-settings request.
 * - `Exclusive`: this owner is the only policy path; a manager without a
 *   scope degrades instead of requesting directly.
 * - `Revoked`: the authority the owner stood on ended for good. Nothing it
 *   served may be relied on again, and no other path may replace it; loads
 *   classify as auth failures and turn owners refuse to proceed.
 */
export enum OrgPolicyStanding {
  Open = 'open',
  Exclusive = 'exclusive',
  Revoked = 'revoked',
}

/**
 * Why a guarded raw settings.json mutation declined to commit. Produced by
 * the guard callback evaluated at the last moment before the atomic write
 * and carried back to the caller on the rejected write result, so outcome
 * classification never has to be reconstructed from side state.
 */
export enum RawSettingsMutationRejection {
  SettingsChanged = 'settings-changed',
  Superseded = 'superseded',
  Deadline = 'deadline',
  PolicyUnavailable = 'policy-unavailable',
}

/** What exec's read-only connected-provider discovery established. */
export enum ExecProviderDiscoveryStatus {
  /** Connected providers were added to the in-memory user level. */
  Connected = 'connected',
  /** The account has none of the discoverable providers connected. */
  Disconnected = 'disconnected',
  /** Nothing is known; settings stay as authored. */
  Skipped = 'skipped',
}

/** Why exec's connected-provider discovery reported nothing. */
export enum ExecProviderDiscoverySkipReason {
  Disabled = 'disabled',
  MalformedProviders = 'malformed-providers',
  /** The user's settings already define every discoverable provider. */
  AlreadyConfigured = 'already-configured',
  /** Another provider entry owns the id a connected provider would use. */
  IdTaken = 'id-taken',
  /** The run names a model no discoverable provider can serve. */
  OtherModelRequested = 'other-model-requested',
  NoIdentity = 'no-identity',
  /** The source could not tell (signed out, or this client cannot lease). */
  Unknown = 'unknown',
  /** The request failed or did not finish within the startup budget. */
  Failed = 'failed',
}

export enum SettingsFileLayerErrorCode {
  InvalidJson = 'invalid-json',
  NotObject = 'not-object',
  Unreadable = 'unreadable',
}

export enum SettingsRuleResolutionDiagnosticCode {
  SourceUnreadable = 'source-unreadable',
  OriginExcluded = 'origin-excluded',
  WorkspaceUntrusted = 'workspace-untrusted',
}

export enum SettingsOrigin {
  OrgRemote = 'org-remote',
  OrgPlugin = 'org-plugin',
  Runtime = 'runtime',
  /**
   * A Runtime overlay projected from settings already resolved by a trusted
   * parent session. Only the daemon may assign this origin.
   */
  RuntimeGenerated = 'runtime-generated',
  /**
   * A Runtime row derived from the other levels: saved legacy models replaced
   * by their current-generation successor. Computed per resolution and never
   * written to disk. Only CLI flags take precedence over it.
   */
  LegacyModelUpgrade = 'legacy-model-upgrade',
  Automation = 'automation',
  Folder = 'folder',
  ProjectSettings = 'project-settings',
  ProjectAgentDir = 'project-agent-dir',
  ProjectPlugin = 'project-plugin',
  UserSettings = 'user-settings',
  UserAgentDir = 'user-agent-dir',
  UserPlugin = 'user-plugin',
  Dynamic = 'dynamic',
  Builtin = 'builtin',
}
