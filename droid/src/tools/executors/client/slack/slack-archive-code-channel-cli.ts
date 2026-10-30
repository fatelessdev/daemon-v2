import { z } from 'zod';

import { ToolExecutionErrorType } from '@factory/common/session';
import {
  slackArchiveCodeChannelSchema,
  slackArchiveCodeChannelResultSchema,
  type SlackArchiveCodeChannelResult,
} from '@factory/droid-core/tools/definitions/slack';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { ToolAbortError } from '@factory/logging/errors';

import { callSlackCodeChannelRoute } from '@/tools/executors/client/slack/slack-create-or-update-code-channel-cli';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

function formatArchiveResult({
  archived,
  channelId,
  reason,
}: SlackArchiveCodeChannelResult): string {
  return archived
    ? `✓ Posted the summary and archived Slack code channel <#${channelId}>.`
    : `Code channel not archived (${reason ?? 'no code channel is bound to this session'}).`;
}

export class SlackArchiveCodeChannelCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  SlackArchiveCodeChannelResult,
  never,
  z.infer<typeof slackArchiveCodeChannelSchema>
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: z.infer<typeof slackArchiveCodeChannelSchema>
  ): AsyncGenerator<DraftToolFeedback<SlackArchiveCodeChannelResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }
    try {
      const outcome = await callSlackCodeChannelRoute<unknown>({
        path: '/api/tools/slack/archive-code-channel',
        dependencies,
        parameters,
        fallbackLlmError: 'Failed to archive Slack code channel',
        fallbackUserError: 'Slack code channel archive failed',
      });
      if (!outcome.ok) {
        yield outcome.feedback;
        return;
      }
      const archive = slackArchiveCodeChannelResultSchema.parse(outcome.value);
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: archive,
        userValue: formatArchiveResult(archive),
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ExternalAPIError,
        llmError: `Error archiving Slack code channel: ${errorMessage}`,
        userError: 'Failed to archive Slack code channel',
      };
    }
  }
}
