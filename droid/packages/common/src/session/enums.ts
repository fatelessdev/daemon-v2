export enum SessionStatus {
  Online = 'online',
  Offline = 'offline',
}

export enum SessionPrivacyLevel {
  Private = 'private',
  Organization = 'organization',
}

export enum SessionNotificationPolicy {
  Default = 'default',
  Silent = 'silent',
}

/**
 * The kind of process that hosts a session on this machine. A refusal names
 * it so the user knows where the session runs.
 */
export enum SessionHostKind {
  /** A `droid daemon --remote-control`. */
  Service = 'service',
  /** The daemon Desktop starts for itself (`--listen ipc`). */
  Desktop = 'desktop',
  /** The TUI's own core, or a plain `droid daemon`. */
  Terminal = 'terminal',
  /** `droid exec`, or a stream-jsonrpc runner no daemon started. */
  Exec = 'exec',
  /** The core an editor reaches over ACP. */
  Editor = 'editor',
  /**
   * A host the reader cannot name: a kind a later version added, or one
   * whose record the reader could not read.
   */
  Unknown = 'unknown',
}

/** `metadata.mode` of the `ambient-mode` session tag. */
export enum SessionAmbientMode {
  Off = 'off',
}

/**
 * Enum representing the possible execution states of a Droid
 */
export enum DroidExecutionStatus {
  Idle = 'idle',
  Pending = 'pending',
  Running = 'running',
}

/** Where a workstream task stands, as stored in its `task.json`. */
export enum WorkstreamTaskStatus {
  Todo = 'todo',
  InProgress = 'in_progress',
  InReview = 'in_review',
  Done = 'done',
  Canceled = 'canceled',
}

/** Where an experiment of an autoresearch run stands. */
export enum WorkstreamExperimentStatus {
  Queued = 'queued',
  Running = 'running',
  Kept = 'kept',
  Discarded = 'discarded',
  /** The unchanged code the run measures every experiment against. */
  Baseline = 'baseline',
}

/** Which way an experiment's metric improves. */
export enum WorkstreamExperimentDirection {
  Min = 'min',
  Max = 'max',
}

/** What a running mission agent is blocked on until a human acts. */
export enum MissionAgentAttentionKind {
  Permission = 'permission',
  AskUser = 'ask-user',
}

/** Why an archived mission agent no longer runs; it takes no more messages. */
export enum MissionAgentArchive {
  /** Its computer was deleted, as idle cleanup reclaims one, which archives it. */
  ComputerDeleted = 'computer-deleted',
  /** Its session was archived while the machine it ran on remained. */
  ComputerKept = 'computer-kept',
}

export enum DroidType {
  CODE = 'code-droid',
  KNOWLEDGE = 'knowledge-droid',
  RELIABILITY = 'reliability-droid',
  PRODUCT = 'product-droid',
  TUTORIAL = 'tutorial-droid',
  AGENT_READINESS = 'agent-readiness-droid',
}

/**
 * @deprecated Use MachineType instead. This also should no longer be used as a session-level
 *             source of truth, as the connection is relative to the client using the session.
 */
export enum MachineConnectionType {
  Workspace = 'workspace',
  TUI = 'tui',
  Computer = 'computer',
  /**
   * @deprecated Legacy local-machine connection (the old Factory Bridge app),
   * removed in #8986. Retained only so persisted sessions that still carry this
   * value stay strongly typed; it maps to `MachineType.Local`. Never set on new
   * sessions.
   */
  Bridge = 'bridge',
  /**
   * @deprecated Legacy remote workspace connection, removed in #9525. Retained
   * only so persisted sessions that still carry this value stay strongly typed;
   * it maps to `MachineType.Ephemeral`. Never set on new sessions.
   */
  WorkspaceLegacy = 'workspace-legacy',
}

export enum BacklinkSource {
  LinearIssueAttachment = 'Linear - Issue Attachment',
  JiraRemoteIssueLink = 'Jira - Remote Issue Link',
  ReviewDroid = 'Review Droid',
  SlackThread = 'Slack Thread',
}

export enum DelegationSource {
  JiraDelegation = 'Jira Delegation',
  SlackThreadDelegation = 'Slack Thread Delegation',
  LinearAgentDelegation = 'Linear Agent Delegation',
  MicrosoftTeamsDelegation = 'Microsoft Teams Delegation',
  GoogleChatDelegation = 'Google Chat Delegation',
  IMessageDelegation = 'iMessage Delegation',
}

export enum DelegationStatus {
  // Durable cross-invocation marker that a delegated run has entered its
  // working phase. Used by external surfaces (e.g. Slack) to avoid re-posting
  // the preamble narration on every message when in-process state is lost
  // between serverless invocations.
  Working = 'working',
  Stopped = 'stopped',
}

export enum SessionCreatedLocation {
  LandingPageNewSession = 'Landing Page - New Session',
  LandingPageNewSessionFromRepo = 'Landing Page - New Session from Repo',
  LandingPageIssue = 'Landing Page - Issue',
  SidePanel = 'Side Panel',
  GeneratedFromWorkflowShortcut = 'Workflow - Landing Page Shortcut',
  GeneratedFromWorkflowPage = 'Workflow - Workflow Page',
  GeneratedFromThreadPage = 'Thread - Thread Page',
  LinearIssueAttachment = BacklinkSource.LinearIssueAttachment,
  JiraRemoteIssueLink = BacklinkSource.JiraRemoteIssueLink,
  ReviewDroid = BacklinkSource.ReviewDroid,
  CopySession = 'copy_session',
  SlackThread = BacklinkSource.SlackThread,
  JiraDelegation = DelegationSource.JiraDelegation,
  SlackThreadDelegation = DelegationSource.SlackThreadDelegation,
  LinearAgentDelegation = DelegationSource.LinearAgentDelegation,
  MicrosoftTeamsDelegation = DelegationSource.MicrosoftTeamsDelegation,
  GoogleChatDelegation = DelegationSource.GoogleChatDelegation,
  IMessageDelegation = DelegationSource.IMessageDelegation,
  AgentReadinessDelegation = 'Agent Readiness - Delegation',
  ReadinessRemediationDelegation = 'Readiness Remediation - Delegation',
  WikiDelegation = 'Wiki - Delegation',
  ComputerSetup = 'Computer Setup',
  DroidExecutionApi = 'Droid Execution API',
  Unknown = 'Unknown',
}
