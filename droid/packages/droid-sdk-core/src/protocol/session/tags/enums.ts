/** Agent that owns a pull-request layer-manifest session. */
export enum PullRequestLayerManifestActor {
  Reviewer = 'reviewer',
  Worker = 'worker',
}

/** Layer-manifest agent action recorded in pull request session tags. */
export enum PullRequestLayerManifestOperation {
  Generate = 'generate',
  Update = 'update',
}

/** The part a session plays in a Missions 2.0 mission. */
export enum MissionV2SessionKind {
  /** Coordinates the mission from its own computer; `missionId` is its session id. */
  Orchestrator = 'orchestrator',
  /** Works on one area of the mission on its own machine, under the orchestrator. */
  Agent = 'agent',
  /**
   * The user's own agent above all of their sessions and workstreams. It runs
   * alone, with no agents of its own; `missionId` is its session id.
   */
  TopLevel = 'top-level',
}

/** Where a mission machine lives; the wizard picks one per machine. */
export enum MissionMachineTargetKind {
  /** The device running the orchestrator's daemon, with no computer record. */
  Local = 'local',
  /** An existing computer (Droid Computer or BYOM). */
  Computer = 'computer',
  /** An execution template; a fresh computer is provisioned per agent. */
  Template = 'template',
}

/** How existing agents on a removed mission machine should finish. */
export enum MissionMachineRemovalMode {
  WindDown = 'windDown',
  StopNow = 'stopNow',
}

/** How a mission's orchestrator reaches the human. */
export enum MissionV2UserMessaging {
  /**
   * Only through MessageUser: clients hide its plain assistant text, and the
   * model sees each human message's id so it can reply in a thread.
   */
  Tool = 'tool',
}
