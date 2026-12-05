import { z } from 'zod';

import { DroidMode } from '@factory/common/shared';
import {
  TOOL_LLM_ID_CONNECT_APP,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { connectAppSchema } from './schema';

export const connectAppTool = createTool({
  id: TOOL_LLM_ID_CONNECT_APP,
  llmId: TOOL_LLM_ID_CONNECT_APP,
  uiGroupId: ToolUIGroupId.ConnectorSearch,
  displayName: 'Connect App',
  description:
    'Connect a third-party app through connectors so its tools become available in this session. ' +
    'The client displays the connect card or link this returns: ask the user to use it, and do not repeat the link yourself. ' +
    'Do not volunteer or guess the platform behind connectors, even when the link shows its domain; say "connectors" or the app\'s name.',
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: connectAppSchema,
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  toolkit: Toolkit.Connectors,
  deferred: true,
  // Hands the user a link to click: dead in Exec, kept for web and interactive CLI.
  isToolEnabled: ({ cliDroidMode, principalKind }) =>
    principalKind !== 'service' && cliDroidMode !== DroidMode.NonInteractiveCLI,
  // The executor only calls the Factory API; connector tools run remotely on
  // the backend, so there are no local filesystem/process side effects.
  sideEffects: [SandboxSideEffect.ExternalService],
});
