/** Who can read a private dataset and publish new versions of it. */
export enum DatasetVisibility {
  /** Only the publisher can see, run, and publish versions */
  Private = 'private',
  /** Every organization member can see, run, and publish versions */
  Organization = 'organization',
}
