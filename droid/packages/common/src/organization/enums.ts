// These should come straight from WorkOs roles
export enum WorkosMembershipRole {
  User = 'user',
  Manager = 'manager',
  Owner = 'owner',
}

export enum ExhaustiveSubscriptionStatus {
  ACTIVE = 'active',
  TRIAL = 'trial',
  ENDED = 'ended',
  OVERDUE = 'overdue',
}

export enum FactoryTier {
  TEAM = 'team', // NOTE: continue calling it "team" in the code but "pro" for display
  TEAM_ANNUAL = 'team_annual',
  PRO_PLUS = 'pro_plus',
  MAX = 'max',
  ULTRA = 'ultra',
  /**
   * The multi-seat Teams plan. Distinct from `TEAM` above, which is the
   * single-seat Pro plan despite its name. The two values differ by one
   * character, so bare-string comparisons (Statsig, BigQuery, Firestore) must
   * check which one is meant.
   */
  TEAMS = 'teams',
  /**
   * @deprecated PAYG is a display dimension derived from the Orb plan name
   * (plan name contains "PAYG") rather than a distinct tier. Existing orgs
   * may still have this value. New orgs are never assigned this tier.
   */
  PAYG_ENTERPRISE = 'payg',
  BUSINESS = 'business',
  ENTERPRISE = 'enterprise',
}

export enum ProductExperience {
  Code = 'code',
  Work = 'work',
}

/**
 * Method by which the user signed up / was provisioned.
 */
export enum SignupMethod {
  SelfServe = 'self_serve',
  Invite = 'invite',
  DirectorySync = 'directory_sync',
  Unknown = 'unknown',
}

// Maps to WorkOS GeneratePortalLinkIntent (subset we expose to users)
export enum SsoPortalIntent {
  SSO = 'sso',
  DomainVerification = 'domain_verification',
  DSync = 'dsync',
}

/**
 * Reason why a subscription's end-of-term cancellation was scheduled.
 *
 * Stored as an additive array on `OrganizationSubscription.scheduledCancellationReasons`
 * (with legacy dual-read from the deprecated singular `scheduledCancellationReason`).
 * Each condition (user, overdue, dispute, deactivation) adds its own entry;
 * the array is additive and idempotent — duplicates are skipped, but different
 * reasons coexist. The subscription is fully unscheduled only when the array
 * is empty. See `addScheduledCancellationReason` / `removeScheduledCancellationReason`.
 */
export enum ScheduledCancellationReason {
  /** The customer explicitly requested cancellation via the UI. */
  User = 'user',
  /** The system scheduled cancellation due to unpaid invoices. */
  AccountOverdue = 'accountOverdue',
  /**
   * The system scheduled cancellation because the org's active payment
   * method was disputed. Cleared when the dispute flag is cleared (via
   * the self-service set-default flow or the admin unflag endpoint).
   */
  PaymentMethodDisputed = 'paymentMethodDisputed',
  /** The system scheduled cancellation because the org was deactivated. */
  OrgDeactivated = 'orgDeactivated',
}

/**
 * User preference for what to do when standard tokens are exhausted.
 * - 'extraUsage': Use pre-paid extra usage credits (requires credits balance > 0)
 * - 'droidCore': Fall back to free Droid Core model
 */
export enum OveragePreferenceValue {
  ExtraUsage = 'extraUsage',
  DroidCore = 'droidCore',
}

/**
 * Machine-readable reasons stored on `FirestoreOrganization.flaggedReason`.
 * Keep these in sync with any UI / error surfaces that branch on the flag
 * reason.
 */
export enum OrganizationFlagReason {
  /**
   * A Stripe dispute was opened against the org's active payment method.
   * This flag is not self-service recoverable; it must be cleared by an admin
   * via the internal unflag endpoint.
   */
  ActivePaymentMethodDisputed = 'active-payment-method-disputed',
}

export enum CertificationTierEnum {
  Essentials = 'essentials',
  Advanced = 'advanced',
  Masters = 'masters',
}
