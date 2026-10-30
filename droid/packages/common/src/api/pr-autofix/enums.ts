/** Why auto-fix cannot run for a pull request, or for every PR in a mission. */
export enum PrAutofixUnavailableReason {
  /** Neither a github.com pull request nor a merge request on the org's GitLab integration. */
  UnsupportedProvider = 'unsupported_provider',
  /**
   * No Factory GitHub App installation covers the repository owner, or no
   * GitLab integration covers the instance.
   */
  IntegrationMissing = 'integration_missing',
  /** The repository is not among the org's synced repositories. */
  RepoNotSynced = 'repo_not_synced',
  /** The GitHub App installation has not accepted the permissions and events auto-fix needs. */
  PermissionsPending = 'permissions_pending',
  /** Eligible, but no mission agent running on a Factory computer subscribed it. */
  NotSetUp = 'not_set_up',
}
