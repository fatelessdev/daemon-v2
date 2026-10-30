export enum SettingsProvenanceSource {
  Explicit = 'explicit',
  Pending = 'pending',
  SavedSession = 'saved-session',
  Inherited = 'inherited',
  Runtime = 'runtime',
}
export enum SettingsProvenanceIntent {
  NamedModel = 'named_model',
  AutoRouter = 'auto_router',
  TargetDefaults = 'target_defaults',
}
export enum SettingsProvenancePolicy {
  AllowConfiguredFallbacks = 'allow_configured_fallbacks',
}
export enum SettingsProvenanceReason {
  Alias = 'alias',
  LegacyUpgrade = 'legacy_upgrade',
  UnknownModel = 'unknown_model',
  PolicyDenied = 'policy_denied',
  RouterUnavailable = 'router_unavailable',
  ProviderLock = 'provider_lock',
  ReasoningClamped = 'reasoning_clamped',
  Unavailable = 'unavailable',
  LowerPrecedence = 'lower_precedence',
}
