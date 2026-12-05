import { ToolExecutionErrorType } from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import {
  DismissalRecordSchema,
  ProgressLogEntryType,
  SandboxOperationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { logInfo } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';

import { enforceSandboxFileAccessForPaths } from '@/sandbox/sandboxGuard';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import { getSessionService } from '@/services/SessionService';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  DismissHandoffItemsParams,
  DismissHandoffItemsResult,
} from '@factory/droid-core/tools/definitions';

/**
 * Executor for the dismiss_handoff_items tool (orchestrator).
 *
 * Allows orchestrator to explicitly dismiss handoff items from a worker
 * that don't require action, with required justification.
 *
 * Effects:
 * - Records dismissals in progress_log.jsonl for audit trail
 */
export class DismissHandoffItemsExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  DismissHandoffItemsResult,
  never,
  DismissHandoffItemsParams
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: DismissHandoffItemsParams
  ): AsyncGenerator<DraftToolFeedback<DismissHandoffItemsResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const { dismissals } = parameters;

    const sessionId = dependencies.sessionId;
    if (!sessionId) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        userError: 'No session ID available',
        llmError: 'Cannot dismiss handoff items without a session ID',
      };
      return;
    }

    const missionSessionId =
      getSessionService().getDecompMissionId() ?? sessionId;
    const missionFileService = getMissionFileService(missionSessionId);

    const missionPaths = missionFileService.getFilePaths();

    // Gate reads first: this tool reads mission state before its write guard,
    // so honor denyRead before any mission artifact is read back.
    const readDenial = await enforceSandboxFileAccessForPaths(
      [missionPaths.state],
      SandboxOperationType.Read,
      {
        toolCallId: dependencies.toolCallId ?? 'dismiss-handoff-items',
        toolName: 'DismissHandoffItems',
        toolInput: { count: dismissals.length },
        requestPermissionFn: dependencies.requestPermissionFn,
        abortSignal: dependencies.abortSignal,
      }
    );
    if (readDenial) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        userError: readDenial,
        llmError: readDenial,
      };
      return;
    }

    const exists = await missionFileService.missionExists();
    if (!exists) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        userError: 'Mission not found',
        llmError:
          'Mission directory does not exist. This tool is only available for orchestrator sessions with an active mission.',
      };
      return;
    }

    const state = await missionFileService.readState();
    if (!state) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        userError: 'Mission state not found',
        llmError: 'Could not read mission state.json',
      };
      return;
    }

    const sandboxDenial = await enforceSandboxFileAccessForPaths(
      [missionPaths.progressLog],
      SandboxOperationType.Write,
      {
        toolCallId: dependencies.toolCallId ?? 'dismiss-handoff-items',
        toolName: 'DismissHandoffItems',
        toolInput: { count: dismissals.length },
        requestPermissionFn: dependencies.requestPermissionFn,
        abortSignal: dependencies.abortSignal,
      }
    );
    if (sandboxDenial) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        userError: sandboxDenial,
        llmError: sandboxDenial,
      };
      return;
    }

    try {
      // Parse LLM input using zod schema
      const dismissalRecords = dismissals.map((d) =>
        DismissalRecordSchema.parse(d)
      );

      await missionFileService.appendProgressLog({
        timestamp: new Date().toISOString(),
        type: ProgressLogEntryType.HandoffItemsDismissed,
        dismissals: dismissalRecords,
      });
      logInfo('[DismissHandoffItems] Dismissed handoff items', {
        count: dismissals.length,
      });

      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: {
          dismissed: true,
          count: dismissals.length,
          message: `Dismissed ${dismissals.length} item(s). You may now call start_mission_run to continue.`,
        },
      };
    } catch (error) {
      logInfo('[DismissHandoffItems] Failed to dismiss items', {
        errorMessage: error instanceof Error ? error.message : String(error),
      });

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        userError: `Failed to dismiss items: ${error instanceof Error ? error.message : String(error)}`,
        llmError: `Failed to dismiss items: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
