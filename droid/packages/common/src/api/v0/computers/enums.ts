export enum ComputerSecretUsage {
  Runtime = 'runtime',
  Build = 'build',
}

/** Provenance used when assigning managed checkout paths. */
export enum ComputerRepositoryCheckoutSource {
  Template = 'template',
  Addition = 'addition',
}

/** Per-computer outcome of a bulk delete. */
export enum BulkDeleteComputerStatus {
  /**
   * Cleanup finished. Bulk delete answers once every computer is scheduled,
   * so it reports `deleting` instead; clients still accept this value.
   */
  Deleted = 'deleted',
  /** Removed from listings; cleanup is scheduled and finishes in the background. */
  Deleting = 'deleting',
  NotFound = 'not_found',
  Forbidden = 'forbidden',
  /** Nothing was changed; the computer can be retried. */
  Failed = 'failed',
  /** This deployment cannot delete the computer; retrying will not help. */
  Unsupported = 'unsupported',
}

/** Static repository admission failures clients can recover from by editing selection. */
export enum RepositoryCheckoutErrorCode {
  Collision = 'repository_checkout_collision',
  UnsafeUrl = 'repository_url_unsafe',
}

export {
  ComputerProviderType,
  ComputerStatus,
  ComputerRestartMode,
  DiskBand,
  ComputerProviderStatus,
  SnapshotKind,
  ComputerScmCredentialStatus,
  ComputerScmAuthentication,
  ComputerScmCredentialMode,
  ComputerScmCredentialReadiness,
  ProvisioningStepStatus,
  ComputerSource,
  ProvisioningStepId,
} from '@factory/droid-sdk-core/computers';

/** Named size of a computer on Factory-managed (E2B) compute. */
export enum FactoryManagedComputerSizePreset {
  Small = 'small',
  Medium = 'medium',
  Large = 'large',
  XLarge = 'xlarge',
}

/**
 * Managed provider family offered for new computers. Every OpenCompute
 * generation shares one family; concrete generations use `ComputerProviderType`.
 */
export enum AvailableComputerProvider {
  E2B = 'e2b',
  OpenCompute = 'opencompute',
}
