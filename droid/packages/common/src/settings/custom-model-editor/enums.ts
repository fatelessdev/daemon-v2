export enum CustomModelAuthentication {
  ApiKey = 'api-key',
  Environment = 'environment',
  Helper = 'helper',
  None = 'none',
  Stored = 'stored',
}

export enum CustomModelEditorMode {
  Form = 'form',
  Json = 'json',
}

export enum CustomModelEditorGroup {
  Model = 'model',
  Authentication = 'authentication',
  AuthenticationOptions = 'authentication-options',
  Display = 'display',
  Advanced = 'advanced',
}

export enum CustomModelEditorIssueCode {
  RequiredHelper = 'required-helper',
  RequiredBedrockCredentialsCommand = 'required-bedrock-credentials-command',
  RequiredEnvironment = 'required-environment',
  RequiredApiKey = 'required-api-key',
  UnsupportedValue = 'unsupported-value',
  UnsupportedFields = 'unsupported-fields',
  DuplicateHeaders = 'duplicate-headers',
  InvalidField = 'invalid-field',
  EnvironmentReference = 'environment-reference',
}
