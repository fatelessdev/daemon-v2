import { z } from 'zod';

import { FileEditToolProfile } from '@factory/common/settings';
import {
  ToolExecutionLocation,
  TOOL_LLM_ID_CREATE,
  CreateToolResultSchema,
} from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { createCliSchema } from './schema';

export const createCliTool = createTool({
  id: 'create-cli',
  llmId: TOOL_LLM_ID_CREATE,
  uiGroupId: ToolUIGroupId.EditFile,
  displayName: 'Create',
  description:
    "Writes a file to the local filesystem, overwriting if one exists.\n\nWhen to use: creating a new file, or fully replacing one you've already Read. For partial changes, use Edit instead.",
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: createCliSchema,
  outputSchemas: {
    result: z.string().describe('The result of the create operation'),
  },
  streamingSchemas: {
    result: {
      content: z.string(),
      parsedContent: CreateToolResultSchema,
    },
  },
  outputTransform: (output: unknown) => {
    let json = output;
    if (typeof output === 'string') {
      try {
        json = JSON.parse(output);
      } catch (error) {
        logWarn('Failed to parse create CLI output as JSON', { cause: error });
        return output;
      }
    }
    const parsed = CreateToolResultSchema.safeParse(json);
    if (!parsed.success) {
      return typeof output === 'string' ? output : JSON.stringify(output);
    }

    const result = parsed.data;
    const message =
      'linesAdded' in result
        ? `The file ${result.file_path} has been updated successfully (+${result.linesAdded} -${result.linesRemoved} lines).`
        : `The file ${result.file_path} has been created successfully.`;
    return result.systemReminder
      ? `${message}\n\n${result.systemReminder}`
      : message;
  },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.FilesystemWrite],
  toolkit: Toolkit.Base,
  isToolEnabled: ({ fileEditToolProfile = FileEditToolProfile.CreateEdit }) =>
    fileEditToolProfile === FileEditToolProfile.CreateEdit,
});
