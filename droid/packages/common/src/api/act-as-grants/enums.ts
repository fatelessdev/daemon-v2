/** What an act-as grant's scope limits the connection to. */
export enum ActAsGrantScopeKind {
  /** One shared session; any member of it may hold one. */
  SharedSession = 'shared_session',
}

/** Whether a shared-session grant attaches to an existing session or creates it. */
export enum SharedSessionGrantMode {
  Attach = 'attach',
  Create = 'create',
}
