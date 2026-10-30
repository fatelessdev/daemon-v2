import { z } from 'zod';

import { FileEditToolProfile } from '@factory/common/settings';
import {
  ApplyPatchToolResultSchema,
  ToolExecutionLocation,
  TOOL_LLM_ID_APPLY_PATCH,
} from '@factory/droid-sdk-core/protocol/tools';

import { applyPatchCliSchema } from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { FileOperation } from '../../utils/enums';
import { APPLY_PATCH_TUI_DESC } from '../constants';

export const applyPatchCliTool = createTool({
  id: 'apply-patch-cli',
  llmId: TOOL_LLM_ID_APPLY_PATCH,
  uiGroupId: ToolUIGroupId.EditFile,
  displayName: 'Apply Patch',
  description: APPLY_PATCH_TUI_DESC,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: applyPatchCliSchema,
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [
    SandboxSideEffect.FilesystemRead,
    SandboxSideEffect.FilesystemWrite,
  ],
  outputSchemas: {
    result: z.string().describe('The result of the apply patch operation'),
  },
  streamingSchemas: {
    result: {
      content: z.string(),
      // The executor also includes legacy top-level fields from the first
      // applied file for older renderers.
      parsedContent: ApplyPatchToolResultSchema.passthrough(),
    },
  },
  outputTransform: (output: unknown) => {
    // For ApplyPatch, we want to provide a codex-style per-file summary
    const parsed = ApplyPatchToolResultSchema.safeParse(output);
    if (parsed.success) {
      const applied = parsed.data.files.filter((file) => !file.error);
      const failed = parsed.data.files.filter((file) => file.error);

      const summaryLines = applied.map((file) => {
        const code =
          file.display_operation === FileOperation.Create
            ? 'A'
            : file.display_operation === FileOperation.Delete
              ? 'D'
              : 'M';
        return file.moved_to
          ? `${code} ${file.file_path} -> ${file.moved_to}`
          : `${code} ${file.file_path}`;
      });
      const failureLines = failed.map(
        (file) => `${file.file_path}: ${file.error}`
      );
      const reminders = parsed.data.files
        .map((file) => file.systemReminder)
        .filter((reminder): reminder is string => Boolean(reminder));
      const message = [
        'Success. Applied changes to the following files:',
        ...summaryLines,
        ...(failureLines.length > 0
          ? ['Failed to apply (fix and resend only these):', ...failureLines]
          : []),
      ].join('\n');
      return reminders.length > 0
        ? `${message}\n\n${reminders.join('\n\n')}`
        : message;
    }
    // Fallback to string representation if structure is unexpected
    return typeof output === 'string' ? output : JSON.stringify(output);
  },
  toolkit: Toolkit.Base,
  isToolEnabled: ({ fileEditToolProfile = FileEditToolProfile.CreateEdit }) =>
    fileEditToolProfile === FileEditToolProfile.ApplyPatch,
});
