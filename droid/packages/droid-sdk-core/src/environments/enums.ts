/** Visibility and ownership scope of a Factory Environment. */
export enum SandboxEnvironmentScope {
  User = 'user',
  Organization = 'organization',
}

/**
 * Legacy classification supporting only `baseTemplate.kind`. Values remain stable.
 * @deprecated New code should use SandboxEnvironmentSource and its provider metadata.
 */
export enum SandboxEnvironmentSourceKind {
  FactoryDefault = 'factory-default',
  OpenCompute = 'opencompute',
}

/** Caller-visible aggregate Environment lifecycle state. */
export enum SandboxEnvironmentStatus {
  Building = 'building',
  Ready = 'ready',
  Failed = 'failed',
}

/** Durable build-attempt lifecycle values, shared with legacy storage and /templates. */
export enum SandboxEnvironmentBuildStatus {
  Queued = 'queued',
  Building = 'building',
  Validating = 'validating',
  Succeeded = 'succeeded',
  Failed = 'failed',
  Superseded = 'superseded',
}

/** Immutable reason a build was requested; serialized values remain stable. */
export enum SandboxEnvironmentBuildTrigger {
  Create = 'create',
  Edit = 'edit',
  Manual = 'manual',
  Scheduled = 'scheduled',
  BaseUpdate = 'base-update',
}

/** Stable, privacy-safe failure classification exposed by build diagnostics. */
export enum SandboxEnvironmentBuildFailureCategory {
  SourceResolution = 'source-resolution',
  Provider = 'provider',
  Timeout = 'timeout',
  Validation = 'validation',
  Promotion = 'promotion',
  Cleanup = 'cleanup',
  Unknown = 'unknown',
}

/** Attribution kind; persisted commands accept only principal or system actors. */
export enum SandboxEnvironmentActorKind {
  Principal = 'principal',
  System = 'system',
  Unknown = 'unknown',
}

/** System operation that authored a definition or requested a build. */
export enum SandboxEnvironmentSystemAction {
  Bootstrap = 'bootstrap',
  ScheduledRefresh = 'scheduled-refresh',
  E2ESeed = 'e2e-seed',
}
