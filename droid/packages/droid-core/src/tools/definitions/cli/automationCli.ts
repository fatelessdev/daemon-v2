import { z } from 'zod';

import {
  AutomationCreateToolInputSchema,
  AutomationDeleteToolInputSchema,
  AutomationEditToolInputSchema,
  AutomationListToolInputSchema,
  AutomationReadToolInputSchema,
  AutomationRunToolInputSchema,
  AutomationTemplatesListToolInputSchema,
  REMOTE_RUN_TARGETS,
} from '@factory/droid-sdk-core/protocol/droid';
import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

const AUTOMATION_CREATE_CLI_TOOL_ID = 'automation-create-cli';
const AUTOMATION_LIST_CLI_TOOL_ID = 'automation-list-cli';
const AUTOMATION_READ_CLI_TOOL_ID = 'automation-read-cli';
const AUTOMATION_EDIT_CLI_TOOL_ID = 'automation-edit-cli';
const AUTOMATION_DELETE_CLI_TOOL_ID = 'automation-delete-cli';
const AUTOMATION_RUN_CLI_TOOL_ID = 'automation-run-cli';
const AUTOMATION_TEMPLATES_LIST_CLI_TOOL_ID = 'automation-templates-list-cli';
const AUTOMATION_CREATE_LLM_TOOL_ID = 'CreateAutomation';
const AUTOMATION_LIST_LLM_TOOL_ID = 'ListAutomations';
const AUTOMATION_READ_LLM_TOOL_ID = 'ReadAutomation';
const AUTOMATION_EDIT_LLM_TOOL_ID = 'EditAutomation';
const AUTOMATION_DELETE_LLM_TOOL_ID = 'DeleteAutomation';
const AUTOMATION_RUN_LLM_TOOL_ID = 'RunAutomation';
const AUTOMATION_TEMPLATES_LIST_LLM_TOOL_ID = 'ListAutomationTemplates';

const CREATE_AUTOMATION_DESCRIPTION = `Create an automation. trigger="schedule" (the default) runs on a cadence and needs a schedule; trigger="webhook" runs when an HTTP POST reaches the automation's own receiver URL, takes an optional payloadRegex filter, and is remote-only; trigger="slack" runs when a message is posted in the given Slack channels (slackChannels by name or id, slackChannelPatterns for wildcard rules, plus optional messageSource, keywords, excludedKeywords, and excludedAuthors filters); trigger="automation" (a chained automation) runs only when a run of one of the automations in its triggeredByAutomationIds ends, completed or failed, and is remote-only, targeting ${REMOTE_RUN_TARGETS}. triggeredByAutomationIds is accepted on any remote create (schedule, webhook, Slack, or automation): up to 5 schedule, webhook, or chained cloud automations with the same owner that the user can edit (not CI or Slack; no loops; each source can start at most 5 automations). To run B after A, create B with triggeredByAutomationIds=[A], using trigger="automation" when B should run only after A; a scheduled, webhook, or Slack B keeps its own trigger and also runs after A. A itself is not edited. Any such automation that targets ${REMOTE_RUN_TARGETS} can follow others; one that lives only on an unregistered local machine cannot. For a Slack automation, have the user choose the channels first: tell them in one line what the selection is for, then call this tool with only trigger="slack", executionLocation="remote", and chooseSlackChannels: true (plus an optional nameFilter). That call creates nothing: in the interactive terminal it opens a channel picker and returns the user's selection; elsewhere it returns the channels the Factory Slack app can see, and you confirm the channel set with the user in text. Then create with the chosen ids as slackChannels. Never infer a channel. Call ListAutomationTemplates when the request might match a prompt preset. templateId="incident-response" applies the Incident Response preset (name, prompt, messageSource "bots", sessionPrivacy "team"; explicit inputs override). executionLocation applies to trigger="schedule" only: "local" for this machine, "remote" for ${REMOTE_RUN_TARGETS}. A local automation runs on schedule only while the Factory desktop app or a droid daemon process is running on this machine, not from a droid terminal session alone, and never on a Droid Computer or other Factory-provisioned machine; offer "remote" when neither applies. Webhook, Slack, and automation-triggered automations are always remote, so never ask the user where one of those should run; pass executionLocation="remote". Remote scheduled automations also fire once immediately, while webhook, Slack, and automation-triggered automations wait for their first delivery, message, or upstream run. Target the remote computer by computerName (see ListComputers) or computerId; every remote automation, Slack included, needs a run target. Any of them can instead start every run on a fresh computer provisioned from a Factory Environment: pass environmentName (or environmentId; ListComputers lists environments). When the user asks to use a template in the sense of a machine, image, or environment (for example "factory-eng"), they mean a Factory Environment, not templateId. To run a remote automation of any trigger (schedule, webhook, Slack, or chained) as a service account (Manager role or higher), pass runAsServiceAccountName (or runAsServiceAccountId; see ListServiceAccounts) and target either one of that service account's computers by computerName or computerId (ListComputers with serviceAccountName / serviceAccountId) or a Factory Environment by environmentName / environmentId (each run then provisions its fresh computer as the service account); such an automation defaults to privacyLevel "organization" and sessionPrivacy "team", matching the web app, so tell the user that before confirming and pass privacyLevel / sessionPrivacy to override. Webhook creates return the receiver URL and its secret exactly once — relay both to the user verbatim, because the secret is never retrievable afterwards. Optionally pin a model and reasoningEffort for run sessions; pick cheaper settings for mechanical scheduled work. The model accepts an id, a display name (e.g. "GPT-5.6 Luna"), or "cheapest" (lowest-cost available model); an unrecognized name fails with the list of available models.`;
const CREATE_AUTOMATION_SESSION_DELIVERY_NOTE =
  ' To deliver every run into one existing session instead of a new session per run, pass deliverToSessionId ("current" for the session you are in): the automation runs wherever that session lives, so executionLocation is derived from it and no computer or Factory Environment may be named. A shared-session automation ignores model and reasoningEffort (runs use the session\'s own model), and it cannot be a chain source: it cannot appear in another automation\'s triggeredByAutomationIds.';
const EDIT_AUTOMATION_DESCRIPTION = `Update one automation by ID. Local supports name, prompt, model, schedule, and status; remote supports name, prompt, model, reasoningEffort, status, schedule, description, and computer. prompt replaces the whole prompt: to change part of it, ReadAutomation first, revise only what the user asked in the text between its <prompt> tags, and pass the complete revised prompt. Remote schedule, webhook, Slack, and automation-triggered (chained) automations additionally support triggeredByAutomationIds (the full replacement list of cloud automations whose runs start it; an empty array clears it, so ReadAutomation first and keep the entries the user did not ask to drop); the automation must target ${REMOTE_RUN_TARGETS}, and CI automations never accept it. Remote webhook automations additionally support payloadRegex (empty string clears the filter) and rotateWebhookSecret, which invalidates the current secret at once and returns the replacement exactly once. Remote Slack automations additionally support add/remove of channels (addSlackChannels / removeSlackChannels, by name or id; to have the user change them, first call this tool with chooseSlackChannels: true and no update field, which edits nothing: in the interactive terminal it opens a channel picker with the automation's current channels selected and reports the channels added and removed, elsewhere it lists the channels the Factory Slack app can see with the current ones marked for you to confirm with the user in text; then apply the change with addSlackChannels / removeSlackChannels), channel patterns, keywords, excluded keywords, and excluded senders, plus messageSource; entries not named are kept, a removal must name a configured entry, and a prompt edit updates the Slack prompt as well. Use ReadAutomation first to see the current lists. The model accepts an id, a display name, or "cheapest"; an unrecognized name fails with the list of available models.`;
const EDIT_AUTOMATION_SESSION_DELIVERY_NOTE =
  ' A remote shared-session automation (one created with deliverToSessionId) can move to another session of the same kind with deliverToSessionId, but cannot stop delivering into a session; it ignores model and reasoningEffort, and cannot be a chain source.';

interface AutomationCliToolOptions {
  /** The org has AutomationSharedSessionDelivery on. */
  sharedSessionDelivery?: boolean;
}

/**
 * Off-flag guard for deliverToSessionId: the field is also left out of the
 * schema the model sees, so this only catches a caller holding a stale one.
 */
function rejectSessionDelivery(
  data: { deliverToSessionId?: string },
  ctx: z.RefinementCtx
): void {
  if (data.deliverToSessionId !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['deliverToSessionId'],
      message: 'deliverToSessionId is not available for this organization.',
    });
  }
}

/**
 * Automation operations stay separate because read/execute grouping and
 * confirmation metadata are assigned per tool id, not per invocation.
 */
export function buildCreateAutomationCliTool({
  sharedSessionDelivery = false,
}: AutomationCliToolOptions = {}) {
  return createTool({
    id: AUTOMATION_CREATE_CLI_TOOL_ID,
    llmId: AUTOMATION_CREATE_LLM_TOOL_ID,
    uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
    displayName: 'Create Automation',
    description: sharedSessionDelivery
      ? CREATE_AUTOMATION_DESCRIPTION + CREATE_AUTOMATION_SESSION_DELIVERY_NOTE
      : CREATE_AUTOMATION_DESCRIPTION,
    executionLocation: ToolExecutionLocation.Client,
    inputSchema: sharedSessionDelivery
      ? AutomationCreateToolInputSchema
      : AutomationCreateToolInputSchema.superRefine(rejectSessionDelivery),
    llmInputSchema: sharedSessionDelivery
      ? AutomationCreateToolInputSchema.innerType().omit({
          executionTemplateId: true,
          executionTemplateName: true,
        })
      : AutomationCreateToolInputSchema.innerType().omit({
          deliverToSessionId: true,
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
}

export const createAutomationCliTool = buildCreateAutomationCliTool();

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
    'Read one automation by ID from this machine (executionLocation="local") or the cloud (executionLocation="remote"). The result ends with the automation\'s current prompt in full, between <prompt> tags. Reading a webhook automation also reports its payload filter and its most recent deliveries, which is how you find out why a delivery did not start a run. Reading a Slack automation lists its channels (with ids), channel patterns, keywords, and exclusions in full. A remote read names the chained automations this one starts next and, for any non-CI automation, the automations it is triggered by (the current triggeredByAutomationIds, which an edit replaces in full).',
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

export function buildEditAutomationCliTool({
  sharedSessionDelivery = false,
}: AutomationCliToolOptions = {}) {
  return createTool({
    id: AUTOMATION_EDIT_CLI_TOOL_ID,
    llmId: AUTOMATION_EDIT_LLM_TOOL_ID,
    uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
    displayName: 'Edit Automation',
    description: sharedSessionDelivery
      ? EDIT_AUTOMATION_DESCRIPTION + EDIT_AUTOMATION_SESSION_DELIVERY_NOTE
      : EDIT_AUTOMATION_DESCRIPTION,
    executionLocation: ToolExecutionLocation.Client,
    inputSchema: sharedSessionDelivery
      ? AutomationEditToolInputSchema
      : AutomationEditToolInputSchema.superRefine(rejectSessionDelivery),
    llmInputSchema: sharedSessionDelivery
      ? undefined
      : AutomationEditToolInputSchema.innerType().omit({
          deliverToSessionId: true,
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
}

export const editAutomationCliTool = buildEditAutomationCliTool();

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
  description:
    'Start a run of a cloud automation right now, by automationId or by automationName, and return without waiting for it to finish. A name is matched exactly (case-insensitive) against the cloud automations ListAutomations shows; if it matches several, the call is refused with their ids so you can ask the user which one they meant. Works for scheduled, webhook, and automation-triggered automations that run on a droid computer, a Factory Environment, or a self-hosted (BYOM) computer that is online; refuses local-only automations and CI- or Slack-triggered ones. When the run ends, the chained automations it starts next (ReadAutomation shows them) start as usual. The run gets no payload or message from you: it sees only its own prompt, and this tool cannot pass it any input. A paused automation still runs. If the automation is already running, the call is skipped rather than failed; do not retry it immediately. Never start the automation that started the current run.',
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
    'List the automation templates CreateAutomation can apply via templateId, with the trigger each one uses and the values it presets (name, prompt, filters, visibility). Call this before writing an automation prompt from scratch whenever the request might match a preset, for example incident response for a Slack channel; then pass the template id as templateId to CreateAutomation, adding only the inputs the template does not preset. Reads a built-in list; no network call. These are prompt presets only; Factory Environments (the machine a remote run starts on) are listed by ListComputers and passed to CreateAutomation as environmentName.',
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
