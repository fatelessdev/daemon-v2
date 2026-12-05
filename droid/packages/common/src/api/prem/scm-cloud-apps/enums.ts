/** Deployment cloud SCM app keys; also the vault entry and App Secret data key. */
export enum ScmCloudAppProvider {
  Github = 'github',
  Gitlab = 'gitlab',
  GitlabPersonal = 'gitlab-personal',
  Bitbucket = 'bitbucket',
  AzureDevOps = 'azure-devops',
}

/** Prem's own read of the provider's mounted app file. */
export enum ScmCloudAppState {
  Configured = 'configured',
  Missing = 'missing',
  Invalid = 'invalid',
}

/**
 * Who owns a provider's app. `Ui`: a vault reference set through Prem.
 * `Helm`: declared in the Helm values, so Prem cannot change it. `None`:
 * neither, although an app file may still be mounted by other means.
 */
export enum ScmCloudAppManagedBy {
  Ui = 'ui',
  Helm = 'helm',
  None = 'none',
}

/**
 * Whether Prem can change the apps. `Ui`: the operator manages the provider
 * configuration and Prem may patch it. `Gitops`: read-only, because there is
 * no operator namespace, the operator has management disabled or reports
 * another API version, or the configuration could not be read.
 */
export enum ScmCloudAppManagementMode {
  Ui = 'ui',
  Gitops = 'gitops',
}

/**
 * Operator sync phases known when this release shipped. Status responses carry
 * the phase as a plain string, so a newer operator's phase still parses.
 */
export enum ScmCloudAppSyncPhase {
  Pending = 'Pending',
  Synced = 'Synced',
  NotFound = 'NotFound',
  AccessDenied = 'AccessDenied',
  Rejected = 'Rejected',
  Failed = 'Failed',
}

/**
 * Sync reason codes known when this release shipped. Prem emits
 * `AwaitingOperator`; the Go operator emits the rest from
 * `apps/operator/factoryprivate/controller/scm_apps.go`, which cannot import
 * this enum. Status responses carry the reason as a plain string, so a newer
 * operator's reason still parses.
 */
export enum ScmCloudAppSyncReason {
  AwaitingOperator = 'AwaitingOperator',
  InstallValuesUnavailable = 'InstallValuesUnavailable',
  SecretSynced = 'SecretSynced',
  SecretNotFound = 'SecretNotFound',
  VaultReadFailed = 'VaultReadFailed',
  SecretOwnedByOther = 'SecretOwnedByOther',
  SecretSyncFailed = 'SecretSyncFailed',
  WaitingForSecretSync = 'WaitingForSecretSync',
  RemovingApp = 'RemovingApp',
  ManagementDisabled = 'ManagementDisabled',
  SecretReferenceNotApproved = 'SecretReferenceNotApproved',
  HelmManaged = 'HelmManaged',
  ExternalSecretOwnershipConflict = 'ExternalSecretOwnershipConflict',
  SecretOwnershipConflict = 'SecretOwnershipConflict',
  ExternalSecretsUnavailable = 'ExternalSecretsUnavailable',
}
