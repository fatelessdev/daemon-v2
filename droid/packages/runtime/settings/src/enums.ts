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
 * finished but failed, or the shared scope behind an authoritative one ended
 * while the identity was not confirmed, so the resolved value is
 * last-known-good (or nothing), not a server statement. Security-sensitive
 * consumers (update authorization) act only on `Authoritative`.
 */
export enum OrgPolicyAuthority {
  Pending = 'pending',
  Authoritative = 'authoritative',
  Degraded = 'degraded',
}

/**
 * What a consumer joining org-policy hydration waits for.
 * - `Content`: a completed load, whatever its authority. The consumer runs
 *   on the value it finds and re-clamps when a fresher publication lands.
 * - `Authority`: additionally, while the manager is not authoritative, the
 *   load working toward an authoritative answer (a forced reload or retry
 *   of its own, or the shared owner's revalidation behind a served answer).
 */
export enum OrgPolicyJoin {
  Content = 'content',
  Authority = 'authority',
}

/**
 * How a completed org load ended, which decides what the settings manager's
 * commit adopts from it.
 * - `VerifiedApi`: the shared owner's answer inside its fresh TTL, from a
 *   request scoped to the caller's identity and authorization.
 * - `BorrowedApi`: the shared owner's cached answer past that TTL, served
 *   while its revalidation runs or left in place by one that failed.
 * - `UnscopedApi`: an answer to a request the shared owner did not scope, so
 *   its principal and authorization scope were not verified.
 * - `ConfiguredPolicy`: a system-managed, local or custom-URL policy
 *   document, or the deliberate empty policy of airgap and e2e runs.
 * - `Degraded`: the source failed or the load was superseded; there is
 *   nothing to adopt.
 * - `AuthFailed`: the API rejected the credential (401/403), or the parent
 *   authority a worker relied on was revoked.
 * - `SignedOut`: no credential, so no org policy applies.
 */
export enum OrgLoadOutcome {
  VerifiedApi = 'verified-api',
  BorrowedApi = 'borrowed-api',
  UnscopedApi = 'unscoped-api',
  ConfiguredPolicy = 'configured-policy',
  Degraded = 'degraded',
  AuthFailed = 'auth-failed',
  SignedOut = 'signed-out',
}

/** Why a load of the custom org settings URL failed. */
export enum CustomUrlLoadFailure {
  /** The request produced no complete response. */
  Transport = 'transport',
  /** The load's deadline passed first. */
  Timeout = 'timeout',
  /** The response's status is not 2xx. */
  HttpStatus = 'http-status',
  /** The response body is not JSON. */
  NotJson = 'not-json',
  Other = 'other',
}

/**
 * The org level's value in one settings manager. Authority, the credential
 * epoch and retry pacing are separate facts, which can outlive it.
 * - `Cold`: nothing held, and nothing served that a later commit has to
 *   correct.
 * - `Provisional`: `{}` served in place of a load whose bounded cold wait ran
 *   out.
 * - `Released`: consumers were served a placeholder or a borrowed answer that
 *   has since been dropped; the next commit still corrects what they saw.
 * - `Held`: content a load or the disk snapshot committed.
 * - `Borrowed`: the shared owner's cached answer past its fresh TTL, held by
 *   a manager with no authority; its receipt bounds how long it is run on.
 */
export enum OrgValueKind {
  Cold = 'cold',
  Provisional = 'provisional',
  Released = 'released',
  Held = 'held',
  Borrowed = 'borrowed',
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
 * Whether a resolved org identity is still a given principal.
 * - `Same`: present, and that principal.
 * - `Ended`: absent, or present as another principal. What was scoped to the
 *   principal no longer applies.
 * - `Unknown`: the identity was not confirmed, which says neither.
 */
export enum PrincipalMatch {
  Same = 'same',
  Ended = 'ended',
  Unknown = 'unknown',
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

/** `Conflict`: a guarded commit found the file no longer holds its `expected` bytes. */
export enum UserSettingsFileWriteOutcome {
  Committed = 'committed',
  Conflict = 'conflict',
}

/** A settings folder file hooks load from; `Hooks` is the file the /hooks editor writes. */
export enum SettingsHookFileKind {
  SettingsLocal = 'settings-local',
  Hooks = 'hooks',
  Settings = 'settings',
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
  /** The manager retired a principal's state while the request was out. */
  PrincipalEnded = 'principal-ended',
}

export enum SettingsFileLayerErrorCode {
  InvalidJson = 'invalid-json',
  NotObject = 'not-object',
  /** An object repeats a property, so which value applies is ambiguous. */
  DuplicateProperty = 'duplicate-property',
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
  /**
   * The member's user servers (cloud) from their Factory account: a User
   * row below every local one, held in memory and never written to disk.
   */
  UserCloud = 'user-cloud',
  Dynamic = 'dynamic',
  Builtin = 'builtin',
}
