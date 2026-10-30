export enum TranscriptPublishResult {
  Unchanged = 'unchanged',
  Published = 'published',
  /** The parent session is not registered in the space yet. */
  WaitingForParent = 'waiting_for_parent',
  /**
   * The local transcript is shorter than the published one, as it is while
   * the session rewrites it. Retried once the file changes.
   */
  LocalBehind = 'local_behind',
  /** Publishing stopped for this process; see the logged reason. */
  Stopped = 'stopped',
  /**
   * The organization stores no transcript, or turned shared folders off: the
   * org settings say so, or the server refused it. Tried again after a pause,
   * or sooner once the organization's policy changes.
   */
  Paused = 'paused',
  /** This attempt failed; the next sync retries it. */
  Failed = 'failed',
}

/** What a `transcript_sync` line says happened to a transcript's published copy. */
export enum TranscriptSyncState {
  /** It stops updating here until Cloud Sync is back on. */
  Paused = 'paused',
  /** It updates again, with what was written while it was paused. */
  Resumed = 'resumed',
  /** It never updates again. */
  Stopped = 'stopped',
}

export enum TranscriptSyncReason {
  CloudSyncOff = 'cloud_sync_off',
  /** The copy reached the server's size limit for a transcript. */
  SizeLimit = 'size_limit',
}

/** What a session's shared folder is like, as its notices tell the model. */
export enum SharedFolderStateKind {
  Available = 'available',
  /** The server refused the folder, or the organization turned it off. */
  Off = 'off',
  /** A folder the model was told about is no longer attached. */
  Detached = 'detached',
}

export enum SharedFolderOffReason {
  /** The organization turned off Store Shared Folders. */
  OrgSetting = 'org_setting',
  /** Factory's storage policy for the organization (its compliance ban) refuses them. */
  Compliance = 'compliance',
  /** Any other refusal, whose reason the server's message gives. */
  Refused = 'refused',
}

/** Whether this session's own transcript goes to its shared folder. */
export enum FolderTranscript {
  Published = 'published',
  /** The organization turned session contents sync off. */
  OrgOff = 'org_off',
  /** This session's Cloud Sync is off. */
  UserOff = 'user_off',
  /** The Mission's orchestrator's Cloud Sync is off, which its agents follow. */
  OrchestratorOff = 'orchestrator_off',
  /** The session publishes no transcript of its own, as a subagent does not. */
  None = 'none',
}

/** The parts of a space's copy that refresh on their own. */
export enum SpaceArea {
  Docs = 'docs',
  Sessions = 'sessions',
}

/** What a path under the spaces root holds. */
export enum SpacesPathKind {
  Outside = 'outside',
  Doc = 'doc',
  SessionTranscript = 'session-transcript',
  SyncInternal = 'sync-internal',
}

/** What one sync did to one document of the copy. */
export enum DocSyncOutcome {
  Unchanged = 'unchanged',
  /** New or changed on the server. */
  Updated = 'updated',
  /** The file was changed locally and rewritten. */
  Restored = 'restored',
  /** Deleted on the server between the listing and the read. */
  Gone = 'gone',
}

/** What one sync did to one transcript of the copy. */
export enum TranscriptSyncOutcome {
  Unchanged = 'unchanged',
  Appended = 'appended',
  /** Downloaded again from the start because the local copy diverged. */
  Redownloaded = 'redownloaded',
}
