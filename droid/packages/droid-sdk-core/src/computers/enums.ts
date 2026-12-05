export enum ComputerProviderType {
  Byom = 'byom',
  E2B = 'e2b',
  // These values are stored provider IDs, not protocol versions.
  OpenComputeAlpha = 'opencompute',
  OpenComputeV1 = 'opencompute-beta',
}

export enum ComputerStatus {
  Provisioning = 'provisioning',
  Active = 'active',
  Error = 'error',
}

/**
 * Free-space band of the filesystem a computer's daemon writes to, derived
 * from `statfs` with hysteresis. A dimension of its own, separate from
 * `ComputerStatus`: status describes lifecycle. Absent means unknown, never ok.
 */
export enum DiskBand {
  Ok = 'ok',
  Low = 'low',
  Full = 'full',
}

/** Selects non-disruptive resume or an explicitly requested disruptive restart. */
export enum ComputerRestartMode {
  /** Leave a live daemon untouched; resume an offline computer if necessary. */
  Resume = 'resume',
  /** Cold-boot from persisted files, discarding memory and stopping all processes. */
  Reboot = 'reboot',
}

export enum ComputerProviderStatus {
  Requested = 'requested',
  Provisioning = 'provisioning',
  Booting = 'booting',
  Running = 'running',
  Paused = 'paused',
  Snapshotting = 'snapshotting',
  Terminating = 'terminating',
  Terminated = 'terminated',
  Failed = 'failed',
}

/**
 * How a paused sandbox was snapshotted, decided at pause time.
 *
 * - `FullMemory`: E2B pause with `keepMemory=true`. The provider normally
 *   restores memory, but may reboot from the retained filesystem as a fallback.
 * - `FilesystemOnly`: E2B pause with `keepMemory=false` — only the filesystem
 *   is persisted, so resuming cold-boots the sandbox and re-starts services.
 *
 * Resume/restart telemetry stamps this so cold-vs-warm latency and rollout
 * comparisons can attribute differences to the snapshot kind.
 */
export enum SnapshotKind {
  FullMemory = 'full_memory',
  FilesystemOnly = 'filesystem_only',
}

/**
 * Resolution outcome for one entry in a computer's SCM credential snapshot.
 * Hosts a computer previously installed that are absent from the snapshot
 * were disconnected. `TemporarilyUnavailable` entries keep their old
 * credential; the failure is usually transient but can also be a terminal OAuth
 * failure that needs a reconnect, which this status does not distinguish.
 */
export enum ComputerScmCredentialStatus {
  Available = 'available',
  TemporarilyUnavailable = 'temporarily_unavailable',
}

/** How Git presents an SCM credential over HTTPS. */
export enum ComputerScmAuthentication {
  /** URL userinfo / Basic auth with the entry's `username`. */
  Basic = 'basic',
  /** `Authorization: Bearer` header, restricted to `authenticationScope`. */
  Bearer = 'bearer',
}

/** Who installs a computer's SCM credentials. Fixed when it is provisioned. */
export enum ComputerScmCredentialMode {
  /** The backend writes git config and gh/glab wrappers into the computer. */
  BackendManaged = 'backend-managed',
  /** The computer's daemon fetches credentials and writes native CLI config. */
  DaemonManaged = 'daemon-managed',
}

/** How far a daemon-managed computer got installing its SCM credentials. */
export enum ComputerScmCredentialReadiness {
  /** No snapshot has been applied yet. */
  Pending = 'pending',
  /** Every connected integration is installed without conflicts. */
  Ready = 'ready',
  /** Installed, but some integrations are unavailable or conflict. */
  Degraded = 'degraded',
  /** The last fetch or install failed; earlier credentials stay in place. */
  Failed = 'failed',
}

export enum ProvisioningStepStatus {
  Pending = 'pending',
  Running = 'running',
  Completed = 'completed',
  Failed = 'failed',
}

/**
 * Discriminator for a computer's non-scratch source. Scratch-created
 * computers omit `computerSource` entirely.
 */
export enum ComputerSource {
  Template = 'template',
  ExecutionTemplate = 'execution-template',
  Computer = 'computer',
}

export enum ProvisioningStepId {
  CreateComputer = 'create-computer',
  SetupDroid = 'setup-droid',
  SetupUser = 'setup-user',
  InstallDroidBinary = 'install-droid-binary',
  ConfigureEnvironment = 'configure-environment',
  ConfigureCredentials = 'configure-credentials',
  StartServices = 'start-services',
  /** Clone user-selected repositories after services start. No-op when `repos` is empty. */
  CloneRepos = 'clone-repos',
  /**
   * Spawn a Droid session that installs project dependencies. Tracked
   * server-side only (the wire surfaces step state as plain strings via
   * `currentProvisioningStep`/`provisioningStepIndex`/`provisioningStepCount`),
   * so adding values here is safe for already-deployed daemons.
   */
  InstallDeps = 'install-deps',
}
