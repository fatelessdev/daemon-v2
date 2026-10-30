import { ToolExecutionErrorType } from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { validateToolParameters } from '@factory/droid-core/tools/utils';
import { ToolAbortError } from '@factory/logging/errors';

import { getI18n } from '@/i18n';
import { chatSettingsCatalogService } from '@/services/ChatSettingsCatalogService';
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

    const catalog = chatSettingsCatalogService.get();
    if (catalog.length === 0) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError:
          'Desktop settings operations are not available for this turn.',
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
                'This operation is not available for the current user.',
            }
          ),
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

    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: {
        status: 'staged',
        accepted,
        rejected,
      },
    };
  }
}
