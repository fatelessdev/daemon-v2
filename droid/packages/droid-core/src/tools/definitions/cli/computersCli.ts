import { z } from 'zod';

import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

import { LIST_COMPUTERS_DESCRIPTION } from './constants';
import { listComputersSchema, listServiceAccountsSchema } from './schema';
import { createTool } from '../../create-tool';
import { Toolkit, ToolUIGroupId } from '../../enums';

const LIST_COMPUTERS_CLI_TOOL_ID = 'list-computers-cli';
const LIST_COMPUTERS_LLM_TOOL_ID = 'ListComputers';

export const listComputersCliTool = createTool({
  id: LIST_COMPUTERS_CLI_TOOL_ID,
  llmId: LIST_COMPUTERS_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'List Computers',
  description: LIST_COMPUTERS_DESCRIPTION,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: listComputersSchema,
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

const LIST_SERVICE_ACCOUNTS_CLI_TOOL_ID = 'list-service-accounts-cli';
const LIST_SERVICE_ACCOUNTS_LLM_TOOL_ID = 'ListServiceAccounts';

export const listServiceAccountsCliTool = createTool({
  id: LIST_SERVICE_ACCOUNTS_CLI_TOOL_ID,
  llmId: LIST_SERVICE_ACCOUNTS_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'List Service Accounts',
  description:
    "List the organization's service accounts (name, id, status). Requires Manager role or higher. Use it when the user wants an automation to run as a service account: pass the chosen account's name or id to ListComputers (serviceAccountName / serviceAccountId) to see its computers, then to CreateAutomation (runAsServiceAccountName / runAsServiceAccountId).",
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: listServiceAccountsSchema,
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
