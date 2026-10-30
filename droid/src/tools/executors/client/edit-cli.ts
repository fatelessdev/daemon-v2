import path from 'node:path';

import { ToolExecutionErrorType } from '@factory/common/session';
import { EditCliParams } from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { ToolAbortError } from '@factory/logging/errors';
import { getDiffLineStats } from '@factory/utils/text';

import { editFileWithDiff } from '@/agent/file-edit/edit';
import { FileEditFailureKind } from '@/agent/file-edit/enums';
import { failureKindToErrorType } from '@/agent/file-edit/utils';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getFileSnapshotService } from '@/services/snapshots/FileSnapshotService';
import {
  compareDiagnostics,
  fetchDiagnostics,
  formatDiagnosticsForSystemReminder,
} from '@/tools/executors/client/file-tools/diagnostics-utils';
import { checkProtectedWritePath } from '@/tools/executors/client/utils/protectedWritePath';
import {
  CliClientToolDependencies,
  CliClientSpecificToolDependencies,
} from '@/tools/types';
import { queueDynamicContext } from '@/utils/dynamicContextDiscovery';
import { validateMissionFileContent } from '@/utils/missionFileValidation';

import type { EditToolResult } from '@factory/droid-sdk-core/protocol/tools';

export class EditCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  EditCliParams
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: EditCliParams
  ): AsyncGenerator<DraftToolFeedback<string>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const {
      file_path: inputFilePath,
      old_str: oldStr,
      new_str: newStr,
      change_all: changeAll,
    } = parameters;

    if (!inputFilePath) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'file_path is required and must be a string',
        userError: 'Invalid file path provided',
      };
      return;
    }

    const filePath = path.resolve(getAgentWorkingDirectory(), inputFilePath);

    if (oldStr === undefined || oldStr === null) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'old_str is required',
        userError: 'Missing old_str parameter',
      };
      return;
    }

    if (newStr === undefined || newStr === null) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'new_str is required',
        userError: 'Missing new_str parameter',
      };
      return;
    }

    const protectedError = checkProtectedWritePath(
      filePath,
      dependencies,
      'edit'
    );
    if (protectedError) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        ...protectedError,
      };
      return;
    }

    try {
      // Fetch diagnostics before the edit if IDE is available
      const diagnosticsBefore = await fetchDiagnostics(
        dependencies.ideClient,
        filePath
      );

      const result = await editFileWithDiff({
        filePath,
        oldStr,
        newStr,
        changeAll,
        toolCallId: dependencies.toolCallId,
        // Schema-gate edits targeting known mission artifacts (features.json,
        // handoffs/*.json, etc.) so a malformed edit cannot corrupt the
        // scheduler's on-disk view. Non-mission paths pass through.
        validateContent: (content) =>
          validateMissionFileContent(filePath, content),
      });

      if (!result.success) {
        // `editFileWithDiff` tags LLM-correctable failures via `failureKind`
        // so they surface as `InvalidParameterLLMError` (matching
        // CreateCliExecutor / ApplyPatchExecutor) with an accurate,
        // actionable user message; any other failure stays
        // `ToolInternalError` with a generic message:
        // - `'validation'`: mission-artifact schema rejection.
        // - `'encoding'`: new_str has characters not representable in the
        //   file's original charset (the LLM-facing message says how to fix).
        const userError =
          result.failureKind === FileEditFailureKind.Validation
            ? 'Mission artifact validation failed'
            : result.failureKind === FileEditFailureKind.Encoding
              ? "Edit contains characters not supported by the file's encoding"
              : 'Failed to edit file';
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: failureKindToErrorType(result.failureKind),
          llmError: result.message,
          userError,
        };
        return;
      }

      // The edit target's directory rules ride with the edit result, so the
      // model sees them before acting further in that directory.
      await queueDynamicContext({
        touchedDirs: [path.dirname(filePath)],
        scopedAllowReadPaths: dependencies.sandboxScopedReadPaths,
      });

      // Capture OLD content snapshot for rewind (so we can restore to previous state)
      const snapshotContent = result.oldContentBuffer ?? result.oldContent;
      if (snapshotContent !== undefined) {
        void getFileSnapshotService()
          .captureToolFileChange({
            filePath,
            content: snapshotContent,
            toolCallId: dependencies.toolCallId || 'unknown',
            operation: 'edit',
          })
          .catch(() => {
            // Silently ignore snapshot failures - should not affect tool execution
          });
      }

      // Fetch diagnostics after the edit if IDE is available
      // Use fetchDiagnostics with retry logic
      const diagnosticsAfter = await fetchDiagnostics(
        dependencies.ideClient,
        filePath,
        1, // maxRetries
        500 // delayMs
      );

      // Compare diagnostics to find new errors
      const newDiagnostics = compareDiagnostics(
        diagnosticsBefore,
        diagnosticsAfter
      );

      // Format system reminder if there are new errors
      const systemReminder = formatDiagnosticsForSystemReminder(
        newDiagnostics,
        filePath
      );

      const { diffLines } = result;
      // Persist authoritative counts alongside the preview: the UI's stored
      // result is a compacted preview that may lose changed entries, so the
      // summary must never be re-derived from diffLines alone.
      const { additions, deletions } = getDiffLineStats(diffLines);

      const resultValue: EditToolResult = {
        success: true,
        file_path: filePath,
        diffLines,
        linesAdded: additions,
        linesRemoved: deletions,
      };
      if (systemReminder) {
        resultValue.systemReminder = systemReminder;
      }

      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: JSON.stringify(resultValue),
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: `Error editing file: ${errorMessage}`,
        userError: 'Failed to edit file',
      };
    }
  }
}
