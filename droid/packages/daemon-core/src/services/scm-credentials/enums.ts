export enum ScmConfigTarget {
  GitCredentialStore = 'git_credential_store',
  GitHttpHeaders = 'git_http_headers',
  GitIdentity = 'git_identity',
  GitHostConfig = 'git_host_config',
  Environment = 'environment',
  Gh = 'gh',
  Glab = 'glab',
}

export enum ScmConfigConflictReason {
  /** An entry for the host exists that Factory did not write. */
  UnmanagedEntry = 'unmanaged_entry',
  /** The CLI cannot address this host with the available host selection. */
  UnsupportedHost = 'unsupported_host',
  /** The existing file could not be parsed, so it was left untouched. */
  UnreadableConfig = 'unreadable_config',
}
