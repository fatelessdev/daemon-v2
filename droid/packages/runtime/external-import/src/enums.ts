/** How one source session relates to another, as recorded in the ledger. */
export enum SessionLinkRelation {
  ForkedFrom = 'forked_from',
  CopyOf = 'copy_of',
  SubagentOf = 'subagent_of',
}

/**
 * Why the last messages of an imported session are expected to change, so
 * that a later run rebuilds it even when its message keys did not grow.
 */
export enum InProgressMark {
  /** The source was still writing the session when it was read. */
  InProgressAtImport = 'in_progress_at_import',
  /** The last turn had no answer yet. */
  OpenTurn = 'open_turn',
  /** Claude Code: the read fell back to a checkpoint only an open file shows. */
  CheckpointFallback = 'checkpoint_fallback',
}

/** The kind of one entry in the intermediate form's message list. */
export enum NormalizedMessageKind {
  User = 'user',
  Assistant = 'assistant',
  ToolResults = 'tool_results',
  /** A point where the source tool compacted its history. */
  Marker = 'marker',
}

/** The kind of one part of a normalized message. */
export enum NormalizedPartType {
  Text = 'text',
  Image = 'image',
  /** Readable reasoning text only; signatures and encrypted content are dropped. */
  Reasoning = 'reasoning',
  ToolCall = 'tool_call',
  ToolResult = 'tool_result',
}

/** What a marker entry of the intermediate form stands for. */
export enum NormalizedMarker {
  CompactedInSource = 'compacted_in_source',
}

/** Which process runs the library. */
export enum ImporterHostKind {
  Daemon = 'daemon',
  Terminal = 'terminal',
  Test = 'test',
}

/** Whether a session is open, as far as the host can tell. */
export enum SessionOpenState {
  Open = 'open',
  NotLoaded = 'not_loaded',
  /** The host cannot see every process that may have the session open. */
  Unknown = 'unknown',
}

/** Why the host could not name the signed-in user. */
export enum IdentityProblem {
  /** No credential, or the backend denied it: `not_signed_in`. */
  Absent = 'absent',
  /** The backend could not be reached to check an API key: `identity_unavailable`. */
  Unavailable = 'unavailable',
}

/** What the organisation's own managed settings say about local computers. */
export enum LocalComputersPolicy {
  Allowed = 'allowed',
  /** The organisation switched local computers off: `local_computers_disabled`. */
  Disabled = 'disabled',
  /**
   * No policy could be read: a failed load with no saved copy, or a
   * credential the managed-settings endpoint rejected: `org_policy_unverified`.
   */
  Unverified = 'unverified',
}

/** What happened to one cloud record registration. */
export enum RecordOutcomeKind {
  Landed = 'landed',
  Queued = 'queued',
  Refused = 'refused',
  /**
   * Nothing was sent: while the gate is off (the registration stays pending),
   * or for good, as on an air-gapped installation (with a skip reason).
   */
  Skipped = 'skipped',
}

/** What the ledger knows about one source session. */
export enum LedgerEntryState {
  Imported = 'imported',
  /** A recognised copy of a session that is imported under another key. */
  Duplicate = 'duplicate',
  /** The user deleted the Factory copy. */
  Removed = 'removed',
  Failed = 'failed',
}

/** The result of one full read of a source session. */
export enum ReadOutcomeKind {
  Session = 'session',
  Skip = 'skip',
  Fail = 'fail',
}

/** What the importer still owes the server for one session's cloud record. */
export enum CloudRecordState {
  Pending = 'pending',
  Registered = 'registered',
  Skipped = 'skipped',
  DeletePending = 'delete_pending',
}

/** Why a cloud record is `skipped`; nothing retries it until a run writes the pair again. */
export enum CloudRecordSkipReason {
  /** An air-gapped installation sends nothing. */
  Airgap = 'airgap',
  /** 404 to a registration that asked for revival: the server's delete is later than the import. */
  RevivalRefused = 'revival_refused',
  /** 404 to a registration that did not ask for revival: the record was deleted on the web. */
  RemovedOnWeb = 'removed_on_web',
  /** Any other refusal. */
  Refused = 'refused',
}
