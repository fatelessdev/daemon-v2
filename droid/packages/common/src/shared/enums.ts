/**
 * OTel service.name values. Identifies the deployable process/binary,
 * not the user interaction mode (see ClientUiSurface for that).
 */
export enum ServiceName {
  WebDesktop = 'web-desktop', // Electron Desktop
  WebApp = 'web-app', // Assembly V3
  WebWorkspace = 'web-workspace',
  Daemon = 'daemon',
  CLI = 'cli', // both interactive and exec mode
  Backend = 'backend', // Next.js backend API
}

export enum DroidMode {
  TerminalUI = 'terminal-ui',
  NonInteractiveCLI = 'non-interactive-cli',
  InteractiveCLI = 'interactive-cli',
  /** deprecated: headless will soon be decommissioned */
  Headless = 'headless',
}

/**
 * Sub-mode discriminator for InteractiveCLI mode.
 * Used to differentiate between JSON-RPC (daemon/web) and ACP (Zed) protocols.
 */
export enum DroidSubMode {
  JsonRpc = 'json-rpc',
  ACP = 'acp',
}

export enum ExternalDependency {
  ANTHROPIC = 'anthropic',
  AZURE_FOUNDRY = 'azure-foundry',
  AXIOM = 'axiom',
  BASETEN = 'baseten',
  BEDROCK = 'bedrock',
  BIGQUERY = 'bigquery',
  CONFLUENCE = 'confluence',
  DATABRICKS = 'databricks',
  FACTORY_API = 'factory',
  FIRECRAWL = 'firecrawl',
  FIREWORKS = 'fireworks',
  GEMINI = 'gemini',
  GITHUB = 'github',
  GITHUB_ES = 'github-es',
  GITLAB = 'gitlab',
  GITLAB_SH = 'gitlab-sh',
  BITBUCKET = 'bitbucket',
  BITBUCKET_DC = 'bitbucket-dc',
  AZURE_DEVOPS = 'azure-devops',
  AZURE_DEVOPS_SERVER = 'azure-devops-server',
  GOOGLE_ANALYTICS = 'google-analytics',
  GOOGLE_CHAT = 'google-chat',
  GOOGLE_DOCS = 'google-docs',
  GOOGLE_OAUTH = 'google-oauth',
  JIRA = 'jira',
  LINEAR = 'linear',
  LINQ = 'linq',
  LOOPS = 'loops',
  MERGE = 'merge',
  MICROSOFT_TEAMS = 'microsoft-teams',
  MISTRAL = 'mistral',
  MONGODB = 'mongodb',
  NOTION = 'notion',
  OIDC = 'oidc',
  OPENAI = 'openai',
  ORB = 'orb',
  SLACK = 'slack',
  SNOWFLAKE = 'snowflake',
  STATSIG = 'statsig',
  TOGETHER = 'together',
  VERTEX = 'vertex',
  WEAVIATE = 'weaviate',
  SENTRY = 'sentry',
  STRIPE = 'stripe',
  XAI = 'xai',
  PAGERDUTY = 'pagerduty',
  EXA = 'exa',
  EVALS = 'evals',
  WORKOS = 'workos',
  YOU = 'you',
  PARALLEL = 'parallel',
  POSTGRES = 'postgres',
  UNKNOWN = 'unknown',
}

/**
 * Supported operating system platforms
 */
export enum Platform {
  Darwin = 'darwin',
  Windows = 'win32',
  Linux = 'linux',
}

export enum AppErrorAction {
  CheckNetwork = 'check_network',
  /** The error is an expired sign-in link; the app's sign-in button retries. */
  SignInAgain = 'sign_in_again',
}

/**
 * Whether Factory-bound telemetry may leave this process. Unknown only until
 * the org policy can be read; see `@factory/runtime/settings/telemetry-consent`.
 */
export enum FactoryTelemetryConsent {
  Unknown = 'unknown',
  Allowed = 'allowed',
  Denied = 'denied',
}

/** What a sign-in is doing while auth loads, so the loader names it truly. */
export enum AuthLoadingPhase {
  Restoring = 'restoring',
  Browser = 'browser',
  Finishing = 'finishing',
  Connecting = 'connecting',
}

/** Desktop main-process progress for the browser sign-in a window started. */
export enum DesktopSignInProgress {
  Browser = 'browser',
  Finishing = 'finishing',
  Connecting = 'connecting',
  Failed = 'failed',
}

/**
 * Why the renderer asks desktop to clear a session's native notifications:
 * the session was opened, or its window gained focus while showing it.
 */
export enum NotificationClearReason {
  Activation = 'activation',
  Focus = 'focus',
}

/**
 * Factory deployment region for data-residency isolation.
 *
 * - Global: combined deployment (cross-region webhooks/login/crons)
 * - Eu: EU-isolated deployment for `eu_`-prefixed orgs
 */
export enum FactoryRegion {
  Global = 'global',
  Eu = 'eu',
}

/**
 * Geography a Factory-managed model call must be served from.
 *
 * Distinct from {@link FactoryRegion}: that is the deployment a session's data
 * lives in, this is the boundary the inference request itself may not leave.
 * EU deployments always infer in the EU. Global-deployment organizations infer
 * globally unless their inference configuration restricts them to a specific
 * inference boundary.
 */
export enum InferenceRegion {
  Global = 'global',
  Eu = 'eu',
  Us = 'us',
  In = 'in',
}
