/**
 * A strict SDK start's org-policy ask, from its model check to its create:
 * `Asked` when the check's ask ran a load; `Owed` when the check skipped the
 * ask (a start naming no model, moving to another folder, or adopting a
 * transcript, whose load decides instead) or its ask ran no load, and the
 * create asks.
 */
export enum OrgPolicyAsk {
  Asked = 'asked',
  Owed = 'owed',
}

export enum VSCodeExtensionStatus {
  CHECKING = 'checking',
  INSTALLED = 'installed',
  NOT_INSTALLED = 'not-installed',
  INSTALLING = 'installing',
  UNAVAILABLE = 'unavailable',
  SHOULD_PROMPT = 'should-prompt',
  SKIP = 'skip',
}

export enum VSCodeExtensionPromptState {
  PROMPT = 'prompt',
  INSTALLING = 'installing',
  COMPLETED = 'completed',
  ERROR = 'error',
}

export enum PrProvider {
  GitHub = 'github',
  GitLab = 'gitlab',
}

export enum PrStatus {
  Idle = 'idle',
  Loading = 'loading',
  Found = 'found',
  NotFound = 'not-found',
  /**
   * The provider CLI could not answer — unauthenticated, offline, or rejecting
   * the command. Distinct from {@link PrStatus.NotFound} so a broken lookup is
   * not reported to the user as a confirmed absence of a PR.
   */
  Error = 'error',
}

export enum TokenLimitAction {
  DroidCore = 'droidCore',
  ExtraUsage = 'extraUsage',
  OpenBilling = 'openBilling',
  Cancel = 'cancel',
}

export enum StatusLineFailureReason {
  /** Killed at COMMAND_TIMEOUT_MS before producing output. */
  Timeout = 'timeout',
  /** Exited non-zero. */
  ExitCode = 'exitCode',
  /** Exited zero but wrote nothing to stdout. */
  EmptyOutput = 'emptyOutput',
  /** Could not be spawned at all (missing shell, ENOENT). */
  SpawnError = 'spawnError',
}

/** Who a message in the Execute risk transcript came from. */
export enum ExecuteRiskMessageSource {
  User = 'user',
  Agent = 'agent',
  ToolResult = 'tool result',
  /** Stands in for messages left out to fit the request. */
  Omitted = 'omitted',
  HookOutput = 'hook output',
}

/** Why an independent risk classifier returned no label. */
export enum RiskClassificationFailureStage {
  SubjectExtraction = 'subject-extraction',
  Request = 'request',
  /** The request would exceed the classifier's input limit. */
  TooLarge = 'too-large',
  Timeout = 'timeout',
  HttpError = 'http-error',
  BadResponse = 'bad-response',
}

/**
 * Result of terminating a registration's recorded descendants. `None` means
 * there was no eligible recorded target, not proof that no process survived.
 */
export enum OwnedFamilyReapOutcome {
  None = 'none',
  Terminated = 'terminated',
  Survivors = 'survivors',
  InspectionFailed = 'inspection-failed',
}

/** The `kind` label of a family cleanup's survivor count. */
export enum FamilyCleanupSurvivorKind {
  /** Processes the cleanup signalled that still run with the same identity. */
  Targeted = 'targeted',
  /**
   * Descendants that had left the cleanup's reach (a POSIX terminal's
   * process group) and still run. Never signalled; a lower bound.
   */
  Escaped = 'escaped',
}

/**
 * Lifecycle of a completion wake promised to a session: `Running` until the
 * process exits, `Exited` while its completion turn is prepared and handed
 * to session-turn delivery, then `Queued` once the session's turn queue
 * admitted that turn and it only waits for the turn to run.
 */
export enum OwedCompletionWakeState {
  Running = 'running',
  Exited = 'exited',
  Queued = 'queued',
}

/**
 * What brought a session its one still-running reminder about an owed
 * command: a reminder interval without activity, its keep-alive budget
 * running out while active, or a held turn reaching a reminder interval
 * after it tried to end, whatever the command did.
 */
export enum OwedCompletionReminderCause {
  Quiet = 'quiet',
  Budget = 'budget',
  HeldTurn = 'held_turn',
}

/** Why a session transcript append wrote nothing. */
export enum SessionAppendDropReason {
  /** The transcript is frozen, so every later write is dropped by design. */
  TranscriptFrozen = 'transcript_frozen',
  /** The transcript already holds this id with the same content and parent. */
  AlreadyPersisted = 'already_persisted',
  /** No transcript holds the session, so there is nothing to append to. */
  NoTranscript = 'no_transcript',
}

export enum ProcessExitReason {
  /** Detected by the poller: the process exited on its own. */
  Exited = 'exited',
  /** killProcess confirmed it terminated the process. */
  Killed = 'killed',
}

/** What ended a background Execute, as its completion turn names it. */
export enum BackgroundExecuteStoppedBy {
  /** The command ended on its own, or something outside droid ended it. */
  Process = 'process',
  /** The user stopped it. */
  User = 'user',
  /**
   * No cause was recorded: the command was running when Droid stopped to
   * restart on an update.
   */
  UnknownAtUpdateStop = 'unknown',
}

/**
 * Where a tracked background command stands with an update of Droid that
 * stops it, as the command's row in the store records it.
 */
export enum UpdateStop {
  /** If an update stops the command, its session is owed the completion. */
  OwesCompletion = 'owes_completion',
  /** A daemon exiting for an update is stopping the process that owns it. */
  Underway = 'underway',
}

/** Validity of a coordinated process-memory observation. */
export enum ProcessMemoryOutcome {
  Complete = 'complete',
  Partial = 'partial',
  Unavailable = 'unavailable',
  Timeout = 'timeout',
  SessionChanged = 'session_changed',
  Skipped = 'skipped',
}

/**
 * Who started a process the CLI owns. Recorded on the existing ownership
 * record, never derived from the executable, so it stays a bounded telemetry
 * dimension.
 */
export enum ProcessSource {
  /** A foreground Execute command (terminal or legacy shell executor). */
  Execute = 'execute',
  /** A fire-and-forget Execute command. */
  BackgroundExecute = 'background_execute',
  Hook = 'hook',
  /** A stdio MCP server. */
  Mcp = 'mcp',
  /** A droid process hosting an agent: a subprocess-mode host or a Task child. */
  AgentSubprocess = 'agent_subprocess',
  /** A Script tool worker. */
  ScriptWorker = 'script_worker',
  Other = 'other',
}

/**
 * Measurement-only owners for a process-tree sample, used where no live
 * record in this process proves which `ProcessSource` started a process.
 */
export enum ProcessOwnershipGap {
  /**
   * Below an agent subprocess. Its own tracker lives in that process, so the
   * daemon cannot tell which tool started it.
   */
  AgentSubprocessDescendant = 'agent_subprocess_descendant',
  /** In the tree but under no live ownership record. */
  Unattributed = 'unattributed',
}

/**
 * Bounded class of a process's executable. The executable name is reduced to
 * this at parse time and never kept, logged, or emitted.
 */
export enum ProcessProgramKind {
  Shell = 'shell',
  /** Windows console host attached to a console program. */
  ConsoleHost = 'console_host',
  Node = 'node',
  Bun = 'bun',
  Droid = 'droid',
  Python = 'python',
  Git = 'git',
  Ripgrep = 'ripgrep',
  Other = 'other',
  /** The probe reported no executable name. */
  Unknown = 'unknown',
}

/** What started an owned-family cleanup; the `context` of its metrics. */
export enum ProcessCleanupTrigger {
  /** A tool's processes were cancelled (`killToolProcesses`). */
  ToolCancel = 'tool_cancel',
  /** An agent scope closed and disposed its tracker. */
  SessionClose = 'session_close',
  /** The CLI process is shutting down. */
  ProcessExit = 'process_exit',
  /** The registering owner reaped its family itself. */
  OwnerReap = 'owner_reap',
  /** The registering owner killed its root through the registration. */
  OwnerKill = 'owner_kill',
  /** A terminal was explicitly killed. */
  TerminalKill = 'terminal_kill',
  /** A terminal was released after its command finished or was cancelled. */
  TerminalRelease = 'terminal_release',
}
/** A kind of cloud sync write; each non-message kind is one state lane. */
export enum CloudSyncOperation {
  SessionCreate = 'session-create',
  DroidStatus = 'droid-status',
  Title = 'title',
  Settings = 'settings',
  MissionMetadata = 'mission-metadata',
  Artifacts = 'artifacts',
  Message = 'message',
  MessageReplay = 'message-replay',
  PrAutofixSubscription = 'pr-autofix-subscription',
  PullRequestLinks = 'pull-request-links',
}

/**
 * What a courier did with a handed-off state write a refusal found still
 * its process's: resent it once, against the version the refusal reported,
 * then, refused again, handed it on unsent to the next courier.
 */
export enum CloudSyncRefusal {
  Resent = 'resent',
  HandedOn = 'handed_on',
}

/**
 * How the startup join on the cloud session-defaults pull settled. `Settled`
 * means the server answered the pull, or nothing was owed (cloud sync off or
 * never started); it says nothing about what the attempt did afterwards.
 * `Failed` means the attempt ended before that answer: the pull was
 * unavailable or rejected by auth, or the operation threw. The pull itself
 * keeps running after `TimedOut`; only the bounded join gave up, and a later
 * join reads the terminal result once the owner reports it. A verdict from
 * an attempt whose pull the server never answered (`Failed`, or `Settled`
 * from a disabled gate) is provisional: the owner's next finished attempt
 * replaces it, and a join reads it as `Failed` while an attempt is in
 * flight. A verdict from an answered pull is final, even when that
 * attempt's push or post-pull refresh then failed.
 */
export enum CloudSessionDefaultsSettlement {
  Settled = 'settled',
  TimedOut = 'timed_out',
  Failed = 'failed',
}

/** Which hooks run; only the effective scope reports organization-only. */
export enum HookAvailability {
  Enabled = 'enabled',
  Disabled = 'disabled',
  OrganizationOnly = 'organization-only',
}

/**
 * Whose settings configure a hook: an organization level's, or any other
 * level's. The hook policy switches each side on its own.
 */
export enum HookSide {
  Org = 'org',
  Member = 'member',
}

/** Why an automatic session title response failed validation. */
export enum SessionTitleRejectionReason {
  Empty = 'empty',
  TooLong = 'too_long',
  TooManyWords = 'too_many_words',
  Placeholder = 'placeholder',
  AssistantIntro = 'assistant_intro',
  Truncated = 'truncated',
  Refusal = 'refusal',
  CodeBlock = 'code_block',
}
