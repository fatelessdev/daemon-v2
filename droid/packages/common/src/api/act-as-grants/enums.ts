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

/**
 * The `code` of a workstream move's 409, for the conflicts a client can
 * wait out and ask again; any other 409 is a refusal to show as is.
 */
export enum WorkstreamMoveConflictCode {
  /** A moving session is still working. */
  SessionsBusy = 'workstream_move_sessions_busy',
  /** The workstream's sessions, computers or automations changed. */
  WorkstreamChanged = 'workstream_move_changed',
  /** An earlier move of this or another of the person's workstreams is unfinished. */
  MoveInProgress = 'workstream_move_in_progress',
}

/** The `code` of a 409 when the orchestrator's computer cannot move. */
export enum WorkstreamMoveUnavailableReason {
  Local = 'local',
  RemoteControl = 'remote_control',
  OpenCompute = 'opencompute',
  Inactive = 'inactive',
  NoEnvironment = 'no_environment',
  PersonalEnvironment = 'personal_environment',
}
