import {
  ToolExecutionLocation,
  TOOL_LLM_ID_REQUEST_ATTENTION,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import {
  RequestAttentionInputSchema,
  RequestAttentionLlmInputSchema,
  RequestAttentionResultSchema,
} from './schema';

export const requestAttentionTool = createTool({
  id: 'request-attention',
  llmId: TOOL_LLM_ID_REQUEST_ATTENTION,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Request Attention',
  description: `Ask the human to look at a file in the workstream's shared folder, such as a plan or spec you wrote or changed and want reviewed. The app shows the file to the human, opened at the heading you name; you don't wait for them, so carry on or end your turn.

Pass a one-line \`note\` saying why, and a \`target\` of the form \`document://<path>\` or \`document://<path>#<heading>\`, where the path is the file's path in the shared folder and the heading is its anchor slug: the heading's text in lower case, punctuation removed, spaces as \`-\`, and \`-2\`, \`-3\` for repeats ("## Data migration" is \`data-migration\`). The file must exist. A heading the file doesn't have points at the top instead, and the result lists the headings it has.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: RequestAttentionInputSchema,
  llmInputSchema: RequestAttentionLlmInputSchema,
  outputSchemas: { result: RequestAttentionResultSchema },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [
    SandboxSideEffect.ExternalService,
    SandboxSideEffect.FilesystemRead,
  ],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});
