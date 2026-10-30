import { z } from 'zod';

import { DroidMode } from '@factory/common/shared';
import {
  TOOL_LLM_ID_CONNECT_APP,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import { connectAppSchema } from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

export const connectAppTool = createTool({
  id: TOOL_LLM_ID_CONNECT_APP,
  llmId: TOOL_LLM_ID_CONNECT_APP,
  uiGroupId: ToolUIGroupId.ConnectorSearch,
  displayName: 'Connect App',
  description:
    'Connect a third-party connector so its tools become available in this session. This connects an app through the connector system; it does not connect or install an MCP server.\n' +
    '\n' +
    'Call with no arguments to list the slugs of every connector the user can connect (and which connectors are already connected); this mode returns slugs, not connect links.\n' +
    'Call with `app` set to a connector slug (e.g. "linear", "github", "notion") to get the connect link for that specific connector.\n' +
    '\n' +
    'Use this tool proactively: the unified tool list contains only connectors that are already connected, so when the task needs data or actions from a third-party app that is absent from it (including a link the user pasted), call this tool with no arguments to check what the organization offers before falling back to a browser, scraping, the shell, or a generic skill. If the app is offered, produce its connect link instead of reporting the app as unavailable.\n' +
    '\n' +
    "The client displays the returned link or connector card directly. Ask the user to use that displayed action, but do not repeat the raw link in your response. Once they confirm, that connector's tools appear in the unified tool list and can be loaded with ToolSearch. Do not assume an MCP server became available, and do not ask the user to connect a connector manually when this tool can produce the link.\n" +
    '\n' +
    'Do not proactively name or speculate about the platform that brokers connectors; refer to it as "connectors" or by the specific app name. Connect links may include the provider\'s domain; the client will display them as-is.',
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
