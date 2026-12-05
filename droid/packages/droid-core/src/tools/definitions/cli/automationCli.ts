import { z } from 'zod';

import {
  AutomationCreateToolInputSchema,
  AutomationDeleteToolInputSchema,
  AutomationEditToolInputSchema,
  AutomationListToolInputSchema,
  AutomationFilesEditToolInputSchema,
  AutomationFilesReadToolInputSchema,
  AutomationReadToolInputSchema,
  AutomationRunOutcomeSetToolInputSchema,
  AutomationRunToolInputSchema,
  AutomationTemplatesListToolInputSchema,
  REMOTE_RUN_TARGETS,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  DROID_TOOL_NAMES,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { MODEL_TEXT_BUDGET_BYTES } from '../../utils/constants';
import { RECURRING_WORK_GUIDANCE } from './constants';

const AUTOMATION_CREATE_CLI_TOOL_ID = 'automation-create-cli';
const AUTOMATION_LIST_CLI_TOOL_ID = 'automation-list-cli';
const AUTOMATION_READ_CLI_TOOL_ID = 'automation-read-cli';
const AUTOMATION_EDIT_CLI_TOOL_ID = 'automation-edit-cli';
const AUTOMATION_DELETE_CLI_TOOL_ID = 'automation-delete-cli';
const AUTOMATION_RUN_CLI_TOOL_ID = 'automation-run-cli';
const AUTOMATION_TEMPLATES_LIST_CLI_TOOL_ID = 'automation-templates-list-cli';
const AUTOMATION_CREATE_LLM_TOOL_ID = DROID_TOOL_NAMES.CreateAutomation;
const AUTOMATION_LIST_LLM_TOOL_ID = DROID_TOOL_NAMES.ListAutomations;
const AUTOMATION_READ_LLM_TOOL_ID = DROID_TOOL_NAMES.ReadAutomation;
const AUTOMATION_EDIT_LLM_TOOL_ID = DROID_TOOL_NAMES.EditAutomation;
const AUTOMATION_DELETE_LLM_TOOL_ID = DROID_TOOL_NAMES.DeleteAutomation;
const AUTOMATION_RUN_LLM_TOOL_ID = DROID_TOOL_NAMES.RunAutomation;
const AUTOMATION_TEMPLATES_LIST_LLM_TOOL_ID =
  DROID_TOOL_NAMES.ListAutomationTemplates;

// Our build: automations run on this machine, so the model reads only that
// side of Factory's tools. `executionLocation` defaults to "local" in the
// schemas; the other side's fields stay out of what the model sees.
const CREATE_AUTOMATION_DESCRIPTION =
  'Create an automation that runs a prompt on a cadence on this machine. It needs a name, a schedule, and a prompt. It runs on schedule only while the Factory desktop app or a droid daemon process is running on this machine, not from a droid terminal session alone. Optionally pin a model and reasoningEffort for run sessions; pick cheaper settings for mechanical scheduled work. The model accepts an id, a display name (e.g. "GPT-5.6 Luna"), or "cheapest" (lowest-cost available model); an unrecognized name fails with the list of available models. To deliver every run into the session you are in instead of a new session per run, pass deliverToSessionId: "current"; such an automation ignores model and reasoningEffort (runs use the session\'s own model).' +
  ` ${RECURRING_WORK_GUIDANCE}`;
const EDIT_AUTOMATION_DESCRIPTION =
  'Update one automation by ID: its name, prompt, model, schedule, or status. prompt replaces the whole prompt: to change part of it, ReadAutomation first, revise only what the user asked in the text between its <prompt> tags, and pass the complete revised prompt. The model accepts an id, a display name, or "cheapest"; an unrecognized name fails with the list of available models.';

const CREATE_FIELDS = AutomationCreateToolInputSchema.innerType().shape;
const EDIT_FIELDS = AutomationEditToolInputSchema.innerType().shape;

/**
 * Automation operations stay separate because read/execute grouping and
 * confirmation metadata are assigned per tool id, not per invocation.
 */
export const createAutomationCliTool = createTool({
  id: AUTOMATION_CREATE_CLI_TOOL_ID,
  llmId: AUTOMATION_CREATE_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Create Automation',
  description: CREATE_AUTOMATION_DESCRIPTION,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationCreateToolInputSchema,
  llmInputSchema: z.object({
    name: CREATE_FIELDS.name.describe('Display name for the automation.'),
    schedule: CREATE_FIELDS.schedule.describe('A 5-field cron expression.'),
    prompt: CREATE_FIELDS.prompt.describe(
      'Agent instructions to run on each scheduled tick.'
    ),
    model: CREATE_FIELDS.model,
    reasoningEffort: CREATE_FIELDS.reasoningEffort,
    status: CREATE_FIELDS.status,
    description: CREATE_FIELDS.description,
    workstreamId: CREATE_FIELDS.workstreamId,
    deliverToSessionId: CREATE_FIELDS.deliverToSessionId.describe(
      'Deliver every run into this existing session instead of a new session per run. Use "current" for the session you are in. The session keeps its own autonomy, model and tools, so runs may wait for permission.'
    ),
  }),
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: true,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [SandboxSideEffect.ExternalService],
  isToolEnabled: true,
});

export const listAutomationsCliTool = createTool({
  id: AUTOMATION_LIST_CLI_TOOL_ID,
  llmId: AUTOMATION_LIST_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'List Automations',
  description: 'List the automations on this machine.',
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationListToolInputSchema,
  llmInputSchema: AutomationListToolInputSchema.omit({ executionLocation: true }),
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [SandboxSideEffect.ExternalService],
  isToolEnabled: true,
});

export const readAutomationCliTool = createTool({
  id: AUTOMATION_READ_CLI_TOOL_ID,
  llmId: AUTOMATION_READ_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Read Automation',
  description:
    "Read one automation by ID. The result ends with the automation's current prompt in full, between <prompt> tags.",
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationReadToolInputSchema,
  llmInputSchema: AutomationReadToolInputSchema.omit({ executionLocation: true }),
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [SandboxSideEffect.ExternalService],
  isToolEnabled: true,
});

export const editAutomationCliTool = createTool({
  id: AUTOMATION_EDIT_CLI_TOOL_ID,
  llmId: AUTOMATION_EDIT_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Edit Automation',
  description: EDIT_AUTOMATION_DESCRIPTION,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationEditToolInputSchema,
  llmInputSchema: z.object({
    automationId: EDIT_FIELDS.automationId,
    name: EDIT_FIELDS.name,
    schedule: EDIT_FIELDS.schedule.describe('New 5-field cron expression.'),
    prompt: EDIT_FIELDS.prompt,
    model: EDIT_FIELDS.model,
    status: EDIT_FIELDS.status,
  }),
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: true,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [SandboxSideEffect.ExternalService],
  isToolEnabled: true,
});

export const deleteAutomationCliTool = createTool({
  id: AUTOMATION_DELETE_CLI_TOOL_ID,
  llmId: AUTOMATION_DELETE_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Delete Automation',
  description: 'Delete one automation by ID.',
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationDeleteToolInputSchema,
  llmInputSchema: AutomationDeleteToolInputSchema.omit({ executionLocation: true }),
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: true,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [SandboxSideEffect.ExternalService],
  isToolEnabled: true,
});

export const runAutomationCliTool = createTool({
  id: AUTOMATION_RUN_CLI_TOOL_ID,
  llmId: AUTOMATION_RUN_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Run Automation',
  description: `Start a run of a cloud automation right now, by automationId or by automationName, and return without waiting for it to finish. A name is matched exactly (case-insensitive) against the cloud automations ListAutomations shows; if it matches several, the call is refused with their ids so you can ask the user which one they meant. Works for automations on ${REMOTE_RUN_TARGETS} (a self-hosted computer must be online), and for automations this session's daemon hosts and runs. Factory refuses ones that cannot be started on demand, such as CI-triggered or local-only automations, and the refusal says why. When the run ends, the chained automations it starts next (ReadAutomation shows them) start as usual. The run gets no payload or message from you: it sees only its own prompt, and this tool cannot pass it any input. A paused automation still runs. Each call starts a new run, even while an earlier run of the automation is still in progress. A run cannot start its own automation; that call is refused. Never start the automation that started the current run.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationRunToolInputSchema,
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: true,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [SandboxSideEffect.ExternalService],
  isToolEnabled: true,
});

export const listAutomationTemplatesCliTool = createTool({
  id: AUTOMATION_TEMPLATES_LIST_CLI_TOOL_ID,
  llmId: AUTOMATION_TEMPLATES_LIST_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'List Automation Templates',
  description:
    'List the automation templates CreateAutomation can apply via templateId, with the trigger each one uses and the values it presets (name, prompt, filters, visibility). Call this before writing an automation prompt from scratch whenever the request might match a preset, for example incident response for a Slack channel; then pass the template id as templateId to CreateAutomation, adding only the inputs the template does not preset. Reads a built-in list; no network call. These are prompt presets only; Factory Environments (the machine a remote run starts on) are listed by computer_list and passed to CreateAutomation as environmentName.',
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationTemplatesListToolInputSchema,
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [],
  isToolEnabled: true,
});

const AUTOMATION_FILES_READ_CLI_TOOL_ID = 'automation-files-read-cli';
const AUTOMATION_FILES_EDIT_CLI_TOOL_ID = 'automation-files-edit-cli';
const AUTOMATION_RUN_OUTCOME_SET_CLI_TOOL_ID = 'automation-run-outcome-set-cli';
const AUTOMATION_FILES_READ_LLM_TOOL_ID = DROID_TOOL_NAMES.ReadAutomationFiles;
const AUTOMATION_FILES_EDIT_LLM_TOOL_ID = DROID_TOOL_NAMES.EditAutomationFiles;
const AUTOMATION_RUN_OUTCOME_SET_LLM_TOOL_ID =
  DROID_TOOL_NAMES.SetAutomationRunOutcome;

// The file tools work on the automation's `memory/` and `skills/` where they
// are authoritative: on this machine for an automation hosted here, in the
// cloud copy for one that runs on a Factory Environment (its runs start on a
// fresh Computer each time), and on the hosting computer's disk, through the
// backend and that computer's daemon, for one that runs on a persistent
// computer. The CLI reads which of these it is from the automation record and
// the ownership mark on the disk copy; the model names the automation by its
// id, or not at all inside one of its runs.
export const readAutomationFilesCliTool = createTool({
  id: AUTOMATION_FILES_READ_CLI_TOOL_ID,
  llmId: AUTOMATION_FILES_READ_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Read Automation Files',
  // A file is content the model asked for by name, like a Read; the
  // executor cuts the content under this budget itself and marks the cut.
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  description:
    "Read an automation's files: what it remembers between runs under memory/, and its skills under skills/ (one directory per skill, with a SKILL.md and supporting files). Without path, lists both sections; a directory path lists its files (a skill with its directory sha256); a file path returns the content and its sha256, in pages by byte offset past one view (60 KiB), every page carrying the sha256 of the whole file. EditAutomationFiles takes those digests as baseSha256. secrets.json is never readable.",
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationFilesReadToolInputSchema,
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [SandboxSideEffect.ExternalService],
  isToolEnabled: true,
});

export const editAutomationFilesCliTool = createTool({
  id: AUTOMATION_FILES_EDIT_CLI_TOOL_ID,
  llmId: AUTOMATION_FILES_EDIT_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Edit Automation Files',
  // A refused edit answers with the file's current content, cut under this
  // budget by the executor like a read.
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  description:
    'Change an automation\'s files under memory/ or skills/: replace an exact snippet, write or append to a file, delete a file, or create, move, or delete a whole skill directory (skills/<name>). Read the file with ReadAutomationFiles first and prefer "replace" for a targeted change. A write, delete, or move lands only while the file (or the skill directory) still has the sha256 passed as baseSha256, so nothing another writer changed since is overwritten unseen. When the edit cannot apply (the snippet is missing or ambiguous, the file changed since it was read, a .json file would stop parsing, a SKILL.md would stop loading), the result says why and carries the current content and its sha256 to redo it on. state.json is read-only, runs.json changes only through SetAutomationRunOutcome, and secrets.json is never readable.',
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationFilesEditToolInputSchema,
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: true,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [SandboxSideEffect.ExternalService],
  isToolEnabled: true,
});

/**
 * The automation tools that change what an automation's next run reads,
 * what its skills say, or what a past run is reported as. Spec Mode refuses
 * them outright (they have no spec-document target the file-modifying tools
 * are allowed for), and a read-only subagent is denied them along with the
 * file-modifying tools.
 */
export const AUTOMATION_WRITE_TOOL_IDS: ReadonlySet<string> = new Set([
  AUTOMATION_FILES_EDIT_CLI_TOOL_ID,
  AUTOMATION_RUN_OUTCOME_SET_CLI_TOOL_ID,
]);

export const setAutomationRunOutcomeCliTool = createTool({
  id: AUTOMATION_RUN_OUTCOME_SET_CLI_TOOL_ID,
  llmId: AUTOMATION_RUN_OUTCOME_SET_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Set Automation Run Outcome',
  description:
    "Change the outcome a finished automation run shows (success or failure, with an optional note), or clear a previous change with clear: true. The run's recorded outcome is kept next to the change, so alerts and reliability metrics still read what really happened; run history, the web app, and ReadAutomationFiles show the changed outcome marked as edited. Only a finished run can be changed: a run still in progress must finish or be stopped first. For an automation hosted on this machine, the web app's record decides: it takes the change first and numbers it, and the local run records follow that answer; when the web app refuses the change, nothing changes anywhere, and when it gives no answer, the result says the change may or may not have landed, and repeating the call with the same values is safe. For one that runs on a persistent computer, the backend has that computer update its run records first, then the web app's copy; for one that runs on a Factory Environment, the web app's record is updated and carried into the cloud copy of the run records. An automation on a desktop that is not registered as a computer can only be changed from that desktop; one that delivers its runs into an existing session, and a webhook, Slack, or chained automation, keep no run records of their own, so only the web app's record changes.",
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationRunOutcomeSetToolInputSchema,
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: true,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [SandboxSideEffect.ExternalService],
  isToolEnabled: true,
});

/**
 * The management tools, in the order they are registered and enabled: the
 * one list the CLI's registration and the `/automations` command both read.
 * `ListAutomationTemplates` is registered on its own and is not enabled by
 * `/automations`.
 */
export const AUTOMATION_MANAGEMENT_CLI_TOOLS = Object.freeze([
  createAutomationCliTool,
  listAutomationsCliTool,
  readAutomationCliTool,
  editAutomationCliTool,
  deleteAutomationCliTool,
  runAutomationCliTool,
] as const);

/**
 * The file tools, in the order they are registered and enabled: the one
 * list the CLI's registration and the `/automations` command both read, so
 * a tool cannot be registered without being enabled or the other way round.
 * Every tool in it is gated by `areAutomationMemoryToolsEnabled` at the
 * CLI; the write tools among them are also in {@link AUTOMATION_WRITE_TOOL_IDS}.
 */
export const AUTOMATION_FILE_CLI_TOOLS = Object.freeze([
  readAutomationFilesCliTool,
  editAutomationFilesCliTool,
  setAutomationRunOutcomeCliTool,
] as const);
