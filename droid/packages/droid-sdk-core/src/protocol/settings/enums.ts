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

/**
 * Why one SKILL.md frontmatter field failed validation. Carries no
 * frontmatter value, so it is safe to log and to send to clients.
 */
export enum SkillFrontmatterIssueCode {
  /** A required field is absent. */
  Missing = 'missing',
  /** A field holds the wrong YAML type; the issue names the expected one. */
  InvalidType = 'invalid_type',
  /** Any other rejection, such as a list of tools that is not a list. */
  Invalid = 'invalid',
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
  /** The GitHub Copilot plan the user connected to their Factory account. */
  GitHubCopilotPlan = 'github-copilot-plan',
  /** The Vercel AI Gateway account the user connected to their Factory account. */
  VercelAiGatewayAccount = 'vercel-ai-gateway-account',
}

/** Explicit Bedrock credential source; absence preserves historical precedence. */
export enum CustomModelBedrockAuthMethod {
  AwsCredentials = 'aws-credentials',
  CredentialsCommand = 'credentials-command',
  EnvironmentApiKey = 'environment-api-key',
}

/** Credential source for an Azure AI Foundry model; absence means an API key. */
export enum CustomModelAzureAuthMethod {
  ApiKey = 'api-key',
  /** A Microsoft Entra ID token minted by the signed-in Azure CLI. */
  EntraId = 'entra-id',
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
  /** The user's connected GitHub Copilot plan; endpoint and credential are fixed. */
  GitHubCopilot = 'github-copilot',
  /** An Azure AI Foundry resource; each model routes like a custom model's `azure` block. */
  Azure = 'azure',
  /** The user's connected Vercel AI Gateway account; endpoint and credential are fixed. */
  VercelAiGatewayAccount = 'vercel-ai-gateway-account',
}
