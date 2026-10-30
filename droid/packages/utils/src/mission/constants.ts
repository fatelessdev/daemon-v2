import { MissionV2PullRequestGroupKind } from './enums';

import type { MissionMachineSnapshot } from './types';

export const MISSION_ELAPSED_TIMER_INTERVAL_MS = 1000;
export const MISSION_WORKER_DELAYED_RESPONSE_THRESHOLD_MS = 90_000;
/**
 * Basename of the mission writer's runtime custom-model projection. Use it to
 * build or recognize that file; matching the filename alone grants no
 * authority, which also requires the path and caller checks in
 * `isCanonicalMissionRuntimeSettingsPath`.
 */
export const MISSION_RUNTIME_CUSTOM_MODELS_FILENAME =
  'runtime-custom-models.json';

export const MISSION_ARTIFACT_METADATA_FILES = {
  state: 'state.json',
  workingDirectory: 'working_directory.txt',
  mission: 'mission.md',
  features: 'features.json',
  progressLog: 'progress_log.jsonl',
} as const;

export const MISSION_ARTIFACT_METADATA_FILE_NAMES = [
  MISSION_ARTIFACT_METADATA_FILES.state,
  MISSION_ARTIFACT_METADATA_FILES.workingDirectory,
  MISSION_ARTIFACT_METADATA_FILES.mission,
  MISSION_ARTIFACT_METADATA_FILES.features,
  MISSION_ARTIFACT_METADATA_FILES.progressLog,
] as const;

/** Display order of the Missions 2.0 PRs pane groups. */
export const MISSION_V2_PULL_REQUEST_GROUP_ORDER: readonly MissionV2PullRequestGroupKind[] =
  [
    MissionV2PullRequestGroupKind.Open,
    MissionV2PullRequestGroupKind.Draft,
    MissionV2PullRequestGroupKind.Closed,
    MissionV2PullRequestGroupKind.Merged,
  ];

/** A new mission whose agents all run on the orchestrator machine. */
export const EMPTY_MISSION_MACHINE_SNAPSHOT: MissionMachineSnapshot = {
  machines: [],
  defaultMachineLabel: undefined,
};
/** The orchestrator reads machine descriptions, so this is how it learns which template it runs on. */
export const ORCHESTRATOR_TEMPLATE_NOTE =
  'This is the environment your own computer was created from, so agents here get the same setup as you. Prefer it unless another machine fits the work better.';
