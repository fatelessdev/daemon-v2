/**
 * Coarse outcome classification for a finished Task subagent, shared by the
 * ledger status mapping, the Task status renderer, and the completion prompt
 * injected into the parent session.
 */
export enum TaskCompletionCategory {
  Cancelled = 'cancelled',
  Completed = 'completed',
  Failed = 'failed',
}

/**
 * Reason codes attached to capacity/lineage rejections. Stable identifiers for
 * control flow and metric labels; callers map them to localized user messages.
 */
export enum TaskInvocationRejectionReason {
  DepthLimit = 'task_depth_limit',
  ConcurrencyLimit = 'task_concurrency_limit',
  LineageTooDeep = 'task_lineage_too_deep',
  LineageCycle = 'task_lineage_cycle',
}

/** Unsupported scope for a subagent-initiated Task call. */
export enum NestedTaskScopeViolation {
  OverDepth = 'over_depth',
}

/**
 * How far a durable turn recovery may go to reach the evidence.
 *
 * The policy is the caller's, not the service's: a foreground fallback and a
 * non-blocking lookup must never cause remote work, while a blocking caller
 * that already owns an overall budget may spend part of it connecting.
 */
export enum TaskOutcomeRecoveryPolicy {
  /**
   * Local transcript, plus a remote machine that happens to be connected
   * already. Never creates a manager, connects, or wakes a computer.
   */
  PassiveRemote = 'passive_remote',
  /**
   * Local transcript, plus a remote read that may connect or wake the owning
   * computer inside the operation's single remaining budget.
   */
  ConnectRemote = 'connect_remote',
}

/**
 * Why a durable turn recovery produced no attributable report.
 *
 * Every value means "no evidence", never "the task is unknown", "the child
 * died", or "the turn succeeded". Callers keep the handle and whatever
 * terminal reason and output the ledger already holds.
 */
export enum TaskOutcomeRecoveryUnavailableReason {
  /** No eligible invocation matches the exact supplied handle. */
  InvocationNotFound = 'invocation_not_found',
  /** A resume replaced the generation between selection and application. */
  GenerationChanged = 'generation_changed',
  /** Missing, malformed, conflicting, mismatched, or unanchored evidence. */
  EvidenceMissing = 'evidence_missing',
  /** The owning machine is not reachable under the caller's policy. */
  RemoteUnreachable = 'remote_unreachable',
  /** The peer daemon does not implement the durable outcome read. */
  Unsupported = 'unsupported',
  /** The operation's single budget was spent before evidence was applied. */
  DeadlineExceeded = 'deadline_exceeded',
  /** The caller cancelled the operation. */
  Canceled = 'canceled',
  /** An auth, I/O, or protocol failure, whose own classification is kept. */
  ReadFailed = 'read_failed',
}

/** What one daemon's membership can say about a Task child missing from it. */
export enum TaskHostMembership {
  /** The membership came from the child's host, or that host is dead. */
  Authoritative = 'authoritative',
  /** A different local host recorded for the child is still alive. */
  ForeignHostAlive = 'foreign_host_alive',
  /** The host cannot be compared or probed, so only the lease applies. */
  Unknown = 'unknown',
}

/** Outcome of the generation- and deadline-fenced recovery write. */
export enum TaskInvocationRecoveryApplication {
  /** The evidence is now durable on the selected generation. */
  Applied = 'applied',
  /** The selected generation no longer owns the child turn. */
  GenerationChanged = 'generation_changed',
  /** The operation expired or was cancelled before the write committed. */
  Expired = 'expired',
  /** The selected invocation row is gone. */
  NotFound = 'not_found',
}
