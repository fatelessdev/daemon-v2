export const NO_MATCHES_FOUND = 'No matches found';
export const NO_MATCHING_FILES_FOUND = 'No matching files found';

/** Structural marker opening an ApplyPatch document. */
export const APPLY_PATCH_BEGIN_MARKER = '*** Begin Patch';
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

// This scalar preserves widening inference for the existing Core
// STRUCTURED_OUTPUT_TOOL_NAME export and its callers.
export const TOOL_LLM_ID_STRUCTURED_OUTPUT = 'StructuredOutput';

/**
 * Canonical model-facing names for Factory-owned tools. Definitions and
 * name-only consumers share this catalog; adding a tool must not require
 * updating a second list. Keep retired entries for older clients and replays.
 */
export const DROID_TOOL_NAMES = {
  AnswerPrompt: 'AnswerPrompt',
  ApplyPatch: 'ApplyPatch',
  ArchiveAgent: 'ArchiveAgent',
  AskUser: 'AskUser',
  ConnectApp: 'ConnectApp',
  ConnectorSearch: 'ConnectorSearch',
  Create: 'Create',
  CreateAutomation: 'CreateAutomation',
  CreateListener: 'CreateListener',
  CreateTask: 'CreateTask',
  DecisionModel: 'DecisionModel',
  DeferredToolPlaceholder: 'DeferredToolPlaceholder',
  DeleteAutomation: 'DeleteAutomation',
  DeleteTask: 'DeleteTask',
  DismissHandoffItems: 'DismissHandoffItems',
  Edit: 'Edit',
  EditAutomation: 'EditAutomation',
  EditAutomationFiles: 'EditAutomationFiles',
  EndFeatureRun: 'EndFeatureRun',
  Execute: 'Execute',
  ExitSpecMode: 'ExitSpecMode',
  FetchUrl: 'FetchUrl',
  GenerateDroid: 'GenerateDroid',
  GenerateImage: 'GenerateImage',
  GetIdeDiagnostics: 'getIdeDiagnostics',
  Glob: 'Glob',
  Grep: 'Grep',
  InterruptAgent: 'InterruptAgent',
  ListAgents: 'ListAgents',
  ListAutomations: 'ListAutomations',
  ListAutomationTemplates: 'ListAutomationTemplates',
  ListSettings: 'ListSettings',
  ListTasks: 'ListTasks',
  ListSessions: 'ListSessions',
  LS: 'LS',
  MessageSession: 'MessageSession',
  MessageUser: 'MessageUser',
  MultiEdit: 'MultiEdit',
  OpenFile: 'openFile',
  ProposeMission: 'ProposeMission',
  Read: 'Read',
  ReadAutomation: 'ReadAutomation',
  ReadAutomationFiles: 'ReadAutomationFiles',
  ReadSession: 'ReadSession',
  ReadTask: 'ReadTask',
  RecommendMission: 'RecommendMission',
  RenameAgent: 'RenameAgent',
  RequestAttention: 'RequestAttention',
  RunAutomation: 'RunAutomation',
  Script: 'Script',
  SearchSessions: 'SearchSessions',
  SelectFeature: 'SelectFeature',
  SendInboxMessage: 'SendInboxMessage',
  SendMessage: 'SendMessage',
  SetAutomationRunOutcome: 'SetAutomationRunOutcome',
  SetPrAutofix: 'SetPrAutofix',
  SetWorkstreamPrAutofix: 'SetWorkstreamPrAutofix',
  Skill: 'Skill',
  SlackArchiveCodeChannel: 'SlackArchiveCodeChannel',
  SlackCreateOrUpdateCodeChannel: 'SlackCreateOrUpdateCodeChannel',
  SlackListChannels: 'SlackListChannels',
  SlackPostFile: 'SlackPostFile',
  SlackPostMessage: 'SlackPostMessage',
  SpawnAgent: 'SpawnAgent',
  StageSettingsChanges: 'StageSettingsChanges',
  StartMissionRun: 'StartMissionRun',
  StartSession: 'StartSession',
  StartWorkstream: 'StartWorkstream',
  StructuredOutput: TOOL_LLM_ID_STRUCTURED_OUTPUT,
  Task: 'Task',
  TaskOutput: 'TaskOutput',
  TaskStop: 'TaskStop',
  TodoWrite: 'TodoWrite',
  ToolSearch: 'ToolSearch',
  Unwatch: 'Unwatch',
  UpdateTask: 'UpdateTask',
  UpgradeSessionModel: 'UpgradeSessionModel',
  ViewSession: 'ViewSession',
  WaitForScript: 'WaitForScript',
  Watch: 'Watch',
  WebSearch: 'WebSearch',
} as const;

/**
 * Aliases of DROID_TOOL_NAMES entries, kept so existing imports keep working.
 * New code should read names from DROID_TOOL_NAMES.
 */

// File system tools
export const TOOL_LLM_ID_LS = DROID_TOOL_NAMES.LS;
export const TOOL_LLM_ID_READ = DROID_TOOL_NAMES.Read;
export const TOOL_LLM_ID_CREATE = DROID_TOOL_NAMES.Create;
export const TOOL_LLM_ID_EDIT = DROID_TOOL_NAMES.Edit;
const TOOL_LLM_ID_MULTI_EDIT = DROID_TOOL_NAMES.MultiEdit;
export const TOOL_LLM_ID_APPLY_PATCH = DROID_TOOL_NAMES.ApplyPatch;

// Search tools
export const TOOL_LLM_ID_GLOB = DROID_TOOL_NAMES.Glob;
export const TOOL_LLM_ID_GREP = DROID_TOOL_NAMES.Grep;

// Execution tools
export const TOOL_LLM_ID_EXECUTE = DROID_TOOL_NAMES.Execute;
export const TOOL_LLM_ID_SCRIPT = DROID_TOOL_NAMES.Script;
export const TOOL_LLM_ID_WAIT_FOR_SCRIPT = DROID_TOOL_NAMES.WaitForScript;

// Task management
export const TOOL_LLM_ID_TODO_WRITE = DROID_TOOL_NAMES.TodoWrite;

// User interaction
export const TOOL_LLM_ID_ASK_USER = DROID_TOOL_NAMES.AskUser;
export const TOOL_LLM_ID_STAGE_SETTINGS_CHANGES =
  DROID_TOOL_NAMES.StageSettingsChanges;
export const TOOL_LLM_ID_LIST_SETTINGS = DROID_TOOL_NAMES.ListSettings;

// Web tools
export const TOOL_LLM_ID_WEB_SEARCH = DROID_TOOL_NAMES.WebSearch;
export const TOOL_LLM_ID_FETCH_URL = DROID_TOOL_NAMES.FetchUrl;

// Image tools
export const TOOL_LLM_ID_GENERATE_IMAGE = DROID_TOOL_NAMES.GenerateImage;

// Decision model tools
export const TOOL_LLM_ID_DECISION_MODEL = DROID_TOOL_NAMES.DecisionModel;

// IDE tools
const TOOL_LLM_ID_GET_IDE_DIAGNOSTICS = DROID_TOOL_NAMES.GetIdeDiagnostics;

// Spec mode tools
export const TOOL_LLM_ID_EXIT_SPEC_MODE = DROID_TOOL_NAMES.ExitSpecMode;
/**
 * Transient ExitSpecMode tool-input key carrying the partial `plan` while the
 * model is still streaming it. Kept apart from `plan` so consumers that treat
 * `plan` as a finished proposal never see a partial one. Only tool-call
 * progress notifications carry it; daemon history never stores it.
 */
export const EXIT_SPEC_MODE_PLAN_DRAFT_INPUT_KEY = 'planDraft';
/**
 * Transient ExitSpecMode tool-input flag set once the streamed draft reached
 * its preview cap, so clients can say the rest arrives with the finished plan.
 * Carried and dropped exactly like {@link EXIT_SPEC_MODE_PLAN_DRAFT_INPUT_KEY}.
 */
export const EXIT_SPEC_MODE_PLAN_DRAFT_TRUNCATED_INPUT_KEY =
  'planDraftTruncated';

// Missions 2.0 tools
export const TOOL_LLM_ID_RECOMMEND_MISSION = DROID_TOOL_NAMES.RecommendMission;
export const TOOL_LLM_ID_SPAWN_AGENT = DROID_TOOL_NAMES.SpawnAgent;
export const TOOL_LLM_ID_LIST_AGENTS = DROID_TOOL_NAMES.ListAgents;
export const TOOL_LLM_ID_SEND_MESSAGE = DROID_TOOL_NAMES.SendMessage;
export const TOOL_LLM_ID_INTERRUPT_AGENT = DROID_TOOL_NAMES.InterruptAgent;
export const TOOL_LLM_ID_RENAME_AGENT = DROID_TOOL_NAMES.RenameAgent;
export const TOOL_LLM_ID_ARCHIVE_AGENT = DROID_TOOL_NAMES.ArchiveAgent;
/** Retired with Missions 2.0 listeners; kept for older clients and replays. */
export const TOOL_LLM_ID_CREATE_LISTENER = DROID_TOOL_NAMES.CreateListener;
export const TOOL_LLM_ID_SET_PR_AUTOFIX = DROID_TOOL_NAMES.SetPrAutofix;
export const TOOL_LLM_ID_SET_WORKSTREAM_PR_AUTOFIX =
  DROID_TOOL_NAMES.SetWorkstreamPrAutofix;
export const TOOL_LLM_ID_CREATE_TASK = DROID_TOOL_NAMES.CreateTask;
export const TOOL_LLM_ID_READ_TASK = DROID_TOOL_NAMES.ReadTask;
export const TOOL_LLM_ID_LIST_TASKS = DROID_TOOL_NAMES.ListTasks;
export const TOOL_LLM_ID_UPDATE_TASK = DROID_TOOL_NAMES.UpdateTask;
export const TOOL_LLM_ID_DELETE_TASK = DROID_TOOL_NAMES.DeleteTask;
/** The tools whose purpose is to change a workstream's task records. */
export const TASK_WRITE_TOOL_LLM_IDS = [
  TOOL_LLM_ID_CREATE_TASK,
  TOOL_LLM_ID_UPDATE_TASK,
  TOOL_LLM_ID_DELETE_TASK,
] as const;
export const TOOL_LLM_ID_REQUEST_ATTENTION = DROID_TOOL_NAMES.RequestAttention;
/** Released names of ListSessions and ViewSession, kept for existing imports. */
export const TOOL_LLM_ID_LIST_WORK = 'ListWork';
export const TOOL_LLM_ID_READ_WORK = 'ReadWork';
export const TOOL_LLM_ID_MESSAGE_USER = DROID_TOOL_NAMES.MessageUser;
export const TOOL_LLM_ID_START_SESSION = DROID_TOOL_NAMES.StartSession;
export const TOOL_LLM_ID_START_WORKSTREAM = DROID_TOOL_NAMES.StartWorkstream;

// Mission decomposition tools
export const TOOL_LLM_ID_PROPOSE_MISSION = DROID_TOOL_NAMES.ProposeMission;
export const TOOL_LLM_ID_START_MISSION_RUN = DROID_TOOL_NAMES.StartMissionRun;
const TOOL_LLM_ID_SELECT_FEATURE = DROID_TOOL_NAMES.SelectFeature;
export const TOOL_LLM_ID_END_FEATURE_RUN = DROID_TOOL_NAMES.EndFeatureRun;
export const TOOL_LLM_ID_DISMISS_HANDOFF_ITEMS =
  DROID_TOOL_NAMES.DismissHandoffItems;

// Tools that stream proposal content before requesting confirmation.
export const TOOL_LLM_IDS_WITH_PROPOSAL_CONFIRMATION = [
  TOOL_LLM_ID_EXIT_SPEC_MODE,
  TOOL_LLM_ID_RECOMMEND_MISSION,
  TOOL_LLM_ID_PROPOSE_MISSION,
] as const;

// The `droid` subcommands web renderers name; each is its own tool, named by
// droidCommandLlmId.
export const DROID_COMMAND_EVALS_DATASETS_READ = 'evals datasets read';
export const DROID_COMMAND_EVALS_RUNS_LIST = 'evals runs list';
export const DROID_COMMAND_EVALS_RUNS_READ = 'evals runs read';

// Connectors tools
export const TOOL_LLM_ID_CONNECTOR_SEARCH = DROID_TOOL_NAMES.ConnectorSearch;
export const TOOL_LLM_ID_CONNECT_APP = DROID_TOOL_NAMES.ConnectApp;

// Other tools
export const TOOL_LLM_ID_TASK = DROID_TOOL_NAMES.Task;

/**
 * Additional names shipped by older clients. Keep these independently of
 * `replaces`, which records successors for saved denials and rendering, not
 * which names a client may still send. Retiring a definition must not remove
 * its name from getDroidToolNames().
 */
export const DROID_RETIRED_TOOL_NAMES: readonly string[] = [
  'CreateDataset',
  'CreateEvalRun',
  'CreateWorkstream',
  'Droid',
  'ExitMissionPlanning',
  'Experiment',
  'LinkWorkItem',
  'ListComputers',
  'ListDatasets',
  'ListEvalPresets',
  'ListEvalRuns',
  'ListServiceAccounts',
  'Loop',
  'ProposeWorkstream',
  'ReadDataset',
  'ReadEvalRun',
  'RecallSessions',
  'SaveEvalPreset',
  'SetUpComputer',
  'get_agent_effectiveness_usage',
  'render_agent_effectiveness_report',
  'store_agent_readiness_report',
  // Automation command tools shipped in 1.12.1 (#33984), then reverted (#34942).
  'automations_create',
  'automations_delete',
  'automations_edit',
  'automations_list',
  'automations_read',
  'automations_run',
  'automations_templates_list',
  // Snake-case file tools in 0.57.2 through 0.110.0.
  'apply_patch',
  'create_file',
  'edit_file',
  'glob_tool',
  // Renamed to ListSessions and ViewSession.
  TOOL_LLM_ID_LIST_WORK,
  TOOL_LLM_ID_READ_WORK,
  'grep_tool',
  'shell',
  'view_file',
  'view_folder',
  // Snake-case Slack tools through 0.227.0, before their PascalCase names.
  'slack_archive_code_channel',
  'slack_create_or_update_code_channel',
  'slack_list_channels',
  'slack_post_file',
  'slack_post_message',
  // Other CLI tools later removed or renamed.
  'CronCreate',
  'CronDelete',
  'CronList',
  'EditAutomationMemory',
  'PickSlackChannels',
  'ReadAutomationMemory',
  'squad-board',
];

/** Command paths whose tool names are derived by droidCommandLlmId. */
export const DROID_COMMAND_NAMES = {
  AnalyticsEffectivenessRender: 'analytics effectiveness render',
  AnalyticsEffectivenessUsage: 'analytics effectiveness usage',
  AnalyticsReadinessStore: 'analytics readiness store',
  ComputerList: 'computer list',
  ComputerServiceAccountsList: 'computer service-accounts list',
  EvalsDatasetsCheckout: 'evals datasets checkout',
  EvalsDatasetsImport: 'evals datasets import',
  EvalsDatasetsList: 'evals datasets list',
  EvalsDatasetsPublish: 'evals datasets publish',
  EvalsDatasetsRead: DROID_COMMAND_EVALS_DATASETS_READ,
  EvalsDatasetsReview: 'evals datasets review',
  EvalsPresetsList: 'evals presets list',
  EvalsPresetsSave: 'evals presets save',
  EvalsRunsCancel: 'evals runs cancel',
  EvalsRunsCreate: 'evals runs create',
  EvalsRunsList: DROID_COMMAND_EVALS_RUNS_LIST,
  EvalsRunsRead: DROID_COMMAND_EVALS_RUNS_READ,
  LoopCancel: 'loop cancel',
  LoopCreate: 'loop create',
  LoopList: 'loop list',
  LoopPause: 'loop pause',
  LoopResume: 'loop resume',
  SessionCompress: 'session compress',
  WorkItemLink: 'work-item link',
} as const;

/** Separates the server and tool in an MCP tool's llmId (`<server>___<tool>`). */
export const MCP_TOOL_NAME_SEPARATOR = '___';
/** Starts an MCP tool's Claude Code name (`mcp__<server>__<tool>`). */
export const CLAUDE_CODE_MCP_TOOL_NAME_PREFIX = 'mcp__';
/** Separates the server and tool in an MCP tool's Claude Code name. */
export const CLAUDE_CODE_MCP_TOOL_NAME_SEPARATOR = '__';

/**
 * Tool IDs safe to re-run after a daemon respawn. Interactive planning and
 * approval tools only re-prompt the user; Task re-attaches to its already
 * spawned child session (via the persisted Task invocation) instead of
 * starting new work, so a restarted parent can recover an in-flight subagent.
 * RequestAttention only reads the doc it names, so a rerun returns the same
 * result.
 */
export const RESUMABLE_TOOL_LLM_IDS: readonly string[] = [
  TOOL_LLM_ID_ASK_USER,
  TOOL_LLM_ID_EXIT_SPEC_MODE,
  TOOL_LLM_ID_RECOMMEND_MISSION,
  TOOL_LLM_ID_PROPOSE_MISSION,
  TOOL_LLM_ID_TASK,
  TOOL_LLM_ID_REQUEST_ATTENTION,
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
  [TOOL_LLM_ID_STAGE_SETTINGS_CHANGES]: 'Stage Settings Changes',
  [TOOL_LLM_ID_LIST_SETTINGS]: 'List Settings',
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
  [TOOL_LLM_ID_SET_PR_AUTOFIX]: 'Set PR Auto-fix',
  [TOOL_LLM_ID_SET_WORKSTREAM_PR_AUTOFIX]: 'Set Workstream PR Auto-fix',
  [TOOL_LLM_ID_CREATE_TASK]: 'Create Task',
  [TOOL_LLM_ID_READ_TASK]: 'Read Task',
  [TOOL_LLM_ID_LIST_TASKS]: 'List Tasks',
  [TOOL_LLM_ID_UPDATE_TASK]: 'Update Task',
  [TOOL_LLM_ID_DELETE_TASK]: 'Delete Task',
  [TOOL_LLM_ID_REQUEST_ATTENTION]: 'Request Attention',
  [DROID_TOOL_NAMES.ListSessions]: 'List Sessions',
  [DROID_TOOL_NAMES.ViewSession]: 'View Session',
  [TOOL_LLM_ID_MESSAGE_USER]: 'Message User',
  [TOOL_LLM_ID_START_SESSION]: 'Start Session',
  [TOOL_LLM_ID_START_WORKSTREAM]: 'Start Workstream',
  [DROID_TOOL_NAMES.MessageSession]: 'Message Session',
  [DROID_TOOL_NAMES.AnswerPrompt]: 'Answer Prompt',
  [DROID_TOOL_NAMES.Watch]: 'Watch',
  [DROID_TOOL_NAMES.Unwatch]: 'Unwatch',
  [TOOL_LLM_ID_PROPOSE_MISSION]: 'Propose Mission',
  [TOOL_LLM_ID_START_MISSION_RUN]: 'Start Mission Run',
  [TOOL_LLM_ID_SELECT_FEATURE]: 'Select Feature',
  [TOOL_LLM_ID_END_FEATURE_RUN]: 'End Feature Run',
  [TOOL_LLM_ID_DISMISS_HANDOFF_ITEMS]: 'Dismiss Handoff Items',
  [TOOL_LLM_ID_TASK]: 'Task',
  [TOOL_LLM_ID_CONNECTOR_SEARCH]: 'Connectors',
  [TOOL_LLM_ID_CONNECT_APP]: 'Connect App',
};

/**
 * Id prefix of the one transcript message that resolves a queued AskUser
 * call: the user's answers or dismissal, read by the user and the model alike.
 * The rest of the id is the call's tool call id.
 */
export const ASK_USER_ANSWER_MESSAGE_ID_PREFIX = 'ask-user-answer:';

/**
 * Id prefix of the user-only receipt that saves the user's answers to (or
 * dismissal of) a queued AskUser call when they arrive, ahead of the record
 * the model reads. Its text is the record's text; renderers skip it. The rest
 * of the id is the call's tool call id.
 */
export const ASK_USER_RECEIPT_MESSAGE_ID_PREFIX = 'ask-user-receipt:';

/**
 * The first line of the result of an AskUser call the session queued.
 * Transcripts keep it and readers tell a queued call by it
 * (`isQueuedAskUserResult`), so its wording is persisted format.
 */
export const QUEUED_ASK_USER_RESULT_LINE =
  "Queued. The user's answers will arrive later as a user message naming this AskUser call; keep working.";

/**
 * Id prefix of the user-only message a shared copy made from a summary
 * starts with: the short summary of the earlier work its members read. The
 * model never sees it; it reads the copy's handoff summary instead.
 */
export const SHARED_COPY_SUMMARY_MESSAGE_ID_PREFIX = 'shared-copy-summary:';

/**
 * Id prefix of the user-only message that ends the history a shared copy
 * starts with, marking where the copied messages stop. The rest of the id is
 * the copy's kind and a unique id: `shared-copy-marker:<kind>:<id>`.
 */
export const SHARED_COPY_MARKER_MESSAGE_ID_PREFIX = 'shared-copy-marker:';

/**
 * Id prefix of the user message a blocking Stop hook's reason continues the
 * turn with. It reads as a user message but the harness wrote it, so readers
 * that look for what a person said leave it out. The rest of the id is unique.
 */
export const STOP_HOOK_CONTINUATION_MESSAGE_ID_PREFIX =
  'stop-hook-continuation:';

/**
 * Id prefix of the notice stored right after a message ambient mode held in
 * an app session. Only the session worker writes ids under it; clients read
 * the rest of the id as the held message's id.
 */
export const AMBIENT_HELD_NOTICE_ID_PREFIX = 'ambient-held:';

/**
 * Chat settings catalog operation id for proposing an update to the active
 * Factory Environment's setup script from inside a session.
 */
export const UPDATE_SANDBOX_ENVIRONMENT_OPERATION_ID =
  'resource.sandboxEnvironment.update';
