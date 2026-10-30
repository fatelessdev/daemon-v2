import { SKILL_CLI_TOOL_ID } from '../../droid/constants';

export const SESSION_TAG_SUBAGENT = 'subagent';
export const SESSION_TAG_TASK_SUBAGENT_PROCESS = 'task-subagent-process';
/** Every Missions 2.0 participant; `metadata.kind` tells an agent from the orchestrator. */
export const MISSION_V2_SESSION_TAG = 'mission-v2';

/**
 * Tags sessions that author pull-request layer manifests. `actor`
 * differentiates checkout-owning workers from isolated reviewer agents.
 * Reviewer tags also carry `prUrl` and `operation` so clients can restore
 * generation progress after a reload.
 */
export const SESSION_TAG_PULL_REQUEST_LAYER_MANIFEST =
  'pull-request-layer-manifest';

/**
 * Marks the successor session a rewind creates. `metadata.rewoundFromSessionId`
 * names the abandoned pre-rewind session, so completion scoring can judge the
 * pair by the successor's outcome instead of counting the pre-rewind session
 * as a separate incomplete task. Applies to the direct successor only: forks
 * never inherit it.
 */
export const SESSION_TAG_REWIND = 'rewind';
export const SESSION_TAG_REWIND_SOURCE_METADATA_KEY = 'rewoundFromSessionId';

/**
 * Tool ceiling for reviewer sessions that generate a layer manifest, shared
 * by the daemon's review-page generation and the CI walkthrough workflow:
 * Execute runs git and the lease/submit CLI commands, the rest only read.
 */
export const PULL_REQUEST_LAYER_MANIFEST_REVIEWER_TOOL_IDS = [
  SKILL_CLI_TOOL_ID,
  'execute-cli',
  'read-cli',
  'grep_tool_cli',
  'glob-search-cli',
  'ls-cli',
] as const;
