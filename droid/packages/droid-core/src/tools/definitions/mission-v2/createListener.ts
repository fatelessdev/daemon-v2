import {
  ToolExecutionLocation,
  TOOL_LLM_ID_CREATE_LISTENER,
} from '@factory/droid-sdk-core/protocol/tools';

import {
  CreateListenerInputSchema,
  CreateListenerResultSchema,
} from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

export const createListenerTool = createTool({
  id: 'create-listener',
  llmId: TOOL_LLM_ID_CREATE_LISTENER,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Create Listener',
  description: `Create a listener in this workstream: a permanent agent that watches data sources and sends you items to hand to new agents.

The call writes a starter \`listeners/<slug>/listener.json\` into the workstream's shared space and spawns the listener, whose opening message tells it to set itself up with the user. Give a short \`name\` and the user's \`goal\`; pick \`target\` from the machine labels in the workstream brief, or omit it to use the default machine.

It returns the listener id (the listener's session id) and the folder slug. It never waits for setup to finish: tell the user to continue in the listener's chat. Each call creates a new listener, so use SendMessage to change an existing one.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: CreateListenerInputSchema,
  outputSchemas: {
    result: CreateListenerResultSchema,
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});
