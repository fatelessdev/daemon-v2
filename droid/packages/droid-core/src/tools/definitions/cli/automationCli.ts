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

const CREATE_AUTOMATION_DESCRIPTION = `Create an automation. trigger="schedule" (the default) runs on a cadence and needs a schedule; trigger="webhook" runs when an HTTP POST reaches the automation's own receiver URL, takes an optional payloadRegex filter (a JavaScript regex matched with RE2; the field description has the limits and the ordered-match example), and is remote-only; trigger="slack" runs when a message is posted in the given Slack channels (slackChannels by name or id, slackChannelPatterns for wildcard rules), or on an emoji reaction, plus optional triggerOn, reactionEmojis, keywords, excludedKeywords, and excludedAuthors; trigger="automation" (a chained automation) runs only when a run of one of the automations in its triggeredByAutomationIds ends, completed or failed, and is remote-only, targeting ${REMOTE_RUN_TARGETS}. triggeredByAutomationIds is accepted on any remote create (schedule, webhook, Slack, or automation): up to 5 schedule, webhook, Slack, or chained cloud automations with the same owner that the user can edit (not CI; no cycles; each source can start at most 5 automations). To run B after A, create B with triggeredByAutomationIds=[A], using trigger="automation" when B should run only after A; a scheduled, webhook, or Slack B keeps its own trigger and also runs after A. A itself is not edited. Any such automation that targets ${REMOTE_RUN_TARGETS} can follow others; one that lives only on an unregistered local machine cannot. For a Slack automation, have the user choose the channels first: tell them in one line what the selection is for, then call this tool with only trigger="slack", executionLocation="remote", and chooseSlackChannels: true (plus an optional nameFilter). That call creates nothing: in the interactive terminal it opens a channel picker and returns the user's selection; elsewhere it returns the channels the Factory Slack app can see, and you confirm the channel set with the user in text. Then create with the chosen ids as slackChannels. Never infer a channel. Call ListAutomationTemplates when the request might match a prompt preset. templateId="incident-response" applies the Incident Response preset (name, prompt, triggerOn ["bot_messages"], sessionPrivacy "team"; explicit inputs override). executionLocation applies to trigger="schedule" only: "local" for this machine, "remote" for ${REMOTE_RUN_TARGETS}. A local automation runs on schedule only while the Factory desktop app or a droid daemon process is running on this machine, not from a droid terminal session alone, and never on a Droid Computer or other Factory-provisioned machine; offer "remote" when neither applies. Webhook, Slack, and automation-triggered automations are always remote, so never ask the user where one of those should run; pass executionLocation="remote". Remote scheduled automations also fire once immediately, while webhook, Slack, and automation-triggered automations wait for their first delivery, message, or upstream run. Target the remote computer by computerName (see computer_list) or computerId; every remote automation, Slack included, needs a run target. Any of them can instead start every run on a fresh computer provisioned from a Factory Environment: pass environmentName (or environmentId; computer_list lists environments). When the user asks to use a template in the sense of a machine, image, or environment (for example "factory-eng"), they mean a Factory Environment, not templateId. To run a remote automation of any trigger (schedule, webhook, Slack, or chained) as a service account or an agent profile, pass its name as runAsServiceAccountName (or the account's id as runAsServiceAccountId; computer_service_accounts_list shows the ones the user may run as, whatever their role) and target either one of that account's computers by computerName or computerId (computer_list with serviceAccountName / serviceAccountId) or a Factory Environment by environmentName / environmentId (each run then provisions its fresh computer as the account). An agent profile lends the runs its service account, credentials and connectors, not its model, instructions or computer. Such an automation defaults to privacyLevel "organization" and sessionPrivacy "team", matching the web app, so tell the user that before confirming and pass privacyLevel / sessionPrivacy to override. Webhook creates return the receiver URL and its secret exactly once — relay both to the user verbatim, because the secret is never retrievable afterwards. Optionally pin a model and reasoningEffort for run sessions; pick cheaper settings for mechanical scheduled work. The model accepts an id, a display name (e.g. "GPT-5.6 Luna"), or "cheapest" (lowest-cost available model); an unrecognized name fails with the list of available models.`;
const CREATE_AUTOMATION_SESSION_DELIVERY_NOTE = ` ${RECURRING_WORK_GUIDANCE} A shared-session automation (one created with deliverToSessionId) takes its executionLocation from the session, ignores model and reasoningEffort, and cannot be a chain source: it cannot appear in another automation's triggeredByAutomationIds.`;
const EDIT_AUTOMATION_DESCRIPTION = `Update one automation by ID. Local supports name, prompt, model, schedule, and status; remote supports name, prompt, model, reasoningEffort, status, schedule, description, and computer. prompt replaces the whole prompt: to change part of it, ReadAutomation first, revise only what the user asked in the text between its <prompt> tags, and pass the complete revised prompt. Remote schedule, webhook, Slack, and automation-triggered (chained) automations additionally support triggeredByAutomationIds (the full replacement list of cloud automations whose runs start it; an empty array clears it, so ReadAutomation first and keep the entries the user did not ask to drop); the automation must target ${REMOTE_RUN_TARGETS}, and CI automations never accept it. Remote webhook automations additionally support payloadRegex (empty string clears the filter; a JavaScript regex matched with RE2, with the limits and the ordered-match example in the field description) and rotateWebhookSecret, which invalidates the current secret at once and returns the replacement exactly once. Remote Slack automations additionally support add/remove of channels (addSlackChannels / removeSlackChannels, by name or id; to have the user change them, first call this tool with chooseSlackChannels: true and no update field, which edits nothing: in the interactive terminal it opens a channel picker with the automation's current channels selected and reports the channels added and removed, elsewhere it lists the channels the Factory Slack app can see with the current ones marked for you to confirm with the user in text; then apply the change with addSlackChannels / removeSlackChannels), channel patterns, keywords, excluded keywords, excluded senders, and reaction emojis (addReactionEmojis / removeReactionEmojis), plus triggerOn and messageSource; entries not named are kept, a removal must name a configured entry, and a prompt edit updates the Slack prompt as well. Use ReadAutomation first to see the current lists. The model accepts an id, a display name, or "cheapest"; an unrecognized name fails with the list of available models.`;
const EDIT_AUTOMATION_SESSION_DELIVERY_NOTE =
  ' A remote shared-session automation (one created with deliverToSessionId) can move to another session of the same kind with deliverToSessionId, but cannot stop delivering into a session; it ignores model and reasoningEffort, and cannot be a chain source.';

/**
 * Automation operations stay separate because read/execute grouping and
 * confirmation metadata are assigned per tool id, not per invocation.
 */
export const createAutomationCliTool = createTool({
  id: AUTOMATION_CREATE_CLI_TOOL_ID,
  llmId: AUTOMATION_CREATE_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Create Automation',
  description:
    CREATE_AUTOMATION_DESCRIPTION + CREATE_AUTOMATION_SESSION_DELIVERY_NOTE,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationCreateToolInputSchema,
  llmInputSchema: AutomationCreateToolInputSchema.innerType().omit({
    executionTemplateId: true,
    executionTemplateName: true,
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
  description:
    'List automations from this machine (executionLocation="local", scheduled only) or cloud automations (executionLocation="remote": scheduled, webhook-triggered, Slack-triggered, and automation-triggered). Each remote row names the automations it starts next, if any. A row marked delivers:this-session delivers its runs into the current session; delivers:<sessionId> names another session it delivers into.',
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationListToolInputSchema,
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
    'Read one automation by ID from this machine (executionLocation="local") or the cloud (executionLocation="remote"). The result ends with the automation\'s current prompt in full, between <prompt> tags. Reading a webhook automation also reports its payload filter and its most recent deliveries, which is how you find out why a delivery did not start a run. Every read also lists the automation\'s most recent runs, each with its failure reason and what that reason means, which is where to start when asked why runs failed, and says when the automation depends on a machine that must stay awake. Reading a Slack automation lists its channels (with ids), channel patterns, keywords, and exclusions in full. A remote read names the chained automations this one starts next and, for any non-CI automation, the automations it is triggered by (the current triggeredByAutomationIds, which an edit replaces in full).',
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationReadToolInputSchema,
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
  description:
    EDIT_AUTOMATION_DESCRIPTION + EDIT_AUTOMATION_SESSION_DELIVERY_NOTE,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationEditToolInputSchema,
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
  description:
    'Delete one automation by ID from this machine (executionLocation="local") or the cloud (executionLocation="remote"). Deleting a webhook automation also retires its receiver URL.',
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: AutomationDeleteToolInputSchema,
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
