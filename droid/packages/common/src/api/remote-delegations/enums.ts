export enum RemoteDelegationEventKind {
  SessionStarted = 'session-started',
  DroidMessage = 'droid-message',
  DroidStatus = 'droid-status',
  CodeChannelDiff = 'code-channel-diff',
  TurnFailed = 'turn-failed',
  PullRequestCreated = 'pull-request-created',
  UserMessage = 'user-message',
}

export enum RemoteDelegationAttachmentType {
  Image = 'image',
  File = 'file',
}

export enum DelegationStatePremSyncOutcome {
  Skipped = 'skipped',
  InSync = 'in_sync',
  Drifted = 'drifted',
  Written = 'written',
  Failed = 'failed',
}
