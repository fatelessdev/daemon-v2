/** Independent observed-usage views; their invocation counts are not additive. */
export enum ToolUsageCategory {
  Skills = 'skills',
  Mcp = 'mcp',
  SlashCommands = 'slash-commands',
}

/**
 * Product surface that produced a usage event. Values are intentionally
 * capitalized for display on invoices and in usage analytics.
 */
export enum UsageSource {
  /** LLM chat completion using Factory-managed credentials. */
  ManagedService = 'Managed_Service',
  /** Bring-your-own-key LLM usage. */
  BYOK = 'BYOK',
  /** Computer uptime translated into overage tokens. */
  Compute = 'Compute',
  /**
   * @deprecated Legacy persisted value. Live Local Signals classification now
   * bills as `ManagedService` with
   * `message_call_type = local-signals-classification`; rows written before
   * that change still carry this value, so analytics keeps matching it.
   */
  LocalSignals = 'Local_Signals',
  /**
   * @deprecated Legacy persisted value. Signals-async provider spend now bills
   * as `ManagedService` (zero FSC) with `message_call_type = signals-async`;
   * rows written before that change still carry this value.
   */
  LocalSignalsBackfill = 'Local_Signals_Backfill',
  /** Customer-hosted Prem LLM usage reported to the control plane. */
  Prem = 'Prem',
}

export enum RouterUsageAgentType {
  Main = 'Main',
  Subagent = 'Subagent',
  Unknown = 'Unknown',
}

/** A report, incident, or code change that surfaced a resolved bug. */
export enum BugAttributionSourceKind {
  Revert = 'revert',
  Hotfix = 'hotfix',
  Linear = 'linear',
  GitHubIssue = 'github_issue',
  Sentry = 'sentry',
  FixCommit = 'fix_commit',
  /** Two-stage LLM screen admit: a fix with no deterministic surface signal. */
  LlmScreen = 'llm_screen',
}

/**
 * Admin-facing explanation for why Auto served a message on the model it did.
 * One value per routed assistant message; the vocabulary is closed and written
 * in the admin's language rather than the router's (no selector branches, no
 * transition sources). The CLI emits it through customer telemetry
 * (`droid.router.reason`, attribute `router.reason`) and the Model Router
 * analytics card displays it, so renaming or removing a value is a breaking
 * change for stored data and that surface.
 *
 * The three classifier outcomes describe the shape of the scores, not the
 * pick's price: a mid-tier pick is `Routine` when most models could have done
 * the job, `TaskFit` when only some could, and `Hard` when none could.
 *
 * When several apply to one message, the highest wins:
 * `ModelUnavailable` > `VisionRequired` > `AgentEscalated` > `OrgPolicy` >
 * `Routine` / `TaskFit` / `Hard` > `Default`.
 */
export enum RoutingReason {
  /** Most candidates could handle the task; the cheapest was picked. */
  Routine = 'routine',
  /** Only some candidates could handle the task; the cheapest of those was picked. */
  TaskFit = 'task_fit',
  /** No candidate was confident; the highest-scoring one was picked. */
  Hard = 'hard',
  /** The turn carried images, which excluded a cheaper image-blind model. */
  VisionRequired = 'vision_required',
  /** The model asked for a stronger model mid-task. */
  AgentEscalated = 'agent_escalated',
  /** Errors, a refusal, a retired model, or a usage limit forced a swap. */
  ModelUnavailable = 'model_unavailable',
  /** Allowed-models policy constrained or re-routed the pick. */
  OrgPolicy = 'org_policy',
  /** Classifier unavailable; the deterministic default was used. */
  Default = 'default',
}
