import { ToolExecutionErrorType } from '@factory/common/session';
import { fetch } from '@factory/droid-core/api/fetch';
import { linkWorkItemCliTool } from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { Metrics, logInfo } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { parseWorkItemUrl } from '@factory/utils/workItem';

import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getTUIToolRegistry } from '@/tools/registry';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { LinkWorkItemParams } from '@factory/droid-core/tools/definitions/cli';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

const LINK_WORK_TOOL_METRIC = 'link_work_tool_invocation_count';

const PLATFORM_LABELS: Record<'linear', string> = {
  linear: 'Linear',
};

function getToolSessionId(
  dependencies: CliClientToolDependencies
): string | null {
  const sessionId =
    dependencies.sessionId === 'unknown'
      ? getSessionService().getCurrentSessionId()
      : dependencies.sessionId;
  return sessionId ?? null;
}

function createLinkWorkItemCliExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  LinkWorkItemParams
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      parameters: LinkWorkItemParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }

      const fail = (
        message: string,
        errorType: ToolExecutionErrorType = ToolExecutionErrorType.InvalidParameterLLMError
      ): DraftToolFeedback<string> => {
        Metrics.addToCounter(LINK_WORK_TOOL_METRIC, 1, { status: 'failure' });
        return {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType,
          userError: message,
          llmError: message,
        };
      };

      const sessionId = getToolSessionId(dependencies);
      if (!sessionId) {
        yield fail(
          'No active session to link a work item to.',
          ToolExecutionErrorType.EnvironmentStateError
        );
        return;
      }

      const cloudSessionSyncEnabled =
        getSettingsService().getSettings().general?.cloudSessionSync ?? true;
      if (!cloudSessionSyncEnabled) {
        yield fail(
          'Session contents sync is required to link work items, but it is currently disabled.',
          ToolExecutionErrorType.EnvironmentStateError
        );
        return;
      }

      const parsed = parseWorkItemUrl(parameters.workItemUrl);
      if (!parsed) {
        yield fail(
          'Only Linear work items are supported. Provide a valid Linear URL.'
        );
        return;
      }

      try {
        await fetch(`/api/sessions/${sessionId}/work-item`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workItemUrl: parsed.url }),
        });
        logInfo('[Tool] Session work item updated', { sessionId });
        Metrics.addToCounter(LINK_WORK_TOOL_METRIC, 1, { status: 'success' });
        const ticket = parsed.ticketId
          ? `${PLATFORM_LABELS[parsed.platform]} ${parsed.ticketId}`
          : parsed.url;
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: `Linked this session to ${ticket}.`,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        yield fail(message);
      }
    },
  };
}

export function registerLinkWorkTools(): void {
  getTUIToolRegistry().register({
    tool: linkWorkItemCliTool,
    executorFactory: createLinkWorkItemCliExecutor,
  });
}
