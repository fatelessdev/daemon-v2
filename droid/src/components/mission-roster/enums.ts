/**
 * Where New Mission is: naming the mission, choosing the lead's machine, and
 * on this machine or a computer its folder and, in git, a worktree, then
 * reviewing what starts and starting it.
 */
export enum NewMissionV2Step {
  Name = 'name',
  Machine = 'machine',
  Folder = 'folder',
  Worktree = 'worktree',
  Review = 'review',
  Starting = 'starting',
}

/** A choice on New Mission's review step, in the order they list. */
export enum NewMissionV2ReviewRow {
  Start = 'start',
  EditDefaults = 'edit-defaults',
}

/** What a navigation key on the composer does in the session on screen. */
export enum ComposerNavigationAction {
  None = 'none',
  OpenDroidsView = 'open-droids-view',
  OpenMissionRosterPane = 'open-mission-roster-pane',
  FocusBackgroundTasks = 'focus-background-tasks',
}

/** What a mission roster's dialog above its hints asks for. */
export enum MissionRosterDialogKind {
  Stop = 'stop',
  Rename = 'rename',
  Archive = 'archive',
}

/** A row of a mission's settings, in the order they list. */
export enum MissionSettingsRow {
  OrchestratorModel = 'orchestrator-model',
  OrchestratorReasoning = 'orchestrator-reasoning',
  AgentModel = 'agent-model',
  AgentReasoning = 'agent-reasoning',
  /** Opens Mission Defaults, listed under what the mission takes from them. */
  MissionDefaults = 'mission-defaults',
}

/**
 * The mission roster's tabs, in order: its participants, the pull requests
 * they acted on, and the mission's settings, open while the controller holds
 * `settings`.
 */
export enum MissionRosterTab {
  Agents = 'agents',
  PullRequests = 'pull-requests',
  Settings = 'settings',
}
