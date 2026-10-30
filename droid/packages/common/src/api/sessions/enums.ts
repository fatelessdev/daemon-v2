export enum SessionFilterStatus {
  Active = 'active',
  Archived = 'archived',
}

export enum SessionTypeFilter {
  All = 'all',
  Sessions = 'sessions',
  Exec = 'exec',
  Automation = 'automation',
  Evaluation = 'evaluation',
  Subagent = 'subagent',
}

/**
 * All Sessions Type values in menu order: the kinds people look for first,
 * then the machine-driven ones. The sidebar's buckets (its regular sessions
 * are Interactive here) plus the subagents it never lists partition the rows;
 * the two Missions 2.0 roles, the orchestrator and the agents it delegates
 * to, come on top of a row's bucket.
 */
export enum SessionsTableTypeFilter {
  Interactive = 'interactive',
  MissionOrchestrator = 'mission_orchestrator',
  MissionAgent = 'mission_agent',
  SoftwareFactory = 'software_factory',
  Evaluation = 'evaluation',
  Exec = 'exec',
  Automation = 'automation',
  Subagent = 'subagent',
}

/**
 * The session kinds the sidebar's type filter shows or hides. Servers that
 * filter by kind match the same tags as the sidebar, so a kind that comes to
 * match other tags needs a new value.
 */
export enum SessionSidebarKind {
  Regular = 'regular',
  Exec = 'exec',
  Automation = 'automation',
  SoftwareFactory = 'software-factory',
  Evaluation = 'evaluation',
  CodeReview = 'code-review',
}
