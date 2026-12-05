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

/** How a Computer keeps a runaway tool from taking its daemon down. */
export enum FactorydToolsIsolation {
  /** systemd splits factoryd into daemon and tools cgroups (E2B). */
  Cgroup = 'cgroup',
  /**
   * The daemon's memory guard stops the largest tool (OpenCompute). gVisor
   * enforces neither cgroup memory limits nor `oom_score_adj`, and its host
   * OOM killer can pick the daemon or a session as readily as a tool.
   */
  Guard = 'guard',
}

/** Outcome of probing a POSIX executable path as `execvp` would resolve it. */
export enum ExecutableProbeStatus {
  /** Resolved to an existing, executable regular file. */
  Found = 'found',
  /** Every search candidate was confirmed absent (`ENOENT` or `ENOTDIR`). */
  Missing = 'missing',
  /**
   * At least one candidate exists or failed lookup with a non-absence error
   * (such as `EACCES`, `EPERM`, or a non-file entry) and none was executable.
   */
  Inaccessible = 'inaccessible',
}

export enum CgroupVersion {
  V1 = 'v1',
  V2 = 'v2',
}
