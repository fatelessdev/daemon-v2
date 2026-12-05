import { z } from 'zod';

import { FileEditToolProfile } from '@factory/common/settings';
import {
  EditToolResultSchema,
  ToolExecutionLocation,
  TOOL_LLM_ID_EDIT,
} from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { editCliSchema } from './schema';

const TOOL_DESCRIPTION = `Performs exact string replacement in a file.

- You must Read the file in this conversation before editing.
- \`old_str\` must match the file exactly, including indentation, and be unique — the edit fails otherwise. Include enough surrounding context to make it unique.
- \`change_all: true\` replaces every occurrence instead.
- To create a new file, use the Create tool.`;

export const editCliTool = createTool({
  id: 'edit-cli',
  llmId: TOOL_LLM_ID_EDIT,
  uiGroupId: ToolUIGroupId.EditFile,
  displayName: 'Edit',
  description: TOOL_DESCRIPTION,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: editCliSchema,
  outputSchemas: {
    result: z.string().describe('The result of the edit operation'),
  },
  streamingSchemas: {
    result: {
      content: z.string(),
      parsedContent: EditToolResultSchema,
    },
  },
  outputTransform: (output: unknown) => {
    // Transform verbose diff output to a simple success message for the LLM
    let filePath: string | undefined;
    let systemReminder: string | undefined;

    if (typeof output === 'string') {
      try {
        const parsed = JSON.parse(output) as {
          file_path?: string;
          systemReminder?: string;
        };
        filePath = parsed.file_path;
        systemReminder = parsed.systemReminder;
      } catch (err) {
        // Not JSON
        logWarn('Failed to parse edit CLI output as JSON', { cause: err });
      }
    } else if (typeof output === 'object' && output !== null) {
      // Handle case where output is already an object (not stringified)
      const obj = output as { file_path?: string; systemReminder?: string };
      filePath = obj.file_path;
      systemReminder = obj.systemReminder;
    }

    const message = filePath
      ? `The file ${filePath} has been updated successfully.`
      : 'The file has been updated successfully.';
    return systemReminder ? `${message}\n\n${systemReminder}` : message;
  },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [
    SandboxSideEffect.FilesystemRead,
    SandboxSideEffect.FilesystemWrite,
  ],
  toolkit: Toolkit.Base,
  isToolEnabled: ({ fileEditToolProfile = FileEditToolProfile.CreateEdit }) =>
    fileEditToolProfile === FileEditToolProfile.CreateEdit,
});
