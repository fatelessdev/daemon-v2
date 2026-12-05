import {
  ToolExecutionLocation,
  TOOL_LLM_ID_READ,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { MODEL_TEXT_BUDGET_BYTES } from '../../utils/constants';
import { DEFAULT_READ_LIMIT } from './constants';
import {
  readCliResultSchema,
  readCliSchema,
  readCliStreamResultSchema,
} from './schema';

const READ_CLI_DESCRIPTION = `Read the contents of a file. A bare read of a long file may open as an outline of its declaration lines, numbered; then pass offset (and limit) to read the lines you need, up to ${DEFAULT_READ_LIMIT} per call. Short files return whole. Provide line_numbers=true to get lines as \`12→text\` when you need to cite, page, or check a line (an outline is numbered already); never re-read a file through cat -n, nl or sed for its numbers. Requires absolute file paths.
For image files (JPEG, PNG, GIF; a GIF returns its first frame) up to 5MB, returns the image content you can view and analyze directly; use image_quality="high" (~1MB, 2048px) when details matter. For PDF files up to 3MB, returns the document content.`;

export const readCliTool = createTool({
  id: 'read-cli',
  llmId: TOOL_LLM_ID_READ,
  uiGroupId: ToolUIGroupId.ViewFile,
  displayName: 'Read',
  description: READ_CLI_DESCRIPTION,
  executionLocation: ToolExecutionLocation.Client,
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  inputSchema: readCliSchema,
  outputSchemas: {
    result: readCliResultSchema,
  },
  streamingSchemas: {
    result: {
      content: readCliStreamResultSchema,
    },
  },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.FilesystemRead],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});
