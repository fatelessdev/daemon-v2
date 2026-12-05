/** A stage of `setupWorktree`, reported to `onPhaseFinished` once it finishes. */
export enum WorktreeCheckoutPhase {
  Checkout = 'checkout',
  WorkspaceSnapshot = 'workspace-snapshot',
  SeedIncludes = 'seed-includes',
  CreationSnapshot = 'creation-snapshot',
}

/** What reading a checkout's Factory creation snapshot found. */
export enum WorktreeCreationSnapshotState {
  /** A parseable snapshot. */
  Present = 'present',
  /** No snapshot file. */
  Missing = 'missing',
  /** A snapshot file that could not be read. */
  Unreadable = 'unreadable',
  /** A snapshot that is not valid JSON or does not match its schema. */
  Invalid = 'invalid',
}

/** Why a workspace cannot be captured for another machine. */
export enum WorkspaceSnapshotRefusal {
  /** The directory to capture does not exist. */
  MissingDirectory = 'missing-directory',
  GitNotAvailable = 'git-not-available',
  /** The directory is not in a repository, or the repository has no commit. */
  NotRepository = 'not-repository',
  /** The repository has no URL for the remote the receiver fetches from. */
  NoRemote = 'no-remote',
  /** A merge, rebase, cherry-pick, revert, or `am` is stopped partway. */
  OperationInProgress = 'operation-in-progress',
  /** A submodule or nested repository changed. */
  SubmoduleChanges = 'submodule-changes',
  /** A changed file is stored through a Git filter, such as Git LFS. */
  LfsChanges = 'lfs-changes',
  TooLarge = 'too-large',
}

/** Why a clone refused a workspace snapshot. */
export enum WorkspaceSnapshotAdmissionRefusal {
  /** The commits the snapshot builds on could not be fetched. */
  FetchFailed = 'fetch-failed',
  /** Git could not read the snapshot's pack. */
  UnreadablePack = 'unreadable-pack',
  /** The snapshot's working tree is not a commit on its HEAD. */
  NotOnHead = 'not-on-head',
  TooLarge = 'too-large',
}
