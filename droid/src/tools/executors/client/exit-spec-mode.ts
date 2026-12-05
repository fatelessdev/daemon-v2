import * as fs from 'fs/promises';
import * as path from 'path';

import { ToolExecutionErrorType } from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import {
  SandboxOperationType,
  ToolConfirmationOutcome,
} from '@factory/droid-sdk-core/protocol/droid';
import { logError, Metrics } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { isNewSessionOutcome } from '@factory/utils';

import type { ExitSpecModeResult } from '@/agent/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { enforceSandboxFileAccess } from '@/sandbox/sandboxGuard';
import { getSettingsService } from '@/services/SettingsService';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import {
  calculateSpecFilePath,
  findNearestProjectFactoryDir,
  getUserFactoryDir,
  saveSpecFileAtPath,
} from '@/utils/factoryPaths';
import {
  getUnresolvedSpecOptionsLlmError,
  hasUnresolvedSpecOptions,
} from '@/utils/specPlanValidation';

// Metrics counter names
const METRICS = {
  SPEC_SAVED: 'spec_saved',
  SPEC_SAVE_FAILED: 'spec_save_failed',
} as const;

const AUTHORITATIVE_SPEC_INSTRUCTION =
  'It is the authoritative plan. Re-read it before continuing implementation.';

interface ExitSpecModeParameters {
  plan: string;
  title?: string;
}

async function detectTemplateSource(): Promise<'project' | 'user' | 'none'> {
  try {
    const projectFactoryDir = findNearestProjectFactoryDir(
      getAgentWorkingDirectory()
    );
    const projectTemplate = projectFactoryDir
      ? path.join(projectFactoryDir, 'SPEC_TEMPLATE.md')
      : null;
    if (projectTemplate) {
      await fs.access(projectTemplate);
      return 'project';
    }
  } catch {
    // ignore
  }
  try {
    const userTemplate = path.join(getUserFactoryDir(), 'SPEC_TEMPLATE.md');
    await fs.access(userTemplate);
    return 'user';
  } catch {
    // ignore
  }
  return 'none';
}

export class ExitSpecModeExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  ExitSpecModeResult,
  never,
  ExitSpecModeParameters
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: ExitSpecModeParameters
  ): AsyncGenerator<DraftToolFeedback<ExitSpecModeResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    // Reject calls without a usable plan body. The plan is what gets rendered
    // for approval and saved to disk, so an empty/whitespace plan would produce
    // a blank proposal and an empty spec file.
    if (parameters.plan.trim().length === 0) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        userError:
          'ExitSpecMode was called without a plan. A specification body is required.',
        llmError:
          'ExitSpecMode requires a non-empty `plan` containing the full specification. Call ExitSpecMode again with the concrete implementation plan in the `plan` parameter.',
      };
      return;
    }

    // Check if user chose to edit the spec
    const isEditMode =
      dependencies.confirmationOutcome === ToolConfirmationOutcome.ProceedEdit;
    const editedSpecContent = dependencies.editedSpecContent;
    const hasEditedSpecContent = typeof editedSpecContent === 'string';
    const isNewSessionMode =
      dependencies.confirmationOutcome != null &&
      isNewSessionOutcome(dependencies.confirmationOutcome);

    let filePath: string | undefined;
    let effectivePlan = parameters.plan;
    let editStatus: ExitSpecModeResult['editStatus'];
    let specSaveSucceeded = false;

    if (isEditMode && !hasEditedSpecContent) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        userError:
          'Manual spec edit was approved, but no edited specification content was provided.',
        llmError:
          'Manual spec edit was approved, but the client did not provide editedSpecContent.',
      };
      return;
    }

    if (hasEditedSpecContent) {
      if (editedSpecContent.trim().length === 0) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          userError:
            'The edited specification is empty. A specification body is required.',
          llmError:
            'Manual spec edit was approved, but the edited specification content is empty. A non-empty specification body is required.',
        };
        return;
      }
      effectivePlan = editedSpecContent;
      editStatus = 'complete';
    }

    if (hasUnresolvedSpecOptions(effectivePlan)) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        userError:
          'The proposed specification still contains multiple unresolved options. Please choose one option with AskUser before proposing the final spec.',
        llmError: getUnresolvedSpecOptionsLlmError(),
      };
      return;
    }

    try {
      const title = (parameters.title || '').trim();
      const specDirSetting = getSettingsService().getSpecSaveDir();
      const checkedSpecFilePath = await calculateSpecFilePath(
        specDirSetting,
        title,
        effectivePlan,
        getAgentWorkingDirectory()
      );
      const sandboxCheckContext = {
        toolCallId: dependencies.toolCallId ?? 'exit-spec-mode',
        toolName: 'ExitSpecMode',
        toolInput: {
          plan: effectivePlan,
          ...(title ? { title } : {}),
        },
        requestPermissionFn: dependencies.requestPermissionFn,
        abortSignal: dependencies.abortSignal,
      };
      const fileSandboxDenial = await enforceSandboxFileAccess(
        checkedSpecFilePath,
        SandboxOperationType.Write,
        sandboxCheckContext
      );

      if (fileSandboxDenial) {
        Metrics.addToCounter(METRICS.SPEC_SAVE_FAILED, 1);
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.ToolInternalError,
          userError: fileSandboxDenial,
          llmError: fileSandboxDenial,
        };
        return;
      }

      filePath = await saveSpecFileAtPath(effectivePlan, checkedSpecFilePath);
      specSaveSucceeded = filePath.trim().length > 0;

      // Telemetry
      if (specSaveSucceeded) {
        dependencies.onSideEffectCommitted?.();
        const templateSource = await detectTemplateSource();
        Metrics.addToCounter(METRICS.SPEC_SAVED, 1, {
          reason: `template:${templateSource}`,
        });
      } else {
        Metrics.addToCounter(METRICS.SPEC_SAVE_FAILED, 1);
      }
    } catch (error) {
      if (error instanceof ToolAbortError) {
        throw error;
      }
      // Log error but continue
      logError('[Tool] Failed to save spec file', { error });
      Metrics.addToCounter(METRICS.SPEC_SAVE_FAILED, 1);
    }

    // Return appropriate message based on edit mode
    const title = (parameters.title || '').trim();
    let message = '';

    if (hasEditedSpecContent) {
      message = specSaveSucceeded
        ? `The plan has been edited and saved at ${filePath}. Read the updated specification from that file before proceeding. ${AUTHORITATIVE_SPEC_INSTRUCTION}`
        : 'The plan was edited and approved, but it could not be saved. Continue using unsavedEditedSpecContent from this result.';
    } else {
      const userComment = dependencies.exitSpecModeComment;
      if (isNewSessionMode) {
        message = specSaveSucceeded
          ? userComment
            ? `Specification was approved and saved. Start implementation in a new session and incorporate the user comment.\n\nUser comment: ${userComment}`
            : 'Specification has been approved and saved. Start implementation in a new session.'
          : userComment
            ? `Specification was approved but could not be saved. Start implementation in a new session and incorporate the user comment.\n\nUser comment: ${userComment}`
            : 'Specification has been approved but could not be saved. Start implementation in a new session.';
      } else {
        message = specSaveSucceeded
          ? userComment
            ? `Specification was approved and saved at ${filePath}, but the user has left a required comment to address in the plan. ${AUTHORITATIVE_SPEC_INSTRUCTION} Continue with the implementation.\n\nUser comment: ${userComment}`
            : `Spec mode exited. The user approved the plan, saved at ${filePath}. ${AUTHORITATIVE_SPEC_INSTRUCTION} Continue with the implementation.`
          : userComment
            ? `Specification was approved but could not be saved. The user has left a required comment to address in the plan. Continue with the implementation.\n\nUser comment: ${userComment}`
            : 'Spec mode exited. The user approved the plan, but it could not be saved. Continue with the implementation.';
      }
    }

    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: {
        approved: true,
        message,
        filePath: filePath || '',
        userComment: dependencies.exitSpecModeComment,
        ...(hasEditedSpecContent && !specSaveSucceeded
          ? { unsavedEditedSpecContent: effectivePlan }
          : {}),
        handoff: isNewSessionMode
          ? {
              plan: effectivePlan,
              title: title || undefined,
              userComment: dependencies.exitSpecModeComment,
              isNewSession: true,
            }
          : undefined,
        isEdited: hasEditedSpecContent,
        editStatus,
      },
    };
  }
}
