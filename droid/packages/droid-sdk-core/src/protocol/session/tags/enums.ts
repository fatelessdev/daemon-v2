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
}
