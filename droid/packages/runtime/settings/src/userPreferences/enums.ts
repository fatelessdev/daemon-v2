/** Result of a bounded Prem pull; a marker failure can follow a settings write. */
export enum CloudUserPreferencesPullOutcome {
  PolicyUnavailable = 'policy-unavailable',
  Disabled = 'disabled',
  Unauthenticated = 'unauthenticated',
  None = 'none',
  Stale = 'stale',
  Unchanged = 'unchanged',
  Applied = 'applied',
  Conflict = 'conflict',
  InvalidSettings = 'invalid-settings',
  Failed = 'failed',
}

export enum UserPreferencesPullDecision {
  Acknowledge = 'acknowledge',
  Replace = 'replace',
  Conflict = 'conflict',
}

/** Automatic publication requires reconciliation; explicit Apply may acknowledge a conflict. */
export enum PublicationIntentKind {
  Automatic = 'automatic',
  Explicit = 'explicit',
}

/** Marker persistence outcome, independent of any preceding settings write. */
export enum UserPreferencesAcknowledgementKind {
  Committed = 'committed',
  Rejected = 'rejected',
  Failed = 'failed',
}
