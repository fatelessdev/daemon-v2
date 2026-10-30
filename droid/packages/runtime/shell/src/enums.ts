/** Shared by bootstrap/guard generation and bounded placement diagnostics. */
export enum FactorydCgroupStatus {
  Active = 'active',
  Fallback = 'fallback',
  Degraded = 'degraded',
  Disabled = 'disabled',
  PlacementMismatch = 'placement-mismatch',
}

export enum FactorydCgroupReason {
  Ready = 'ready',
  Disabled = 'disabled',
  Capability = 'capability',
  BinaryCapability = 'binary-capability',
  BootstrapUnavailable = 'bootstrap-unavailable',
  MemoryBudget = 'memory-budget',
  BlockDevice = 'block-device',
  PlacementWrite = 'placement-write',
  LimitWrite = 'limit-write',
}
