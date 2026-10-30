/** Where the answer or fallback in force stands relative to the remote answer. */
export enum FeatureFlagsRefreshState {
  /**
   * A remote answer is in force, or none is owed: a configured snapshot or
   * Airgap Mode's compiled defaults are final for the process.
   */
  Settled = 'settled',
  /** The disk snapshot is in force while its background refresh is in flight. */
  Pending = 'pending',
  /**
   * A fallback is in force: the last refresh's disk cache or defaults, or the
   * local defaults a cold caller was released with at the principal budget.
   */
  Failed = 'failed',
}
