/**
 * Why the platform paused a workstream. A `paused` workstream without a
 * reason was paused by a user.
 */
export enum SoftwareFactoryWorkstreamPausedReason {
  /** The computer hosting the workstream ran out of disk space. */
  ComputerDiskFull = 'computer_disk_full',
}

/**
 * @deprecated State vocabulary of the legacy pull-request-titles
 * compatibility route; new code uses `PullRequestState` from
 * `@factory/common/api/pull-requests`.
 */
export enum SoftwareFactoryPullRequestState {
  Open = 'open',
  Closed = 'closed',
  Merged = 'merged',
}
