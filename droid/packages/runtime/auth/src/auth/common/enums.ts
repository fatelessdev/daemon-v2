/**
 * Enums for authentication.
 */

/**
 * Why a validated auth identity could not be resolved.
 *
 * Callers map this to a user-facing (and localized) message at the application
 * layer; this package intentionally stays i18n-free, mirroring how
 * daemon-client surfaces a `ConnectionFailureReason` rather than a message.
 */
export enum AuthFailureReason {
  /** No usable credentials: no API key set and no (refreshable) WorkOS session. */
  Unauthenticated = 'unauthenticated',
  /** A key denied, unsendable, or not verified by a customer deployment. */
  InvalidApiKey = 'invalid-api-key',
  /** A sendable FACTORY_API_KEY that hosted Factory's check did not answer about. */
  FactoryUnavailable = 'factory-unavailable',
  /** The hosted identity route answered without a usable identity response. */
  ValidationFailed = 'validation-failed',
}

/** Whether this process holds credentials it would use. */
export enum AuthStatusState {
  Authenticated = 'authenticated',
  Unauthenticated = 'unauthenticated',
  /** The deployment needs no login (airgap). */
  NotRequired = 'not_required',
  /** The credential could not be read without refreshing or asking a supervisor. */
  Unknown = 'unknown',
}

/**
 * What an identity read answers when a read of the credential failed, so
 * that read gave no credential and no selection. It does not say the backend
 * was never asked: an identity that reads the credential again after its
 * user answers this when the later read fails.
 * `CredentialAvailability.Unavailable` in the same answer is the backend not
 * answering for a credential that did read.
 */
export enum IdentityAvailability {
  Unreadable = 'unreadable',
}

/** The startup answers requested beside the identity, each claimed by its own owner. */
export enum CliBootstrapPartName {
  FeatureFlags = 'featureFlags',
  ManagedSettings = 'managedSettings',
  ConnectorCatalog = 'connectorCatalog',
}
