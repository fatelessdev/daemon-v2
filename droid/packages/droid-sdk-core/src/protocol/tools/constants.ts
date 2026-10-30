export const NO_MATCHES_FOUND = 'No matches found';
export const NO_MATCHING_FILES_FOUND = 'No matching files found';

/** Structural marker for an ApplyPatch file creation header. */
export const APPLY_PATCH_ADD_FILE_MARKER = '*** Add File: ';
/** Structural marker for an ApplyPatch file deletion header. */
export const APPLY_PATCH_DELETE_FILE_MARKER = '*** Delete File: ';
/** Structural marker terminating an ApplyPatch document. */
export const APPLY_PATCH_END_MARKER = '*** End Patch';
/** Structural marker for an ApplyPatch move destination. */
export const APPLY_PATCH_MOVE_TO_MARKER = '*** Move to: ';
/** Structural marker for an ApplyPatch file update header. */
export const APPLY_PATCH_UPDATE_FILE_MARKER = '*** Update File: ';

/**
 * Tool LLM ID constants
 * These are the canonical llmId values used across all tool definitions.
 * These constants should be imported by both tool definitions and UI components.
 */

// File system tools
export const TOOL_LLM_ID_LS = 'LS';
export const TOOL_LLM_ID_READ = 'Read';
export const TOOL_LLM_ID_CREATE = 'Create';
export const TOOL_LLM_ID_EDIT = 'Edit';
const TOOL_LLM_ID_MULTI_EDIT = 'MultiEdit';
export const TOOL_LLM_ID_APPLY_PATCH = 'ApplyPatch';

// Search tools
export const TOOL_LLM_ID_GLOB = 'Glob';
export const TOOL_LLM_ID_GREP = 'Grep';

// Execution tools
export const TOOL_LLM_ID_EXECUTE = 'Execute';
export const TOOL_LLM_ID_SCRIPT = 'Script';
export const TOOL_LLM_ID_WAIT_FOR_SCRIPT = 'WaitForScript';

// Task management
export const TOOL_LLM_ID_TODO_WRITE = 'TodoWrite';

// User interaction
export const TOOL_LLM_ID_ASK_USER = 'AskUser';
export const TOOL_LLM_ID_PROPOSE_WORKSTREAM = 'ProposeWorkstream';
export const TOOL_LLM_ID_STAGE_SETTINGS_CHANGES = 'StageSettingsChanges';

// Web tools
export const TOOL_LLM_ID_WEB_SEARCH = 'WebSearch';
export const TOOL_LLM_ID_FETCH_URL = 'FetchUrl';

// Image tools
export const TOOL_LLM_ID_GENERATE_IMAGE = 'GenerateImage';

// Decision model tools
export const TOOL_LLM_ID_DECISION_MODEL = 'DecisionModel';

// IDE tools
const TOOL_LLM_ID_GET_IDE_DIAGNOSTICS = 'getIdeDiagnostics';

// Spec mode tools
export const TOOL_LLM_ID_EXIT_SPEC_MODE = 'ExitSpecMode';

// Missions 2.0 tools
export const TOOL_LLM_ID_RECOMMEND_MISSION = 'RecommendMission';
export const TOOL_LLM_ID_SPAWN_AGENT = 'SpawnAgent';
export const TOOL_LLM_ID_LIST_AGENTS = 'ListAgents';
export const TOOL_LLM_ID_SEND_MESSAGE = 'SendMessage';
export const TOOL_LLM_ID_INTERRUPT_AGENT = 'InterruptAgent';
export const TOOL_LLM_ID_RENAME_AGENT = 'RenameAgent';
export const TOOL_LLM_ID_ARCHIVE_AGENT = 'ArchiveAgent';
export const TOOL_LLM_ID_CREATE_LISTENER = 'CreateListener';

// Mission decomposition tools
export const TOOL_LLM_ID_PROPOSE_MISSION = 'ProposeMission';
export const TOOL_LLM_ID_START_MISSION_RUN = 'StartMissionRun';
const TOOL_LLM_ID_SELECT_FEATURE = 'SelectFeature';
export const TOOL_LLM_ID_END_FEATURE_RUN = 'EndFeatureRun';
export const TOOL_LLM_ID_DISMISS_HANDOFF_ITEMS = 'DismissHandoffItems';

// Tools that stream proposal content before requesting confirmation.
export const TOOL_LLM_IDS_WITH_PROPOSAL_CONFIRMATION = [
  TOOL_LLM_ID_EXIT_SPEC_MODE,
  TOOL_LLM_ID_RECOMMEND_MISSION,
  TOOL_LLM_ID_PROPOSE_MISSION,
] as const;

// Evaluation tools
export const TOOL_LLM_ID_CREATE_DATASET = 'CreateDataset';

// Connectors tools
export const TOOL_LLM_ID_CONNECTOR_SEARCH = 'ConnectorSearch';
export const TOOL_LLM_ID_CONNECT_APP = 'ConnectApp';

// Other tools
export const TOOL_LLM_ID_TASK = 'Task';

/**
 * Tool IDs safe to re-run after a daemon respawn. Interactive planning and
 * approval tools only re-prompt the user; Task re-attaches to its already
 * spawned child session (via the persisted Task invocation) instead of
 * starting new work, so a restarted parent can recover an in-flight subagent.
 */
export const RESUMABLE_TOOL_LLM_IDS: readonly string[] = [
  TOOL_LLM_ID_ASK_USER,
  TOOL_LLM_ID_PROPOSE_WORKSTREAM,
  TOOL_LLM_ID_EXIT_SPEC_MODE,
  TOOL_LLM_ID_RECOMMEND_MISSION,
  TOOL_LLM_ID_PROPOSE_MISSION,
  TOOL_LLM_ID_TASK,
];

/**
 * Tool display names for UI rendering
 * Maps tool LLM IDs to human-readable display names
 *
 * The tool definitions own these names: every entry MUST mirror the
 * `displayName` of its definition in `@factory/droid-core/tools/definitions`.
 * This map exists only as the pre-hydration fallback for renders that happen
 * before the executor registry is populated, so a divergent entry is a bug —
 * it renames the tool mid-session once hydration lands.
 */
export const TOOL_DISPLAY_NAMES: Record<string, string> = {
  [TOOL_LLM_ID_LS]: 'LS',
  [TOOL_LLM_ID_READ]: 'Read',
  [TOOL_LLM_ID_CREATE]: 'Create',
  [TOOL_LLM_ID_EDIT]: 'Edit',
  [TOOL_LLM_ID_MULTI_EDIT]: 'Multi Edit',
  [TOOL_LLM_ID_APPLY_PATCH]: 'Apply Patch',
  [TOOL_LLM_ID_GLOB]: 'Glob',
  [TOOL_LLM_ID_GREP]: 'Grep',
  [TOOL_LLM_ID_EXECUTE]: 'Execute',
  [TOOL_LLM_ID_SCRIPT]: 'Script',
  [TOOL_LLM_ID_WAIT_FOR_SCRIPT]: 'Wait for Script',
  [TOOL_LLM_ID_TODO_WRITE]: 'Plan',
  [TOOL_LLM_ID_ASK_USER]: 'Ask User',
  [TOOL_LLM_ID_PROPOSE_WORKSTREAM]: 'Propose Workstream',
  [TOOL_LLM_ID_STAGE_SETTINGS_CHANGES]: 'Stage Settings Changes',
  [TOOL_LLM_ID_WEB_SEARCH]: 'Web Search',
  [TOOL_LLM_ID_FETCH_URL]: 'Web Fetch',
  [TOOL_LLM_ID_GENERATE_IMAGE]: 'Generate Image',
  [TOOL_LLM_ID_DECISION_MODEL]: 'Decision Model',
  [TOOL_LLM_ID_GET_IDE_DIAGNOSTICS]: 'Get IDE Diagnostics',
  [TOOL_LLM_ID_EXIT_SPEC_MODE]: 'Propose Specification',
  [TOOL_LLM_ID_RECOMMEND_MISSION]: 'Recommend Mission',
  [TOOL_LLM_ID_SPAWN_AGENT]: 'Spawn Agent',
  [TOOL_LLM_ID_LIST_AGENTS]: 'List Agents',
  [TOOL_LLM_ID_SEND_MESSAGE]: 'Send Message',
  [TOOL_LLM_ID_INTERRUPT_AGENT]: 'Interrupt Agent',
  [TOOL_LLM_ID_RENAME_AGENT]: 'Rename Agent',
  [TOOL_LLM_ID_ARCHIVE_AGENT]: 'Archive Agent',
  [TOOL_LLM_ID_CREATE_LISTENER]: 'Create Listener',
  [TOOL_LLM_ID_PROPOSE_MISSION]: 'Propose Mission',
  [TOOL_LLM_ID_START_MISSION_RUN]: 'Start Mission Run',
  [TOOL_LLM_ID_SELECT_FEATURE]: 'Select Feature',
  [TOOL_LLM_ID_END_FEATURE_RUN]: 'End Feature Run',
  [TOOL_LLM_ID_DISMISS_HANDOFF_ITEMS]: 'Dismiss Handoff Items',
  [TOOL_LLM_ID_TASK]: 'Task',
  [TOOL_LLM_ID_CONNECTOR_SEARCH]: 'Connectors',
  [TOOL_LLM_ID_CONNECT_APP]: 'Connect App',
};
