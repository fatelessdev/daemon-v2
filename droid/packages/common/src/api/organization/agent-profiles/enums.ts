/** Where a group an agent profile's access names comes from. */
export enum AgentProfileGroupSource {
  /** A WorkOS directory group synced from the organization's IdP. */
  Directory = 'directory',
  Role = 'role',
}

/** Public `code` on agent profile errors, for clients to branch on. */
export enum AgentProfileErrorCode {
  /**
   * A Manager+ caller named a restricted profile whose access does not
   * include them. Members get a plain not-found instead, so a restricted
   * profile is never revealed to them.
   */
  AccessDenied = 'agent_profile_access_denied',
}

/**
 * Why an agent profile write was refused with a 409. Prem sends it as the
 * error's public `code`, and the backend passes it on to clients when it
 * relays Prem's refusal. A Prem older than the codes answers with none.
 */
export enum AgentProfileWriteConflictCode {
  /** A `Create` would pass the organization's custom-profile cap. */
  CustomProfileLimit = 'agent_profile_custom_limit',
  /** The stored revision is not the `expectedRevision` the write named. */
  RevisionChanged = 'agent_profile_revision_changed',
  /** Another profile already runs as the write's service account. */
  IdentityInUse = 'agent_profile_identity_in_use',
  /**
   * Another profile's name already gives the handle the write's name would,
   * or the name gives a built-in profile's handle.
   */
  NameInUse = 'agent_profile_name_in_use',
}

/**
 * What kind of thing an agent profile assignment points at. Readers drop
 * kinds they do not know, so a newer writer can add one without older
 * readers misreading it.
 */
export enum AgentProfileTargetKind {
  /** A delegation app; the target id is its `DelegationSurface` value. */
  DelegationSurface = 'delegation_surface',
}

/**
 * How machines are provisioned for an agent profile's sessions.
 * Absent on a config until an admin picks one.
 */
export enum AgentProfileMachineType {
  /** Factory provisions a machine per worker session. */
  Dynamic = 'dynamic',
  /** Sessions are allocated onto the admin-managed computer pool. */
  Persistent = 'persistent',
}
