/** A tool whose sessions the external import reads. */
export enum ExternalImportSource {
  ClaudeCode = 'claude-code',
  Codex = 'codex',
  Cursor = 'cursor',
}

/** What kind of conversation a source session is, as its adapter classifies it. */
export enum ExternalImportSessionClass {
  User = 'user',
  Automated = 'automated',
  Subagent = 'subagent',
  Internal = 'internal',
  /** A copy the source tool itself made of another tool's conversation. */
  ImportedFromOtherTool = 'imported_from_other_tool',
  UnknownClient = 'unknown_client',
}

/** What a run would do with a listed session, before it runs. */
export enum ExternalImportPreState {
  New = 'new',
  UpdateAvailable = 'update_available',
  UpToDate = 'up_to_date',
  ChangedInFactory = 'changed_in_factory',
  OpenInFactory = 'open_in_factory',
  SourceRewritten = 'source_rewritten',
  RemovedByUser = 'removed_by_user',
  CannotImport = 'cannot_import',
}

/**
 * The state of one import run. `completed`, `cancelled`, `failed` and
 * `interrupted` are final; a state added later is never final, and an
 * older importer leaves a run in such a state as it is.
 */
export enum ExternalImportJobState {
  Queued = 'queued',
  ApplyingSetup = 'applying_setup',
  ImportingSessions = 'importing_sessions',
  Finishing = 'finishing',
  Cancelling = 'cancelling',
  Completed = 'completed',
  Cancelled = 'cancelled',
  Failed = 'failed',
  Interrupted = 'interrupted',
}

/** The state of one source within an import run. */
export enum ExternalImportSourceState {
  Pending = 'pending',
  Running = 'running',
  Done = 'done',
  NotSelected = 'not_selected',
  Unavailable = 'unavailable',
}

/** Whether a source can be read on this computer. */
export enum ExternalImportSourceAvailability {
  Available = 'available',
  Unavailable = 'unavailable',
}

/** How a source folder was found. */
export enum ExternalImportRootKind {
  Default = 'default',
  /** Named by the source tool's own environment variable. */
  Env = 'env',
  /** Added by the user for one discovery. */
  Extra = 'extra',
  /** The development and test override; never honoured in a release build. */
  TestOverride = 'test_override',
  /**
   * Derived by the library from another file it read, such as the repository
   * of a hook or a script a hook names in full. Never listed on a source card.
   */
  Derived = 'derived',
}

/** What one result of a run is about. */
export enum ExternalImportItemKind {
  Session = 'session',
}

/** What happened to one item of a run. */
export enum ExternalImportItemState {
  Imported = 'imported',
  Updated = 'updated',
  Skipped = 'skipped',
  Failed = 'failed',
}

/** The step an item was in, reported with a failure and as the current step. */
export enum ExternalImportItemStage {
  Reading = 'reading',
  Converting = 'converting',
  Validating = 'validating',
  Writing = 'writing',
  Indexing = 'indexing',
  /** Sending the session's cloud record. */
  Registering = 'registering',
}

/** Which process runs an import, as seen by the process that answers. */
export enum ExternalImportRunner {
  ThisDaemon = 'this_daemon',
  /** Another daemon or a terminal `droid import`; only its files are read. */
  OtherProcess = 'other_process',
}

/**
 * How much of a source session an import keeps. Open on the wire: a client
 * shows no label for a value it does not know.
 */
export enum ExternalImportFidelity {
  Full = 'full',
  /** Read from a store with no tool output and no exact times. */
  TranscriptOnly = 'transcript_only',
}

/** A note on a listed session about a related one. */
export enum ExternalImportHintKind {
  PossibleContinuation = 'possible_continuation',
  ProbablyContinuedFromClaudeCode = 'probably_continued_from_claude_code',
}

/** Which items of an earlier run a retry selects. */
export enum ExternalImportRetryItems {
  /** Items that have no result: the run was interrupted or cancelled first. */
  Unfinished = 'unfinished',
  Failed = 'failed',
}

/** What a remove request deletes. */
export enum ExternalImportRemoveScope {
  /** Every session the run wrote that is unchanged in Factory. */
  All = 'all',
}

/** Why the daemon refused an external import request, sent as `data.reason`. */
export enum ExternalImportRequestErrorCode {
  /** The `external_import` gate is off. */
  Forbidden = 'forbidden',
  PlanExpired = 'plan_expired',
  UnknownImport = 'unknown_import',
  AnotherImportRunning = 'another_import_running',
  OverRunLimit = 'over_run_limit',
  NotSignedIn = 'not_signed_in',
  IdentityUnavailable = 'identity_unavailable',
  StateUnwritable = 'state_unwritable',
  /** The organisation switched off local computers (`localComputersEnabled: false`). */
  LocalComputersDisabled = 'local_computers_disabled',
  /**
   * The organisation's policy could not be read (a failed load with no saved
   * copy, or a rejected credential), so local computers are not allowed until
   * it can be. A later request may succeed.
   */
  OrgPolicyUnverified = 'org_policy_unverified',
}

/**
 * Every reason an import gives: why a job failed, why a source is
 * unavailable, why candidates were not included, and why an item was skipped
 * or failed. `unknown` is the client's fallback and is never sent.
 */
export enum ExternalImportReasonCode {
  FeatureUnavailable = 'feature_unavailable',
  NotSignedIn = 'not_signed_in',
  IdentityUnavailable = 'identity_unavailable',
  AnotherImportRunning = 'another_import_running',
  StateUnwritable = 'state_unwritable',
  DiskFull = 'disk_full',
  OrganizationChanged = 'organization_changed',
  InternalError = 'internal_error',
  PlanExpired = 'plan_expired',
  UnknownImport = 'unknown_import',
  OverRunLimit = 'over_run_limit',
  NotFound = 'not_found',
  PermissionDenied = 'permission_denied',
  UnsupportedVersion = 'unsupported_version',
  Unreadable = 'unreadable',
  OutsideRoot = 'outside_root',
  LinkRefused = 'link_refused',
  CodexImportListUnreadable = 'codex_import_list_unreadable',
  SshMirrorNotRead = 'ssh_mirror_not_read',
  NotSelected = 'not_selected',
  OutsideTimeWindow = 'outside_time_window',
  Subagent = 'subagent',
  AutomatedRun = 'automated_run',
  InternalHelper = 'internal_helper',
  Empty = 'empty',
  UpToDate = 'up_to_date',
  RemovedByUser = 'removed_by_user',
  DuplicateOfOtherSource = 'duplicate_of_other_source',
  SupersededCopy = 'superseded_copy',
  SourceBusy = 'source_busy',
  /** A re-run: the pair changed after the import; Remove: only its header or sidecar did. */
  ChangedInFactory = 'changed_in_factory',
  /** A re-run left a session the daemon has loaded as it was. */
  OpenInFactory = 'open_in_factory',
  /** Remove kept a session that is open, or that the host cannot tell is closed. */
  SessionOpen = 'session_open',
  /** Remove kept a session whose transcript gained or lost rows after the import. */
  ContinuedAfterImport = 'continued_after_import',
  HistoryLostInSource = 'history_lost_in_source',
  DivergedInSource = 'diverged_in_source',
  LegacyFormat = 'legacy_format',
  NotASession = 'not_a_session',
  IdConflict = 'id_conflict',
  UnknownFormat = 'unknown_format',
  SourceFileDamaged = 'source_file_damaged',
  MessagesMissing = 'messages_missing',
  TooLarge = 'too_large',
  SourceChangedDuringRead = 'source_changed_during_read',
  TimedOut = 'timed_out',
  ValidationFailed = 'validation_failed',
  TargetExists = 'target_exists',
  WriteFailed = 'write_failed',
  Cancelled = 'cancelled',
  Interrupted = 'interrupted',
  ChangedSinceReview = 'changed_since_review',
  AlreadyNative = 'already_native',
  ConflictExists = 'conflict_exists',
  PolicyBlocked = 'policy_blocked',
  UnsupportedItem = 'unsupported_item',
  NotExact = 'not_exact',
  CannotCheck = 'cannot_check',
  UnsupportedOnPlatform = 'unsupported_on_platform',
  PreflightFailed = 'preflight_failed',
  HooksFileInvalid = 'hooks_file_invalid',
  AlreadyPresent = 'already_present',
  InstallFailed = 'install_failed',
  NetworkUnavailable = 'network_unavailable',
  ContainsExecutableMarkers = 'contains_executable_markers',
  Unknown = 'unknown',
}

/** A mark on an imported session. Open on the wire. */
export enum ExternalImportSessionFlag {
  InProgressAtImport = 'in_progress_at_import',
  Partial = 'partial',
  Archived = 'archived',
  Remote = 'remote',
  FolderMissing = 'folder_missing',
  FolderGuessed = 'folder_guessed',
  SyntheticTimes = 'synthetic_times',
  CloudRecordPending = 'cloud_record_pending',
  /** Remove deleted the session this result names. */
  Removed = 'removed',
}

/**
 * A group of sessions that starts off and is switched on whole. A session is
 * in at most one: the first of these that fits it, in this order.
 */
export enum ExternalImportSessionGroup {
  /** Flag `archived`. */
  Archived = 'archived',
  /** A Claude Code session with flag `remote`: it ran on another computer over SSH. */
  SshMirror = 'ssh_mirror',
  /** Class `automated`. */
  Automated = 'automated',
  /** Class `subagent`: of those, only Cursor's probable helpers can be ticked. */
  Helper = 'helper',
}

/** A mark on an imported setup item. Open on the wire. */
export enum ExternalImportSetupFlag {
  NeedsSignIn = 'needs_sign_in',
  NeedsCredentials = 'needs_credentials',
  CheckFailed = 'check_failed',
  SecretWritten = 'secret_written',
}

/** Something a conversion left out or changed, counted per session. Open on the wire. */
export enum ExternalImportLossCode {
  LineUnparseable = 'line_unparseable',
  LineTooLarge = 'line_too_large',
  UnknownRowType = 'unknown_row_type',
  UnknownMetadataType = 'unknown_metadata_type',
  ValueCut = 'value_cut',
  ImageDropped = 'image_dropped',
  ImageTooLarge = 'image_too_large',
  ImageUrlNotFetched = 'image_url_not_fetched',
  LocalImageNotRead = 'local_image_not_read',
  DocumentDropped = 'document_dropped',
  AudioDropped = 'audio_dropped',
  EncryptedReasoningDropped = 'encrypted_reasoning_dropped',
  ResultWithoutCallDropped = 'result_without_call_dropped',
  MissingResultWritten = 'missing_result_written',
  ToolNameShortened = 'tool_name_shortened',
  BaseFileMissing = 'base_file_missing',
  ToolLineSkipped = 'tool_line_skipped',
  AfterResumePoint = 'after_resume_point',
  ScrubFailed = 'scrub_failed',
  Other = 'other',
}
