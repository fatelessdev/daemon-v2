/** Kill switch for the automated free compute guardrails. */
export enum FreeComputeEnforcement {
  /** Skips the automated guardrails, including identity lookups. */
  Off = 'off',
  /** Logs what the automated guardrails would block. */
  LogOnly = 'log_only',
  /** Blocks on the automated guardrails. */
  Enforce = 'enforce',
  /** Stops free hours for everyone; running free computers pause. */
  PauseAll = 'pause_all',
}

/** Whether identity rules block free hours or are only logged. */
export enum FreeComputeIdentityRulesMode {
  LogOnly = 'log_only',
  Enforce = 'enforce',
}

/** Group surfaces where Droid can decide on its own whether a message is for it. */
export enum AmbientSurface {
  Slack = 'slack',
  Teams = 'teams',
  GoogleChat = 'gchat',
  App = 'app',
  /** A Workstreams orchestrator deciding whether an agent's message starts its turn. */
  Workstream = 'workstream',
}

/** Rollout stage of ambient mode on one surface. */
export enum AmbientMode {
  /** The surface keeps its current behavior and no decision runs. */
  Off = 'off',
  /** Decisions run and are recorded, but the surface keeps its current behavior. */
  Shadow = 'shadow',
  /** Decisions decide whether Droid responds. */
  On = 'on',
}
