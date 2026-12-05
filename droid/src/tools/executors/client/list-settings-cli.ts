import { ToolExecutionErrorType } from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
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
  ListSettingsToolInput,
  ListSettingsToolResult,
} from '@factory/droid-sdk-core/protocol/tools';

export class ListSettingsCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  ListSettingsToolResult,
  never,
  ListSettingsToolInput
> {
  async *execute(
    dependencies: CliClientToolDependencies
  ): AsyncGenerator<DraftToolFeedback<ListSettingsToolResult>> {
    if (dependencies.abortSignal.aborted) {
      throw new ToolAbortError();
    }

    const operations = getChatSettingsCatalogService().get();
    if (operations.length === 0) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: SETTINGS_UNAVAILABLE_LLM_ERROR,
        userError: getI18n().t('errors:listSettings.unavailable', {
          defaultValue:
            'Settings are only available from the Factory desktop or web app.',
        }),
      };
      return;
    }

    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: { operations },
    };
  }
}
