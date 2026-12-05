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
  /** The desktop Add models step, before the persona step. */
  MODEL_SETUP = 'model-setup',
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
  DownloadDesktopLinux = 'desktop-download-linux',
  ReturnDesktop = 'return-desktop',
  ReturnCli = 'return-cli',
  ContinueWeb = 'continue-web',
  /** Opened an installed desktop app from the web plan screen, not a desktop-started signup. */
  OpenDesktop = 'open-desktop',
  /** Left the desktop's "Choose a Factory plan" for checkout on the web. */
  DesktopChoosePlanCheckout = 'desktop-choose-plan-checkout',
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
  /** The user's first pull request created from a session on a Factory-hosted computer. */
  FirstCloudPullRequest = 'firstCloudPullRequestAt',
}

/** Client observations, distinct from server-owned setup outcomes. */
export enum OnboardingObservationKind {
  PaymentSubmit = 'payment-submit',
  HandoffSelected = 'handoff-selected',
  SurfaceArrived = 'surface-arrived',
  ComposerState = 'composer-state',
  StarterSelected = 'starter-selected',
  StarterShown = 'starter-shown',
  SetupSlotShown = 'setup-slot-shown',
  PromptSubmitted = 'prompt-submitted',
  SubmissionAttempt = 'submission-attempt',
  /** What a linked model provider account added to the model picker. */
  ModelAvailability = 'model-availability',
}

/** Whether a linked model provider account added a model to the picker. */
export enum OnboardingModelAvailabilityOutcome {
  Available = 'available',
  Unavailable = 'unavailable',
}

/**
 * Why a linked model provider account added no model to the picker. Clients
 * record the two waiting reasons only once they have lasted.
 */
export enum OnboardingModelUnavailableReason {
  /** The rollout that turns linked accounts into models is off for the person. */
  ProviderModelsOff = 'provider-models-off',
  /** The local machine, which lists the account's models, is not connected. */
  DaemonDisconnected = 'daemon-disconnected',
  /** The account's models were still being fetched or listed. */
  SyncPending = 'sync-pending',
  /** The request asking the local machine to list the account's models failed. */
  SyncFailed = 'sync-failed',
  /**
   * Listed without a model from the account: the account, the rollout, or
   * the org policy admits none, or the local machine could not read the
   * account's models, which its answer does not tell apart.
   */
  NoneAdmitted = 'none-admitted',
}

/** What fills the one slot above the empty new-session composer. */
export enum OnboardingSetupSlot {
  /** No compute to run a cloud session. */
  Blocking = 'blocking',
  /** The web or team GitHub connect step. */
  GitHub = 'github',
  /** Picking repositories, a build in progress or failed, or Ready. */
  EnvironmentSetup = 'environment-setup',
  /** Sent only by older desktop builds; kept so the server still accepts them. */
  FolderPicker = 'folder-picker',
  Starters = 'starters',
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

/**
 * Client funnel signals, logged as `onboarding_stage` lines without an
 * observation receipt. Only the first occurrence of a card state is stored
 * (`FirestoreOnboardingSignalEventV400`); every other signal adds no
 * Firestore write.
 */
export enum OnboardingFunnelSignalKind {
  PaymentExited = 'payment-exited',
  PaymentError = 'payment-error',
  PaymentFormReset = 'payment-form-reset',
  NoCardOption = 'no-card-option',
  ComposerBlocked = 'composer-blocked',
  /** The desktop-first Free plan screen and its actions. */
  DesktopFirstPlan = 'desktop-first-plan',
  AddModels = 'add-models',
  /** The onboarding theme toggle; carries the theme switched to. */
  ThemeChanged = 'theme-changed',
  /** Finish setup: the sidebar card and the surfaces its steps open. */
  FinishSetup = 'finish-setup',
  /** The own-key card above the empty new-session composer. */
  OwnKeySetup = 'own-key-setup',
  /** The "cloud computers are not available" card above the empty composer. */
  ComputeUnavailable = 'compute-unavailable',
}

/** A theme the onboarding theme toggle switches to. */
export enum OnboardingTheme {
  Light = 'light',
  Dark = 'dark',
}

/** The onboarding screen a theme toggle sits on. */
export enum OnboardingThemeSurface {
  Plan = 'plan',
  MorePlans = 'more-plans',
  Finish = 'finish',
  AddModels = 'add-models',
  Persona = 'persona',
}

/** What happened on the desktop-first Free plan screen. */
export enum OnboardingDesktopFirstAction {
  Shown = 'shown',
  MorePlans = 'more-plans',
  DownloadDesktop = 'download-desktop',
  OpenDesktop = 'open-desktop',
  DownloadCli = 'download-cli',
  /** Switched between the Individual and Teams plans; carries `audience`. */
  PlanAudienceToggled = 'plan-audience-toggled',
  /** Pressed Start subscription on the Teams plan. */
  TeamsSubscribe = 'teams-subscribe',
  /** Opened the sales contact from the Teams plan. */
  TeamsContactSales = 'teams-contact-sales',
  /** Opened Change plan from a pricing-page checkout. */
  ChangePlanOpened = 'change-plan-opened',
  /** Picked another plan in Change plan; carries `audience`. */
  PlanChanged = 'plan-changed',
}

/** Who the desktop-first plan screen is showing plans for. */
export enum OnboardingPlanAudience {
  Individual = 'individual',
  Teams = 'teams',
}

/**
 * The onboarding flow a client showed, so the revamp and the classic flow can
 * be compared. `revamp` only when the `onboarding_revamp` gate is on and its
 * flow was actually rendered; everyone else is `classic`.
 */
export enum OnboardingExperience {
  Revamp = 'revamp',
  Classic = 'classic',
}

/**
 * Which web plan screen an event came from. They all share the payment
 * stage, so this is what tells them apart.
 */
export enum OnboardingPlanSurface {
  /** The desktop-first welcome screen with the Free plan. */
  DesktopFirstPlan = 'desktop-first-plan',
  /** The desktop-first Teams card and its checkout. */
  Teams = 'teams',
  /**
   * The former desktop-first "More plans" picker. More plans now opens
   * `PlanCheckout`; kept so events from older clients still parse.
   */
  MorePlans = 'more-plans',
  /** The plan picker and checkout outside the desktop-first flow. */
  Checkout = 'checkout',
  /** The desktop Add models step's full-screen "Choose a Factory plan". */
  DesktopChoosePlan = 'desktop-choose-plan',
  /** The checkout a pricing-page link opens, fixed to the linked plan. */
  PlanCheckout = 'plan-checkout',
  /** The Change plan dialog over that checkout. */
  ChangePlan = 'change-plan',
}

/**
 * Why a client with the revamp on still showed the classic plan picker. A
 * promotion or a failed payment keeps the picker on every screen size, so
 * `compact` is reported only when neither applies.
 */
export enum OnboardingClassicPlanReason {
  Promotion = 'promotion',
  PaymentFailure = 'payment-failure',
  CompactLayout = 'compact',
}

/** Where a paid plan chosen before signup came from. */
export enum OnboardingPlanIntentSource {
  /** A pricing-page link, such as `app.factory.ai/?plan=max`. */
  Website = 'website',
}

/** Where the desktop Add models step was opened from. */
export enum OnboardingAddModelsEntryPoint {
  /** The desktop first run, before the persona step. */
  FirstRun = 'first-run',
  /** Finish setup's Connect AI inference step in the sidebar. */
  FinishSetup = 'finish-setup',
}

/** What happened on the desktop Add models onboarding step. */
export enum OnboardingAddModelsAction {
  Shown = 'shown',
  ProviderClicked = 'provider-clicked',
  ProviderConnected = 'provider-connected',
  ProviderFailed = 'provider-failed',
  OwnKeysOpened = 'own-keys-opened',
  OwnKeysSaved = 'own-keys-saved',
  /** A key test on the step failed; carries why. */
  OwnKeysTestFailed = 'own-keys-test-failed',
  PlanOpened = 'plan-opened',
  /** A paid plan's checkout opened on the web. */
  PlanCheckoutOpened = 'plan-checkout-opened',
  /**
   * Stayed on Free from the plans, back to the providers. No longer sent;
   * kept so stored signals still parse.
   */
  PlanFreeChosen = 'plan-free-chosen',
  /** Left the plans with "Skip for now", finishing the step without a model. */
  PlanSkipped = 'plan-skipped',
  /** Left the plans with "Back to other providers", staying on the step. */
  PlanClosed = 'plan-closed',
  ContactSalesClicked = 'contact-sales-clicked',
  PlanActivated = 'plan-activated',
  Continued = 'continued',
}

/** What opened the Add models plans, where it was not the step's own card. */
export enum OnboardingAddModelsPlanTrigger {
  /** Send was pressed on the new-session page with no model to send with. */
  Send = 'send',
}

/** What happened in Finish setup, the steps the sidebar offers after first run. */
export enum OnboardingFinishSetupAction {
  /** A surface appeared; carries the open step or the environment's status. */
  Shown = 'shown',
  /** Pressed a step's button; carries `step`. */
  StepStarted = 'step-started',
  /**
   * The card found a step done that this browser had found open; carries
   * `step`. Once per user, organization, step and browser, however the step
   * was finished.
   */
  StepCompleted = 'step-completed',
  /** The personal GitHub connection a step started came back. */
  GitHubConnected = 'github-connected',
  /**
   * Put a surface or step off: the prompt's dismiss, the card's Skip, which
   * carries `step`, Skip for now, or the status card's dismiss.
   */
  Dismissed = 'dismissed',
  /** The GitHub dialog got back the environment it asked to create. */
  EnvironmentRequested = 'environment-requested',
  /**
   * The GitHub dialog saw its request to create an environment fail. The
   * server can have created it all the same, with its answer lost on the way.
   */
  EnvironmentRequestFailed = 'environment-request-failed',
  /** Pressed Start session on a ready environment. */
  SessionStarted = 'session-started',
  /** Pressed a connector in the tools dialog; carries `tool`. */
  ToolSelected = 'tool-selected',
  /** A connector pressed there became connected while the dialog was open; carries `tool`. */
  ToolConnected = 'tool-connected',
}

/** Where in Finish setup something happened. */
export enum OnboardingFinishSetupSurface {
  /** The sidebar card. */
  Card = 'card',
  /** The GitHub prompt in the corner of the new session page. */
  GitHubPrompt = 'github-prompt',
  /** The Finish connecting GitHub dialog. */
  GitHubDialog = 'github-dialog',
  /** The build status under the new session composer of the environment being set up. */
  EnvironmentStatus = 'environment-status',
  /** The Connect your tools dialog. */
  ToolsDialog = 'tools-dialog',
}

/**
 * A step of Finish setup. The values are stable identifiers, not labels:
 * Finish setup signals send them, and the browser stores them as the steps a
 * user skipped, so renaming one splits its history and forgets its skips.
 */
export enum OnboardingFinishSetupStep {
  ConnectAiInference = 'connect-ai-inference',
  ConnectGitHub = 'connect-github',
  ConnectTools = 'connect-tools',
}

/** What the environment status card of Finish setup shows. */
export enum OnboardingFinishSetupEnvironmentStatus {
  Building = 'building',
  Ready = 'ready',
  Failed = 'failed',
}

/** A way to get a model on the Add models step. */
export enum OnboardingAddModelsProvider {
  ChatGpt = 'chatgpt',
  OpenRouter = 'openrouter',
  OwnKeys = 'own-keys',
  FactoryPlan = 'factory-plan',
  GitHubCopilot = 'github-copilot',
  VercelAiGateway = 'vercel-ai-gateway',
}

/** What happened on the own-key card above the empty composer. */
export enum OnboardingOwnKeySetupAction {
  Shown = 'shown',
  ProviderSelected = 'provider-selected',
  KeySaved = 'key-saved',
  TestPassed = 'test-passed',
  /** Carries `reason`. */
  TestFailed = 'test-failed',
  /** Collapsed the card after a passed test. */
  Finished = 'finished',
  Skipped = 'skipped',
  StartPlanClicked = 'start-plan-clicked',
  ChatGptClicked = 'chatgpt-clicked',
  /** Web only, where keys cannot run. */
  DesktopDownloadClicked = 'desktop-download-clicked',
}

/**
 * Why a key test failed; the daemon's classification, never provider text.
 * The funnel's own names for `CustomModelTestFailureReason` (mapped by the
 * frontend's `KEY_TEST_FAILURE_SIGNAL_REASONS`), so a daemon rename cannot
 * change logged or stored values.
 */
export enum OnboardingKeyTestFailure {
  InvalidKey = 'invalid-key',
  ModelNotFound = 'model-not-found',
  BaseUrl = 'base-url',
  RateLimited = 'rate-limited',
  Network = 'network',
  Unknown = 'unknown',
}

/** What happened on the "cloud computers are not available" card. */
export enum OnboardingComputeUnavailableAction {
  Shown = 'shown',
  StartPlanClicked = 'start-plan-clicked',
  UseDesktopClicked = 'use-desktop-clicked',
}

/**
 * Why the web composer cannot start a cloud computer. The funnel's own names
 * for the card's `WebEnvironmentComputeUnavailableReason` (mapped in
 * `WebEnvironmentSetupCard.module.tsx`), so a UI rename cannot change logged
 * or stored values.
 */
export enum OnboardingComputeUnavailableReason {
  AllowanceExhausted = 'allowance-exhausted',
  Blocked = 'blocked',
  AlreadyClaimed = 'already-claimed',
  BillingIssue = 'billing-issue',
}

/** Ways to leave checkout without entering a card. */
export enum OnboardingNoCardOption {
  OwnKeys = 'own-keys',
  FreePlan = 'free-plan',
}

export enum OnboardingNoCardAction {
  Seen = 'seen',
  Clicked = 'clicked',
}

export enum OnboardingComposerPhase {
  Heartbeat = 'heartbeat',
  Unblocked = 'unblocked',
}

/** Coarse viewport width when a client signal was sent. */
export enum OnboardingViewportBucket {
  /** Under 640px. */
  Narrow = 'narrow',
  /** 640px to 1023px. */
  Medium = 'medium',
  /** 1024px and wider. */
  Wide = 'wide',
}

/** Stripe/client failures without payment details or free-form error text. */
export enum OnboardingPaymentFailure {
  Validation = 'validation',
  Confirmation = 'confirmation',
  MissingConfirmation = 'missing-confirmation',
  SetupCompletion = 'setup-completion',
  Unexpected = 'unexpected',
}
