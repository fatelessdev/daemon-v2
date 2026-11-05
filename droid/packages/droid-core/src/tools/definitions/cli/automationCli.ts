import { z } from 'zod';

import {
  AutomationCreateToolInputSchema,
  AutomationDeleteToolInputSchema,
  AutomationEditToolInputSchema,
  AutomationListToolInputSchema,
  AutomationReadToolInputSchema,
  AutomationRunToolInputSchema,
  AutomationTemplatesListToolInputSchema,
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

// Our build: automations run on this machine, so the model reads only that
// side of Factory's tools. `executionLocation` defaults to "local" in the
// schemas; the other side's fields stay out of what the model sees.
const CREATE_AUTOMATION_DESCRIPTION =
  'Create an automation that runs a prompt on a cadence on this machine. It needs a name, a schedule, and a prompt. It runs on schedule only while the Factory desktop app or a droid daemon process is running on this machine, not from a droid terminal session alone. Optionally pin a model and reasoningEffort for run sessions; pick cheaper settings for mechanical scheduled work. The model accepts an id, a display name (e.g. "GPT-5.6 Luna"), or "cheapest" (lowest-cost available model); an unrecognized name fails with the list of available models. To deliver every run into the session you are in instead of a new session per run, pass deliverToSessionId: "current"; such an automation ignores model and reasoningEffort (runs use the session\'s own model).';
const EDIT_AUTOMATION_DESCRIPTION =
  'Update one automation by ID: its name, prompt, model, schedule, or status. prompt replaces the whole prompt: to change part of it, ReadAutomation first, revise only what the user asked in the text between its <prompt> tags, and pass the complete revised prompt. The model accepts an id, a display name, or "cheapest"; an unrecognized name fails with the list of available models.';

const CREATE_FIELDS = AutomationCreateToolInputSchema.innerType().shape;
const EDIT_FIELDS = AutomationEditToolInputSchema.innerType().shape;

/**
 * Automation operations stay separate because read/execute grouping and
 * confirmation metadata are assigned per tool id, not per invocation.
 */
export function buildCreateAutomationCliTool() {
  return createTool({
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
}

export const createAutomationCliTool = buildCreateAutomationCliTool();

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

export function buildEditAutomationCliTool() {
  return createTool({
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
}

export const editAutomationCliTool = buildEditAutomationCliTool();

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
