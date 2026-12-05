/** The pointer shapes a full-screen surface asks for on hover (OSC 22). */
export enum PointerShape {
  Default = 'default',
  /** A click target: a hand. */
  Pointer = 'pointer',
  /** A vertical border that drags sideways. */
  ColumnResize = 'column-resize',
  /** A horizontal border that drags up and down. */
  RowResize = 'row-resize',
}

export enum ClientMode {
  TUI = 'tui',
  HEADLESS = 'headless',
}

/**
 * Directory names supported as local Factory and agent context surfaces.
 */
export enum AgentContextDirName {
  Factory = '.factory',
  FactoryDev = '.factory-dev',
  Agents = '.agents',
  Agent = '.agent',
}

/** Outcome of reading one guideline (AGENTS.md / design.md) candidate. */
export enum GuidelineReadStatus {
  Loaded = 'loaded',
  Missing = 'missing',
  Skipped = 'skipped',
}

/** The tag that wraps a guideline file's content in the prompt. */
export enum GuidelineTag {
  Coding = 'coding_guidelines',
  Design = 'design_guidelines',
  Review = 'review_guidelines',
}

/** Why an existing guideline (AGENTS.md / design.md) candidate was not loaded. */
export enum GuidelineSkipReason {
  SymlinkOutsideProject = 'symlink_outside_project',
  SymlinkNotMarkdown = 'symlink_not_markdown',
  OutsideDirectory = 'outside_directory',
  BrokenSymlink = 'broken_symlink',
  NotRegularFile = 'not_regular_file',
}

/** How far the discovery of repositories below a session folder got. */
export enum NestedRepositoryDiscoveryStatus {
  /** The session folder is a repository, so nothing below it is scanned. */
  NotApplicable = 'not_applicable',
  Complete = 'complete',
  /** The wait lapsed; what discovery finds later registers when it finishes. */
  DeadlineExceeded = 'deadline_exceeded',
}

/** Which session path a disk entry in the environment block measures. */
export enum SessionPathRole {
  WorkingDirectory = 'working_directory',
  Temp = 'temp',
  Home = 'home',
}

/** Which instruction surface a guideline file belongs to. */
export enum GuidelineSurface {
  Project = 'project',
  Personal = 'personal',
}

/**
 * Error types for mission file loading
 */
export enum MissionFileErrorType {
  /** Mission doesn't exist yet (directory not found) - expected for new sessions */
  NotFound = 'not_found',
  /** File exists but is not valid JSON - corrupted file */
  ParseError = 'parse_error',
  /** File is not readable (permission denied) */
  PermissionError = 'permission_error',
  /** Unknown error reading file */
  ReadError = 'read_error',
}

/** Where the file named by an open-file reminder is open. */
export enum OpenFileReminderSource {
  Ide = 'ide',
  App = 'app',
}

export enum IdeType {
  VSCODE = 'vscode',
  CURSOR = 'cursor',
  WINDSURF = 'windsurf',
}

export enum SoundFocusMode {
  ALWAYS = 'always',
  FOCUSED = 'focused',
  UNFOCUSED = 'unfocused',
}

export enum SupportedTerminal {
  Tmux = 'tmux',
  Vscode = 'vscode',
  Cursor = 'cursor',
  Windsurf = 'windsurf',
  WindowsTerminal = 'windows-terminal',
  Warp = 'warp',
  WezTerm = 'wezterm',
  Iterm2 = 'iterm2',
  MacosTerminal = 'macos-terminal',
  Powershell = 'powershell',
}

export enum TerminalDisconnectReason {
  Sighup = 'sighup',
  StdinEnd = 'stdin_end',
  StdinClose = 'stdin_close',
  StdinError = 'stdin_error',
  StdoutError = 'stdout_error',
  StderrError = 'stderr_error',
  TtyPoll = 'tty_poll',
}

export enum ShutdownReason {
  Clear = 'clear',
  Logout = 'logout',
  PromptInputExit = 'prompt_input_exit',
  Other = 'other',
}

/** What asked the process to exit; the exit clock starts at the first one. */
export enum ShutdownTrigger {
  CtrlC = 'ctrl-c',
  QuitCommand = 'quit-command',
  TerminalDisconnect = 'terminal-disconnect',
  Signal = 'signal',
  /** A process host's owner went away, so the worker exits with it. */
  OwnerLoss = 'owner-loss',
  Other = 'other',
}

/**
 * The stages of a handed-off exit, in order. Every wait inside a stage ends
 * at that stage's checkpoint, so a slow party (a daemon that never acks, a
 * child that ignores SIGTERM) costs its stage budget, never the exit.
 */
export enum ExitStage {
  /**
   * Ends at the trigger: work that only finishes what the exit hands its
   * courier anyway, such as killing a cancelled command's process tree.
   */
  Trigger = 'trigger',
  /** The owner's steps, while Ink unmounts: interrupts, kills, mission pause. */
  OwnerSteps = 'owner-steps',
  /** Shutdown hooks, MCP and local cleanup. */
  Teardown = 'teardown',
  /** Telemetry closed and diverted into the exit spool; terminal quarantine. */
  Handoff = 'handoff',
  /**
   * An agent turn the exit cancelled records that cancellation. Only an exit
   * that stopped a turn hosted in the exiting process waits into this stage.
   */
  TurnCancellation = 'turn-cancellation',
}

/** Bounded phases of coordinated shutdown; the final export is not traced. */
export enum ShutdownPhase {
  // The owner's steps, from the exit trigger until they end.
  ExitCleanup = 'exit-cleanup',
  InkUnmount = 'ink-unmount',
  TuiTeardown = 'tui-teardown',
  ExitRequest = 'exit-request',
  CollaboratorsLoad = 'load-shutdown-collaborators',
  Hooks = 'hooks',
  McpCleanup = 'mcp-cleanup',
  AgentBrowserCleanup = 'cleanup-agent-browser-daemons',
  OldFilesCleanup = 'cleanup-old-files',
  AgentTurnClose = 'close-agent-turn-spans',
  StartupClose = 'close-startup-root-span',
  ProductMetricsFlush = 'product-metrics-force-flush',
  ProductMetricsShutdown = 'product-metrics-shutdown',
  CustomerTelemetryFlush = 'customer-telemetry-force-flush',
  CustomerTelemetryShutdown = 'customer-telemetry-shutdown',
  GenAiMetricsReset = 'genai-metrics-reset',
  FactoryTracesDrain = 'otel-traces-force-flush',
  CliTelemetryFlush = 'cli-telemetry-force-flush',
  SentryFlush = 'sentry-flush',
}

export enum ShutdownOutcome {
  Success = 'success',
  Error = 'error',
  Timeout = 'timeout',
}

export enum ShutdownSignal {
  SIGINT = 'SIGINT',
  SIGTERM = 'SIGTERM',
  SIGHUP = 'SIGHUP',
  SIGBREAK = 'SIGBREAK',
}

/**
 * Confidence level that the current process is running in a corporate /
 * IT-managed environment. Used by error-remediation UIs to decide whether
 * to suggest contacting IT vs self-service troubleshooting.
 */
export enum ManagedEnvironmentConfidence {
  /**
   * Strong signal(s) indicate this is a corporate/IT-managed machine or
   * an enterprise Factory org. Safe to suggest "contact your IT team".
   */
  Likely = 'likely',

  /**
   * No strong signals — could be corporate, could be personal.
   * Callers should avoid making assumptions either way.
   */
  Unknown = 'unknown',
}

/**
 * Kinds of on-disk mission artifact recognised by the mission-artifact
 * write guard. Any `.json` file under `{missionsDir}/<missionId>/` whose
 * basename or `handoffs/` subdir matches one of these kinds is validated
 * against the canonical mission artifact schema before the
 * Create/Edit/ApplyPatch tools persist the write.
 */
export enum MissionArtifactKind {
  Features = 'features',
  State = 'state',
  RuntimeCustomModels = 'runtime-custom-models',
  WorkerHandoff = 'worker-handoff',
}

/** Why `executeRipgrep` could not return results. */
export enum RipgrepFailure {
  /** The binary is missing or its initialization retries are exhausted. */
  Unavailable = 'unavailable',
  /** The fixed timeout killed ripgrep. */
  TimedOut = 'timed-out',
  /** Killed by an external signal. */
  Signaled = 'signaled',
  /** Exit 2 with no results; ripgrep explained why on stderr. */
  ReportedErrors = 'reported-errors',
  /** Output hit maxBuffer before any complete result. */
  OutputOverflow = 'output-overflow',
  /** An exit code above 2. */
  Exited = 'exited',
}

/** How ripgrep frames its stdout records; `executeRipgrep` adds the flags. */
export enum RipgrepOutput {
  /** `--json`: one JSON record per LF-terminated line. */
  Json = 'json',
  /**
   * `--null --path-separator /`: NUL-terminated paths, since a path can
   * itself contain LF, with `/` between directories on every platform.
   */
  Paths = 'paths',
}

/**
 * Packaged CLI dependency kinds that can be resolved from a user-provided
 * node_modules directory or per-dep override env var.
 */
export enum NpmDepKind {
  Ripgrep = 'ripgrep',
  AgentBrowser = 'agent-browser',
  Keytar = 'keytar',
}

/**
 * What the owner's `ensure*` would do with the on-disk copy of a bundled
 * binary, as its read-only `inspect*` sees it.
 */
export enum BundledBinaryState {
  /** Used as it is. */
  Current = 'current',
  /** An older build's copy, replaced with this build's before use. */
  Stale = 'stale',
  /**
   * At a path named by this build's digest but with other bytes, or not a
   * regular file; replaced before use and never run as it is.
   */
  Modified = 'modified',
  /** Extracted before first use. */
  Missing = 'missing',
  /** Extracted once, then deleted; extracted again before next use. */
  Removed = 'removed',
  /** A user-configured path is used instead of the bundled copy. */
  Override = 'override',
  /** A user-configured path is ignored because it is not a usable file. */
  OverrideIgnored = 'override-ignored',
  /** This build has no copy for this platform. */
  NotBundled = 'not-bundled',
}

/**
 * Why `resolveIncrementalRendering` enabled or disabled Ink incremental
 * rendering. Emitted as a metric label so dashboards can distinguish the
 * supported renderer from its safety fallbacks.
 */
export enum IncrementalRenderingReason {
  DisabledOverride = 'disabled-override',
  Windows = 'windows',
  FeatureFlagOn = 'feature-flag-on',
  FeatureFlagOff = 'feature-flag-off',
}

export enum TranscriptHistoryDirection {
  Older = 'older',
  Newer = 'newer',
}

/** How far one transcript history step moves the viewport. */
export enum TranscriptHistoryStepUnit {
  /** One viewport of rows. */
  Page = 'page',
  /** To the next user message in the step's direction. */
  UserTurn = 'user-turn',
}

/** How the TUI applies a transcript history window transition. */
export enum TranscriptHistoryEffect {
  None = 'none',
  /** Render the new position in place. */
  Moved = 'moved',
  /** The step resumes once `fetch` (or the in-flight prefetch) lands. */
  Wait = 'wait',
  /** Return to live chat. */
  Exit = 'exit',
}

/** A `state` value of the OSC 7501 Program Status Protocol. */
export enum ProgramStatusState {
  Idle = 'idle',
  Working = 'working',
  Blocked = 'blocked',
  Done = 'done',
  Error = 'error',
  /** Not a state: removes the record from the terminal. */
  Clear = 'clear',
}

/** What a `blocked` OSC 7501 record waits for. */
export enum ProgramStatusBlockedKind {
  Permission = 'permission',
  Question = 'question',
}

/** Result of one Windows family sweep (`sweepWindowsProcessFamily`). */
export enum WindowsFamilySweepOutcome {
  /** Every targeted process is verified gone, including when none was. */
  Verified = 'verified',
  /** A targeted process was still alive after the bounded wait. */
  Survivors = 'survivors',
  /** The sweep could not run or could not read the process table. */
  InspectionFailed = 'inspection-failed',
}

/** Origin supplied inline by an explicit model-default mutation. */
export enum SettingsModelChangeOrigin {
  ModelPicker = 'model-picker',
  DefaultSettings = 'default-settings',
  ModelCycle = 'model-cycle',
  ExecRestore = 'exec-restore',
}
export enum CloudPreferencesStartup {
  NotStarted = 'not-started',
  Pending = 'pending',
  Settled = 'settled',
  DeadlineExceeded = 'deadline-exceeded',
  Failed = 'failed',
}

/** Where the shared delivery of store notifications stands (changeSignal.ts). */
export enum DeliveryPhase {
  Idle = 'idle',
  /** Due on the next microtask, or sooner on a redraw. */
  Queued = 'queued',
  /** Listeners kept notifying, so the rest waits for a later task. */
  Deferred = 'deferred',
}

/**
 * Names `/context` gives parts that have none of their own. They cross the
 * wire in English, and the map translates them by value.
 */
export enum ContextPartName {
  DeferredTools = 'Deferred tools listing',
  CompactionSummary = 'Compaction summary',
  EarlierCompactionSummary = 'Earlier compaction summary',
  RedactedThinking = 'Redacted thinking',
  OrphanResult = 'Result without its call',
  OrphanTool = 'Other',
  PersonalInstructions = 'Personal instructions',
}

/** What one run of an ANSI string is: visible text or one escape sequence. */
export enum AnsiRunKind {
  Visible = 'visible',
  Sgr = 'sgr',
  Escape = 'escape',
  Unterminated = 'unterminated',
}

/** Why the terminal can't report the mouse. */
export enum MouseReportingBlock {
  /** FACTORY_DISABLE_MOUSE. */
  EnvOptOut = 'env_opt_out',
  /** TERM=dumb, such as an Emacs shell buffer. */
  DumbTerminal = 'dumb_terminal',
  GnuScreen = 'gnu_screen',
  /** Native Windows outside Windows Terminal and VS Code. */
  WindowsHost = 'windows_host',
}

/** Where a copied selection went, for the notice that says so. */
export enum SelectionCopyKind {
  /** A clipboard tool on this machine took it. */
  Copied = 'copied',
  /** Handed to the terminal (OSC 52) or tmux, which may still drop it. */
  SentToTerminal = 'sent-to-terminal',
  /** The terminal drops OSC 52, so only its bypass key can copy. */
  TerminalDrops = 'terminal-drops',
  /** Browser VS Code's terminal can't reach the user's clipboard. */
  BrowserVscode = 'browser-vscode',
  Failed = 'failed',
}

/** How a Concise tool row colors one of its segments. */
export enum ToolRowTone {
  /** The verb or tool name a row leads with. */
  Action = 'action',
  /** A Script block's `//` text, which heads a step row. */
  Title = 'title',
  Text = 'text',
  Muted = 'muted',
  Added = 'added',
  Removed = 'removed',
  Error = 'error',
  Warning = 'warning',
}

/** An outcome a Concise count names that no shared call state does. */
export enum ToolCallOutcome {
  /** Refused before it ran, with a reason of its own: no failure. */
  Rejected = 'rejected',
  /** Cut off by a hook's stop, before or while it ran: no failure. */
  HookStopped = 'hookStopped',
}

/** The gutter of a Concise step row that draws lines under its header. */
export enum ScriptLaneGlyph {
  /** Before the header. */
  Open = '╭',
  /** Beside a listed call that is not the last line. */
  Call = '┃',
  /** Beside the last line. */
  Close = '╰',
}

/** The two levels of the Ctrl+O transcript view. */
export enum TranscriptViewLevel {
  /** As the Expanded chat draws the turns. */
  Expanded = 'expanded',
  /** Every call with its full output, thinking included. */
  Detailed = 'detailed',
}

/** What a key did to the Ctrl+O view, for telemetry. */
export enum TranscriptViewAction {
  Open = 'open',
  SwitchLevel = 'switch_level',
  Close = 'close',
}

/** The key that changed the Ctrl+O view, for telemetry. */
export enum TranscriptViewTrigger {
  CtrlO = 'ctrl_o',
  Tab = 'tab',
  Esc = 'esc',
}

/** Classes of Concise rows that can still fold into one another. */
export enum ToolSummaryMergeClass {
  Explore = 'explore',
  Edit = 'edit',
  Command = 'command',
  Task = 'task',
  TaskCheck = 'task-check',
  /** A Minimal run: every call until the next message. */
  Run = 'run',
}

/** The clauses of a Minimal line, in the order they print. */
export enum ToolRunClauseKind {
  Exploration = 'exploration',
  SubagentGroup = 'subagent-group',
  Subagent = 'subagent',
  TaskCheck = 'task-check',
  Edit = 'edit',
  Create = 'create',
  Command = 'command',
  Fetch = 'fetch',
  Other = 'other',
}

/** How a Minimal clause reads; one whose calls all wait on a review is unrun. */
export enum ToolRunClauseTense {
  Past = 'past',
  Present = 'present',
  Unrun = 'unrun',
}

export enum ModelRefusalReason {
  Unknown = 'unknown',
  PolicyBlocked = 'policy_blocked',
}

/** Why a new session cannot load an entry of `preloadToolIds`. */
export enum PreloadToolIdsRefusal {
  /** Not `mcp:<server>/<tool>`. */
  Malformed = 'malformed',
  /**
   * Its server has no live tool list by the create's deadline: it is still
   * connecting, failed, or is not configured.
   */
  Unlisted = 'unlisted',
  /** Its server listed no such tool. */
  Unknown = 'unknown',
  /**
   * The session does not offer it to its model: its restrict or disabled
   * list removes it, or a connected connector covers it.
   */
  Removed = 'removed',
}
