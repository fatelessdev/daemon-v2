/**
 * The execution location for an tool:
 * - Client: The tool is executed in the UI context (e.g. change the page).
 * - Server: The tool is executed server-side (e.g. a code search).
 * - Both: The tool can be executed in either environment depending on runtime logic.
 */
export enum ToolExecutionLocation {
  Client = 'client',
  Server = 'server',
  Both = 'both',
}

/**
 * Common status values for tool execution.
 * Used for tracking the progress and final outcome of an tool's execution.
 */
export enum ToolStatus {
  Pending = 'pending',
  Running = 'running',
  Completed = 'completed',
  Failed = 'failed',
}
export enum RiskLevel {
  LOW = 'low',
  MEDIUM = 'medium',
  HIGH = 'high',
}

/** What a shared copy's history holds, named in its marker's id. */
export enum SharedCopyMarkerKind {
  /** The source session's whole transcript. */
  History = 'history',
  /** A summary of the source session's earlier work, instead of its transcript. */
  Summary = 'summary',
}

/** What happened to a queued AskUser set once it stopped waiting. */
export enum QueuedAskUserResolution {
  Answered = 'answered',
  Dismissed = 'dismissed',
  /**
   * The agent asked the same questions again, explained differently, and
   * the newer call replaced the set. Only a receipt says so; the model
   * learns it from the newer call's result.
   */
  Superseded = 'superseded',
}
