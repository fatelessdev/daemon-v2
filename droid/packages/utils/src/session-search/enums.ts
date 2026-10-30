/** Where a federated session search result was found. */
export enum SessionSearchSource {
  Local = 'local',
  Cloud = 'cloud',
  Both = 'both',
}

/** Bounded reasons for refusing the supported regex subset. */
export enum SessionSearchRegexRejectionReason {
  TooLong = 'regex_too_long',
  Invalid = 'regex_invalid',
  Unconstrained = 'regex_unconstrained',
  Unsupported = 'regex_unsupported',
}
