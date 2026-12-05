/** Stable deployment credential identifiers, shared by the proxy and admin UI. */
export enum ProviderCredentialName {
  AnthropicApiKey = 'anthropic_api_key',
  AnthropicDataRetentionApiKey = 'anthropic_data_retention_api_key',
  AnthropicZdrApiKey = 'anthropic_zdr_api_key',
  OpenAIApiKey = 'openai_api_key',
  OpenAIEuApiKey = 'openai_eu_api_key',
  OpenAIUsApiKey = 'openai_us_api_key',
  XaiApiKey = 'xai_api_key',
  MistralApiKey = 'mistral_api_key',
  FireworksApiKey = 'fireworks_api_key',
  BasetenApiKey = 'baseten_api_key',
  TogetherApiKey = 'together_api_key',
  VertexAICredentials = 'vertex_ai_credentials',
  VertexZdrCredentials = 'vertex_zdr_credentials',
  BedrockZdrWorkspaceId = 'bedrock_zdr_workspace_id',
  SnowflakeCortexSecrets = 'snowflake_cortex_secrets',
  AzureFoundrySecrets = 'azure_foundry_secrets',
  DatabricksSecrets = 'databricks_secrets',
  AzureOpenAISecrets = 'azure_openai_secrets',
  BedrockCredentials = 'bedrock_credentials',
}

/** Runtime ownership, not the management surface that wrote a database row. */
export enum ProviderCredentialStorage {
  Database = 'database',
  External = 'external',
  WorkloadIdentity = 'workload-identity',
}

export enum ProviderCredentialAvailability {
  Available = 'available',
  Missing = 'missing',
  Invalid = 'invalid',
  Unavailable = 'unavailable',
  Configured = 'configured',
}

export enum ProviderConfigurationPhase {
  Validating = 'Validating',
  Ready = 'Ready',
  Invalid = 'Invalid',
  Applying = 'Applying',
  Active = 'Active',
  ApplyFailed = 'ApplyFailed',
}

/** How the operator applies a validated proposal. */
export enum ProviderConfigurationActivation {
  /** Running pods pick up the change; no restart or downtime. */
  Live = 'Live',
  /** Prem is briefly stopped while Helm changes its pod configuration. */
  Maintenance = 'Maintenance',
}
