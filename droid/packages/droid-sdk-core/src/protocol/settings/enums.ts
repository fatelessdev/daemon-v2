/**
 * Settings hierarchy level enum.
 * Precedence order (highest to lowest): Org -> Runtime -> Folder -> Project -> User
 */
export enum SettingsLevel {
  Org = 'org',
  Runtime = 'runtime',
  User = 'user',
  Project = 'project',
  Folder = 'folder',
  Dynamic = 'dynamic',
  BuiltIn = 'builtin',
}

export enum DroidLocation {
  Project = 'project',
  Personal = 'personal',
}

export enum SkillLocation {
  Project = 'project',
  Personal = 'personal',
  Builtin = 'builtin',
  Automation = 'automation',
}

export enum SandboxMode {
  PerCommand = 'per-command',
  WholeProcess = 'whole-process',
}

export enum CustomModelAuthMode {
  ProviderDefault = 'provider-default',
  Bearer = 'bearer',
}

/**
 * Factory-managed credentials a custom model may reference instead of
 * carrying its own API key. The token is leased from the Factory backend at
 * request time and never stored in settings.
 */
export enum CustomModelCredentialSource {
  /** The ChatGPT plan the user connected to their Factory account. */
  ChatGptPlan = 'chatgpt-plan',
  /** The OpenRouter account the user connected to their Factory account. */
  OpenRouterAccount = 'openrouter-account',
  /**
   * The Claude plan the user's local `claude` is logged in to, reached
   * through Daemon's loopback relay. Daemon addition (deviation row 220).
   */
  ClaudePlan = 'claude-plan',
}

/** Explicit Bedrock credential source; absence preserves historical precedence. */
export enum CustomModelBedrockAuthMethod {
  AwsCredentials = 'aws-credentials',
  CredentialsCommand = 'credentials-command',
  EnvironmentApiKey = 'environment-api-key',
}

export enum ByokProviderType {
  Anthropic = 'anthropic',
  OpenAI = 'openai',
  Bedrock = 'bedrock',
  OpenRouter = 'openrouter',
  /** The user's connected ChatGPT plan; endpoint and credential are fixed. */
  ChatGpt = 'chatgpt',
  /** The user's connected OpenRouter account; endpoint and credential are fixed. */
  OpenRouterAccount = 'openrouter-account',
}
