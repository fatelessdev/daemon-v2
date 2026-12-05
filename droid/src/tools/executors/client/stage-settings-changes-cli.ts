import { ToolExecutionErrorType } from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { validateToolParameters } from '@factory/droid-core/tools/utils';
import { UPDATE_SANDBOX_ENVIRONMENT_OPERATION_ID } from '@factory/droid-sdk-core/protocol/tools';
import { ToolAbortError } from '@factory/logging/errors';

import { getI18n } from '@/i18n';
import { getChatSettingsCatalogService } from '@/services/ChatSettingsCatalogService';
import { SETTINGS_UNAVAILABLE_LLM_ERROR } from '@/services/constants';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import type {
  StageSettingsChangesToolInput,
  StageSettingsChangesToolResult,
} from '@factory/droid-sdk-core/protocol/tools';

export class StageSettingsChangesCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  StageSettingsChangesToolResult,
  never,
  StageSettingsChangesToolInput
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: StageSettingsChangesToolInput
  ): AsyncGenerator<DraftToolFeedback<StageSettingsChangesToolResult>> {
    if (dependencies.abortSignal.aborted) {
      throw new ToolAbortError();
    }

    const catalog = getChatSettingsCatalogService().get();
    if (catalog.length === 0) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: SETTINGS_UNAVAILABLE_LLM_ERROR,
        userError: getI18n().t(
          'errors:stageSettingsChanges.unavailableForTurn',
          {
            defaultValue: 'Settings changes are unavailable for this turn.',
          }
        ),
      };
      return;
    }

    const accepted: StageSettingsChangesToolResult['accepted'] = [];
    const rejected: StageSettingsChangesToolResult['rejected'] = [];
    const sandboxEnvironmentUpdateCount = parameters.changes.filter(
      (change) => change.operationId === UPDATE_SANDBOX_ENVIRONMENT_OPERATION_ID
    ).length;

    for (const [index, change] of parameters.changes.entries()) {
      const operation = catalog.find(
        (candidate) => candidate.operationId === change.operationId
      );
      if (!operation) {
        rejected.push({
          index,
          operationId: change.operationId,
          reason: getI18n().t(
            'errors:stageSettingsChanges.operationUnavailable',
            {
              defaultValue:
                'This operation is not available. Call ListSettings for the available operations.',
            }
          ),
        });
        continue;
      }

      if (
        change.operationId === UPDATE_SANDBOX_ENVIRONMENT_OPERATION_ID &&
        sandboxEnvironmentUpdateCount > 1
      ) {
        rejected.push({
          index,
          operationId: change.operationId,
          reason:
            'Combine all Environment setup script updates into a single change entry.',
        });
        continue;
      }

      const validation = validateToolParameters({
        parameters: change.arguments,
        toolId: change.operationId,
        inputSchema: operation.inputSchema,
      });
      if (!validation.isValid) {
        rejected.push({
          index,
          operationId: change.operationId,
          reason:
            validation.humanError ??
            getI18n().t('errors:stageSettingsChanges.invalidArguments', {
              defaultValue: 'Invalid settings arguments.',
            }),
        });
        continue;
      }

      accepted.push({ index, operationId: change.operationId });
    }

    const value: StageSettingsChangesToolResult = {
      status: 'staged',
      accepted,
      rejected,
    };
    if (accepted.length === 0) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        // ToolExecutor drops an object `value` from error results, so the
        // reasons must be in the text for the model to correct the call.
        llmError: [
          'No settings changes were staged; every change was rejected:',
          ...rejected.map(
            ({ index, operationId, reason }) =>
              `- changes[${index}] ${operationId}: ${reason}`
          ),
        ].join('\n'),
        userError: getI18n().t('errors:stageSettingsChanges.allRejected', {
          defaultValue: 'No settings changes could be staged.',
        }),
        value,
      };
      return;
    }

    yield { type: DraftToolFeedbackType.Result, isError: false, value };
  }
}
