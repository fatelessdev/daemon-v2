/** Who can read a dataset and change its tasks. */
export enum DatasetVisibility {
  /** Only the publisher can see, run, and change it */
  Private = 'private',
  /** Every organization member can see, run, and change it */
  Organization = 'organization',
}
