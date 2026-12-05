import { MissionV2PullRequestGroupKind } from './enums';

import type { MissionMachineSnapshot } from './types';

export const MISSION_ELAPSED_TIMER_INTERVAL_MS = 1000;
/**
 * Refusal of a machine edit from a session that doesn't lead the workstream.
 * Daemons that predate top-level sessions' machines refuse theirs with it too.
 */
export const MISSION_MACHINE_EDIT_NOT_LEAD_MESSAGE =
  "Only a workstream orchestrator can edit its own workstream's machines";
/** `reason` of a machine edit refused because another machine has its size. */
export const MISSION_MACHINE_SIZE_TAKEN = 'size_taken';
/** Missions 1.0 refusal once the org's Mission Access policy is known to exclude the user. */
export const MISSIONS_RESTRICTED_ACCESS_MESSAGE =
  'Missions have been restricted by your organization admin. Contact your admin to request access.';
export const WORKSTREAMS_UNAVAILABLE_MESSAGE =
  'Workstreams are not available for this organization';
export const WORKSTREAMS_RESTRICTED_ACCESS_MESSAGE =
  'Workstreams have been restricted by your organization admin. Contact your admin to request access.';
export const WORKSTREAMS_ACCESS_UNVERIFIED_MESSAGE =
  'Workstream access could not be verified. Try again.';
/**
 * Mission and Workstream refusal while the org's access policy can't be read,
 * so no decision was made; use the restricted messages for a known denial.
 */
export const ORG_ACCESS_SETTINGS_UNVERIFIED_MESSAGE =
  "Your organization's access settings couldn't be verified. Try again in a moment.";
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
/**
 * Prefix of the message id of the reminder a workstream's orchestrator gets
 * once its workstream has moved to an agent profile; the orchestrator's
 * session id follows, so a move that sends it again does not add a second
 * copy.
 */
export const WORKSTREAM_MOVE_IDENTITY_REMINDER_ID_PREFIX =
  'workstream-move-identity:';

/**
 * Prefix of the message id of what people see in a moved workstream's
 * transcript about its connectors, keyed like the reminder.
 */
export const WORKSTREAM_MOVE_CONNECTORS_MESSAGE_ID_PREFIX =
  'workstream-move-connectors:';

/** The orchestrator reads machine descriptions, so this is how it learns which template it runs on. */
export const ORCHESTRATOR_TEMPLATE_NOTE =
  'This is the environment your own computer was created from, so agents here get the same setup as you. Prefer it unless another machine fits the work better.';
