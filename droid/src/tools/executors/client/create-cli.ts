import * as path from 'path';

import { ToolExecutionErrorType } from '@factory/common/session';
import { CreateCliParams } from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { TOOL_LLM_ID_CREATE } from '@factory/droid-sdk-core/protocol/tools';
import { logException, Metrics } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { SKILL_CREATION_TITLE_MARKER } from '@factory/utils/skills';

import { FileDiffFormat, FileEditFailureKind } from '@/agent/file-edit/enums';
import {
  approvedWriteFor,
  failureKindToErrorType,
  validateFileForCreate,
  writeFileContent,
} from '@/agent/file-edit/utils';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getFileSnapshotService } from '@/services/snapshots/FileSnapshotService';
import { VSCodeIdeClient } from '@/services/VSCodeIdeClient';
import {
  fetchDiagnostics,
  formatDiagnosticsForSystemReminder,
} from '@/tools/executors/client/file-tools/diagnostics-utils';
import { checkProtectedWritePath } from '@/tools/executors/client/utils/protectedWritePath';
import {
  CliClientToolDependencies,
  CliClientSpecificToolDependencies,
} from '@/tools/types';
import { toFileDiffResult } from '@/utils/diffLinePayload';
import { queueDynamicContext } from '@/utils/dynamicContextDiscovery';
import { validateMissionFileContent } from '@/utils/missionFileValidation';

import type { CreateToolResult } from '@factory/droid-sdk-core/protocol/tools';

/**
 * Check if a file path is a skill file: SKILL.md in a .factory or
 * .factory-dev skills directory, or in an automation's own skills directory
 * (`.factory[-dev]/automations/<automation>/skills/<skill>/SKILL.md`).
 */
function isSkillFile(filePath: string): boolean {
  const normalized = path.normalize(filePath);
  // Match both .factory and .factory-dev, absolute and relative paths
  return /(^|[/\\])\.factory(-dev)?[/\\](?:automations[/\\][^/\\]+[/\\])?skills[/\\][^/\\]+[/\\]SKILL\.md$/i.test(
    normalized
  );
}

/**
 * Count a skill written from a skill-creation session (the marker in the
 * current session's title says so), whichever tool wrote it: the Create tool
 * for a project or personal skill, EditAutomationFiles for an automation's.
 */
export function recordSkillCreationSuccess(): void {
  const title = getSessionService().getSessionTitle();
  if (title?.includes(SKILL_CREATION_TITLE_MARKER)) {
    Metrics.addToCounter(Metric.SKILL_CREATE_SESSION_SUCCESS_COUNT, 1);
  }
}

export class CreateCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  CreateCliParams
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: CreateCliParams
  ): AsyncGenerator<DraftToolFeedback<string>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const { file_path: inputFilePath, content } = parameters;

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

    if (content === undefined || content === null) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'content is required',
        userError: 'Missing content parameter',
      };
      return;
    }

    const protectedError = checkProtectedWritePath(
      filePath,
      dependencies,
      'write to'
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
      const createValidation = await validateFileForCreate(filePath);
      if (!createValidation.success) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: createValidation.message,
          userError: createValidation.message,
        };
        return;
      }

      // If the target is a known on-disk mission artifact
      // (features.json / runtime-custom-models.json / handoffs/*.json / state.json),
      // enforce the mission artifact schema before persisting. Malformed
      // mission artifacts corrupt the scheduler (see issue #974), so we refuse
      // the write and return an actionable error for the LLM to self-correct.
      const missionValidation = validateMissionFileContent(filePath, content);
      if (!missionValidation.ok) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError:
            missionValidation.llmError ?? 'Mission artifact validation failed.',
          userError: 'Mission artifact validation failed',
        };
        return;
      }

      const writeResult = await writeFileContent({
        filePath,
        content,
        toolCallId: dependencies.toolCallId,
        ensureTrailingNewline: true,
        toolName: TOOL_LLM_ID_CREATE,
        // New files keep explicit model line endings. Existing files preserve
        // their line endings unless the model explicitly emits CRLF.
        lineEndingMode: 'auto',
        approved: approvedWriteFor(dependencies.approvedConfirmation, filePath),
      });

      if (!writeResult.success) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          // Validation failures (e.g. content not representable in the file's
          // native encoding on overwrite) are LLM-correctable.
          errorType: failureKindToErrorType(writeResult.failureKind),
          llmError: writeResult.message,
          userError:
            writeResult.failureKind === FileEditFailureKind.Approval
              ? 'Not applied: differs from what was approved'
              : 'Failed to write file',
        };
        return;
      }

      if (writeResult.diffFormat !== FileDiffFormat.Lines) {
        throw new MetaError('Create requires a structured line diff');
      }

      // The write target's directory rules ride with the create result, so
      // the model sees them before acting further in that directory.
      await queueDynamicContext({
        touchedDirs: [path.dirname(filePath)],
        scopedAllowReadPaths: dependencies.sandboxScopedReadPaths,
      });

      // Snapshot for rewind: on overwrite, stash the prior content so rewind
      // restores it; on fresh create, track the creation so rewind deletes it.
      const toolCallId = dependencies.toolCallId || 'unknown';
      void getFileSnapshotService()
        .captureToolFileChange(
          writeResult.wasNewFile
            ? {
                filePath,
                target: writeResult.target,
                toolCallId,
                operation: 'create',
              }
            : {
                filePath,
                content:
                  writeResult.oldContentBuffer ?? writeResult.oldContent ?? '',
                target: writeResult.target,
                toolCallId,
                operation: 'edit',
              }
        )
        .catch(() => {
          // Fire-and-forget: silently ignore snapshot errors
        });

      // Auto-register skills and open in IDE when a SKILL.md file is created
      if (isSkillFile(filePath)) {
        recordSkillCreationSuccess();

        try {
          // Refresh settings cache so the new skill is picked up
          getSettingsService().getManager().refresh();
        } catch (error) {
          logException(
            error,
            '[Tool] Failed to refresh settings after skill creation'
          );
        }

        // Open the skill file in the IDE
        if (dependencies.ideClient?.isConnected()) {
          try {
            const absolutePath = path.isAbsolute(filePath)
              ? filePath
              : path.resolve(filePath);
            if (dependencies.ideClient instanceof VSCodeIdeClient) {
              await dependencies.ideClient.openFile(absolutePath, false);
            } else {
              await dependencies.ideClient.callTool('openFile', {
                filePath: absolutePath,
                waitForSave: false,
              });
            }
          } catch (error) {
            logException(error, '[Tool] Failed to open skill file in IDE');
          }
        }
      }

      // Fetch diagnostics after file creation if IDE is available
      // Use fetchDiagnostics with retry logic for new files
      const diagnosticsAfter = await fetchDiagnostics(
        dependencies.ideClient,
        filePath,
        1, // maxRetries
        500 // delayMs
      );

      // For newly created files, all diagnostics are new
      const newDiagnostics = diagnosticsAfter;

      // Format system reminder if there are new errors
      const systemReminder = formatDiagnosticsForSystemReminder(
        newDiagnostics,
        filePath
      );

      const resultPayload: CreateToolResult = writeResult.wasNewFile
        ? {
            success: true,
            file_path: filePath,
            ...(systemReminder && { systemReminder }),
          }
        : toFileDiffResult({
            filePath,
            diffLines: writeResult.diffLines,
            systemReminder,
          });

      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: JSON.stringify(resultPayload),
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: `Error writing file: ${errorMessage}`,
        userError: 'Failed to write file',
      };
    }
  }
}
