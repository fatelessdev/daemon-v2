export enum OnboardingStage {
  SIGNUP = 'signup',
  SIGNUP_WARNING = 'signup-warning',
  DOMAIN_MEMBERSHIP_REQUIRED = 'domain-membership-required',
  NAME = 'org-name',
  PAYMENT = 'payment',
  FINAL = 'finish-onboarding',
  NEXT_STEPS = 'next-steps',
  // deprecated, kept for BC
  SELECT_USAGE = 'select-usage',
  INTEGRATIONS = 'integrations',
  INSTALL_CLI = 'install-cli',
  SETUP_IDE = 'setup-ide',
  DESKTOP_DOWNLOAD = 'desktop-download',
  WORKING_DIRECTORY = 'working-directory',
  DEFINITIONS_FACTORY = 'definitions-factory',
  DEFINITIONS_DROID = 'definitions-droid',
  BRIDGE = 'bridge',
  FIRST_RUN = 'first-run',
  FIRST_RUN_ROLE = 'first-run-role',
  JOINED_ORG = 'joined-org',
}

// The kind of work a user does, collected during onboarding to personalize the
// product. Stored on the user profile and queryable in telemetry.
export enum OnboardingWorkRole {
  Engineering = 'engineering',
  Product = 'product',
  Finance = 'finance',
  Marketing = 'marketing',
  Sales = 'sales',
  Operations = 'operations',
  Design = 'design',
  Founder = 'founder',
  SomethingElse = 'something-else',
}

// Identifies which client kicked off onboarding, propagated via the `origin`
// query param across the signup -> Stripe -> finish redirects. Produced by the
// CLI and desktop app; consumed by the web onboarding pages. Lives here (not in
// @factory/frontend) so the Electron main process can reference it without
// pulling in React.
export enum OnboardingOrigin {
  Cli = 'cli',
  Desktop = 'desktop',
}

/** Coarse browser family observed on the first authenticated onboarding request. */
export enum OnboardingSignupBrowser {
  Chrome = 'chrome',
  Edge = 'edge',
  Firefox = 'firefox',
  Opera = 'opera',
  Safari = 'safari',
  SamsungInternet = 'samsung-internet',
  Other = 'other',
  Unknown = 'unknown',
}

/** Coarse operating system observed on the first authenticated onboarding request. */
export enum OnboardingSignupOperatingSystem {
  Android = 'android',
  ChromeOs = 'chromeos',
  Ios = 'ios',
  Linux = 'linux',
  MacOs = 'macos',
  Windows = 'windows',
  Other = 'other',
  Unknown = 'unknown',
}

/** Coarse device class observed on the first authenticated onboarding request. */
export enum OnboardingSignupDevice {
  Desktop = 'desktop',
  Mobile = 'mobile',
  Unknown = 'unknown',
}

export enum OnboardingVersion {
  V100 = '1.0.3',
  V200 = '2.0.0',
  V210 = '2.1.0',
  V300 = '3.0.0',
  V310 = '3.1.0',
  V400 = '4.0.0',
}

/** Lifecycle states persisted for a deterministic onboarding event. */
export enum OnboardingEventStatus {
  Reached = 'reached',
  Completed = 'completed',
  Skipped = 'skipped',
  Failed = 'failed',
}

/** Identifies whether the backend or an allowlisted client action observed an event. */
export enum OnboardingEventActor {
  Client = 'client',
  Server = 'server',
}

/** Product or provisioning surface that produced an onboarding event. */
export enum OnboardingEventOrigin {
  Web = 'web',
  Cli = 'cli',
  Desktop = 'desktop',
  Invite = 'invite',
  DirectorySync = 'directory-sync',
}

/** Allowlisted next-step actions that can split a completed onboarding path. */
export enum OnboardingEventCta {
  InstallCliMac = 'install-cli-mac',
  InstallCliWindows = 'install-cli-windows',
  DownloadDesktopMac = 'desktop-download-mac',
  DownloadDesktopWindows = 'desktop-download-windows',
  ReturnDesktop = 'return-desktop',
  ReturnCli = 'return-cli',
  ContinueWeb = 'continue-web',
}

/** Bounded backend-owned failure classifications for onboarding completion. */
export enum OnboardingFailureCode {
  FraudBlocked = 'fraud-blocked',
  PaymentMethodRequired = 'payment-method-required',
  PaymentValidationFailed = 'payment-validation-failed',
  PromotionInvalid = 'promotion-invalid',
  SubscriptionCreationFailed = 'subscription-creation-failed',
  FreePlanProviderNotConnected = 'free-plan-provider-not-connected',
  /** The Free plan's rollout, or the provider's availability to the org, refused it. */
  FreePlanUnavailable = 'free-plan-unavailable',
  Unknown = 'unknown',
}

/**
 * Personal model provider that powers a Free plan. Free never creates a
 * billing plan; the org finishes on the no-subscription path and runs models
 * through the connected provider instead of Factory-hosted models.
 */
export enum OnboardingFreePlanProvider {
  ChatGpt = 'chatgpt',
}

/** Machine-readable recovery actions returned by onboarding completion. */
export enum OnboardingCompletionErrorType {
  PaymentSetupReplacementRequired = 'payment-setup-replacement-required',
  PromotionInvalid = 'promotion-invalid',
}

/** Whether onboarding should finish in BYOK mode or start a subscription. */
export enum OnboardingGrantIntent {
  NONE = 'none',
  EXTRA_TOKENS = 'extra_tokens',
}

/** How the completion route found the payment method used for onboarding. */
export enum OnboardingPaymentMethodSource {
  Default = 'default',
  ExistingSubscription = 'existing-subscription',
  /** Historical source retained for previously recorded onboarding events. */
  FirstAttached = 'first-attached',
  None = 'none',
  SetupIntent = 'setup-intent',
}

/** Provisioning mechanism that added a user to an organization. */
export enum OnboardingJoinMethod {
  Invite = 'invite',
  DirectorySync = 'directory-sync',
}

/** Product surface on which a user created their first top-level session. */
export enum OnboardingActivationSurface {
  Cli = 'cli',
  Desktop = 'desktop',
  Web = 'web',
  Other = 'other',
}

/** Activation marker names stored below a user profile; markers only move earlier. */
export enum OnboardingActivationMilestone {
  FirstSession = 'firstSessionAt',
  FirstCliSession = 'firstCliSessionAt',
  FirstDesktopSession = 'firstDesktopSessionAt',
  FirstWebSession = 'firstWebSessionAt',
  FirstUserMessage = 'firstUserMessageAt',
  FirstAgentResponse = 'firstAgentResponseAt',
}

/** Client observations, distinct from server-owned setup outcomes. */
export enum OnboardingObservationKind {
  PaymentSubmit = 'payment-submit',
  HandoffSelected = 'handoff-selected',
  SurfaceArrived = 'surface-arrived',
  ComposerState = 'composer-state',
  StarterSelected = 'starter-selected',
  PromptSubmitted = 'prompt-submitted',
  SubmissionAttempt = 'submission-attempt',
}

/** Why an authenticated observation was not stored; never free-form input. */
export enum OnboardingObservationRejection {
  MissingEntry = 'missing-entry',
  OrganizationMismatch = 'organization-mismatch',
  OutsideWindow = 'outside-window',
  InvalidClock = 'invalid-clock',
}

/** Submission transport outcomes are not runtime acceptance receipts. */
export enum OnboardingSubmissionFailure {
  Readiness = 'readiness',
  DirectoryValidation = 'directory-validation',
  SessionLaunch = 'session-launch',
  PromptPersistence = 'prompt-persistence',
  Provisioning = 'provisioning',
  ProvisioningStatus = 'provisioning-status',
}

/** Stable codes from the composer submit gate, never its user-facing text. */
export enum OnboardingBlockerReason {
  CreatingSession = 'creating-session',
  ModelUnavailable = 'model-unavailable',
  OrganizationDefaultsPending = 'organization-defaults-pending',
  ServiceAccountComputerRequired = 'service-account-computer-required',
  DurableMachineRequired = 'durable-machine-required',
  MissionReadinessPending = 'mission-readiness-pending',
  FolderTrustRequired = 'folder-trust-required',
  LocalMachineDisconnected = 'local-machine-disconnected',
  DirectoryMissing = 'directory-missing',
  DirectoryInvalid = 'directory-invalid',
  CloudTemplateMissing = 'cloud-template-missing',
  ComputerMissing = 'computer-missing',
  ComputerConnecting = 'computer-connecting',
  ComputerDisconnected = 'computer-disconnected',
  ComputerConnectionFailed = 'computer-connection-failed',
  ComputerDefaultsPending = 'computer-defaults-pending',
  MachineMissing = 'machine-missing',
  RemoteSessionLimit = 'remote-session-limit',
  MissionUnavailable = 'mission-unavailable',
  ApprovedCreationBlocked = 'approved-creation-blocked',
}

/** Stripe/client failures without payment details or free-form error text. */
export enum OnboardingPaymentFailure {
  Validation = 'validation',
  Confirmation = 'confirmation',
  MissingConfirmation = 'missing-confirmation',
  SetupCompletion = 'setup-completion',
  Unexpected = 'unexpected',
}
