/** Product surfaces whose workflows move to Prem together with the surface's data. */
export enum PremWorkflowSurface {
  /** Synthetic, data-free surface that exercises placement, handoff, and re-arming. */
  Smoke = 'smoke',
  /** The Signals Async sweep loop; its data is the Prem `signals` table. */
  SignalsAsync = 'signals-async',
  /** Profile Slack app setup, rename and delete; its data is Prem's profile app registry. */
  SlackProfileApps = 'slack-profile-apps',
}

/**
 * Where a workflow runs: the engine and application boundary, separate from
 * an external compute provider. A run reference names the runtime its run
 * lives on, so a run stays addressable after its organization's placement
 * changes.
 */
export enum WorkflowRuntime {
  BackendVercel = 'backend-vercel',
  PremVercel = 'prem-vercel',
  PrivatePostgres = 'private-postgres',
}

/** Workflows that can run on either hosted runtime; one entry each in `PREM_WORKFLOWS`. */
export enum PremWorkflowKey {
  SmokeRun = 'smoke.run',
  SmokeLoop = 'smoke.loop',
  SignalsAsyncLoop = 'signals-async.loop',
  SlackProfileAppSetup = 'slack-profile-apps.setup',
  SlackProfileAppRename = 'slack-profile-apps.rename',
  SlackProfileAppDelete = 'slack-profile-apps.delete',
}

/** The Workflow SDK's run statuses, so both systems report one vocabulary. */
export enum PremWorkflowRunStatus {
  Pending = 'pending',
  Running = 'running',
  Completed = 'completed',
  Failed = 'failed',
  Cancelled = 'cancelled',
}

/** Lifecycle of a long-lived loop record in Prem's `workflow_loops` table. */
export enum WorkflowLoopState {
  /** A loop owns the record's token on `runtime`. */
  Active = 'active',
  /** A new token is stamped and its loop is being started. */
  Replacing = 'replacing',
  /** The last arm failed; the reconciler re-arms it. */
  Error = 'error',
  /** Deliberately stopped; nothing re-arms it. */
  Stopped = 'stopped',
}

/** Answer to a loop's lease renewal, which it requests before each iteration. */
export enum WorkflowLoopLeaseOutcome {
  /** The run holds the lease and may do one iteration of work. */
  Ok = 'ok',
  /** The run it replaced may still be working; sleep until `until`, then renew again. */
  Wait = 'wait',
  /** Another run owns the record, or the loop stopped; exit without working. */
  Superseded = 'superseded',
}

/** Operations of the backend admin endpoint that exercises Prem workflow placement end to end. */
export enum AdminPremWorkflowSmokeAction {
  Start = 'start',
  Status = 'status',
  Cancel = 'cancel',
  StartLoop = 'startLoop',
  StopLoop = 'stopLoop',
  ReadLoop = 'readLoop',
}
