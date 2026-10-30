export enum ServiceAccountStatus {
  Active = 'active',
  Inactive = 'inactive',
  Deleted = 'deleted',
}

/** Service accounts that an organization's plan lets it access. */
export enum ServiceAccountAccessScope {
  /** Enterprise organizations and sub-organizations access every account. */
  All = 'all',
  /** Teams organizations access only the reserved remote delegations account. */
  RemoteDelegation = 'remote-delegation',
}
