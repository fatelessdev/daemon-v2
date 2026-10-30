/**
 * The finite set of reasons a model can require an explicit org-level opt-in
 * before use. `DataRetention` covers providers that retain request / response
 * data instead of Factory's default Zero Data Retention. `HighCost` covers
 * models that must never be enabled implicitly because of their multiplier.
 */
export enum ModelExplicitOptInRequirementKind {
  DataRetention = 'data_retention',
  HighCost = 'high_cost',
}

export enum ModelExplicitOptInTosVersion {
  DataRetention = '2026/06/08',
  HighCost = '2026/09/30',
}

/**
 * Risk tiers emitted by the shadow command-risk classifier. `Off` is
 * intentionally classifier-only and must not enter the live Execute risk
 * schema or approval path.
 */
export enum CommandRiskClassifierRiskLevel {
  Off = 'off',
  Low = 'low',
  Medium = 'medium',
  High = 'high',
}

/**
 * Decision a permission rule assigns to a matched Execute command. When
 * several rules match one command, the strictest decision wins
 * (block > ask > allow).
 */
export enum PermissionRuleDecision {
  /** Run without confirmation. */
  Allow = 'allow',
  /** Always require manual confirmation, regardless of autonomy level. */
  Ask = 'ask',
  /** Never run, never approvable. */
  Block = 'block',
}
