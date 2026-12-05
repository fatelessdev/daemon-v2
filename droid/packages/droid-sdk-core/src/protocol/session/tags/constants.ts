import { SKILL_CLI_TOOL_ID } from '../../droid/constants';

export const SESSION_TAG_SUBAGENT = 'subagent';
export const SESSION_TAG_TASK_SUBAGENT_PROCESS = 'task-subagent-process';
/** Every Missions 2.0 participant; `metadata.kind` tells an agent from the orchestrator. */
export const MISSION_V2_SESSION_TAG = 'mission-v2';
/**
 * Marks a session or workstream that a top-level session started for its
 * user; `metadata.sessionId` names that top-level session. Kept apart from
 * `callingSessionId` because the work belongs to the user, not to the
 * top-level session: it is never listed or archived as its child.
 */
export const SESSION_TAG_STARTED_BY_TOP_LEVEL = 'started-by-top-level';
/** Wizard-derived machine label; it is the `target` value the orchestrator's model uses. */
export const MISSION_MACHINE_LABEL_MAX_LENGTH = 40;
export const MISSION_MACHINE_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;
/** Repos, resources and purpose of a machine, written by the user in the wizard. */
export const MISSION_MACHINE_DESCRIPTION_MAX_LENGTH = 2000;
/**
 * Reserved `target` label for the machine the orchestrator itself runs on.
 * That machine is never listed in the tag's `machines`, so the model needs a
 * fixed name to address it once another machine is the default target.
 * Derived labels that would equal it (ignoring case) get a numeric suffix.
 */
export const MISSION_ORCHESTRATOR_MACHINE_LABEL = 'orchestrator';
/**
 * The one form a mission icon's color is stored in: lowercase `#rrggbb`.
 * Writers send nothing else and readers treat anything else as no color.
 */
export const MISSION_SYMBOL_COLOR_PATTERN = /^#[0-9a-f]{6}$/;
/**
 * Tags sessions that author pull-request layer manifests. `actor`
 * differentiates checkout-owning workers from isolated reviewer agents.
 * Reviewer tags also carry `prUrl` and `operation` so clients can restore
 * generation progress after a reload.
 */
export const SESSION_TAG_PULL_REQUEST_LAYER_MANIFEST =
  'pull-request-layer-manifest';
/**
 * Tags internal sessions that generate semantic diffs so session lists and
 * user-only features exclude them.
 */
export const SESSION_TAG_SEMANTIC_DIFF = 'semantic-diff';
/**
 * A session kept out of cloud session sync and Local Signals: no remote
 * create, and no message, settings, title, artifact, status, archive or Local
 * Signals uploads. Model requests still go wherever the user's model and
 * runtime configuration send them. Unlike a `btw-fork` it is an ordinary,
 * listed session the user can resume.
 */
export const SESSION_TAG_LOCAL_ONLY = 'local-only';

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
 * Marks a session the external import wrote from another tool's session
 * (Claude Code, Codex or Cursor), with `ExternalImportTagMetadata`. Written
 * together with `local-only` on every imported session, and inherited by its
 * forks and rewind children, so several sessions can carry the same source id.
 */
export const SESSION_TAG_EXTERNAL_IMPORT = 'external-import';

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
