import { ToolExecutionErrorType } from '@factory/common/session';
import { fetch } from '@factory/droid-core/api/fetch';
import {
  slackListChannelsResultSchema,
  type SlackListChannelsInput,
  type SlackListChannelsResult,
} from '@factory/droid-core/tools/definitions/slack';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { ToolAbortError } from '@factory/logging/errors';

import { getFactoryApiConfig } from '@/api/config';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

function formatSlackListChannelsResult(
  result: SlackListChannelsResult,
  query?: string
): string {
  if (result.channels.length === 0) {
    return query
      ? `No Slack channels matching "${query}" are accessible to the Factory Slack app. Ensure the app has been invited to the channel.`
      : 'No Slack channels are accessible to the Factory Slack app. Invite the app to a channel first.';
  }

  const lines = result.channels.map((channel) => {
    const flags = [
      channel.isPrivate ? 'private' : undefined,
      channel.isArchived ? 'archived' : undefined,
    ].filter(Boolean);
    const suffix = flags.length > 0 ? ` (${flags.join(', ')})` : '';
    return `#${channel.name} — ${channel.id}${suffix}`;
  });

  const omitted = result.totalMatches - result.channels.length;
  if (omitted > 0) {
    lines.push(
      `…and ${omitted} more. Narrow the query or raise limit to see them.`
    );
  }

  return lines.join('\n');
}

export class SlackListChannelsCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  SlackListChannelsResult,
  never,
  SlackListChannelsInput
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: SlackListChannelsInput
  ): AsyncGenerator<DraftToolFeedback<SlackListChannelsResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    try {
      const response = await fetch(
        '/api/tools/slack/list-channels',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(parameters),
        },
        getFactoryApiConfig()
      );

      const result = await response.json();

      if (result.isError) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType:
            result.errorType || ToolExecutionErrorType.ExternalAPIError,
          llmError: result.llmError || 'Failed to list Slack channels',
          userError: result.userError || 'Slack channel lookup failed',
        };
        return;
      }

      const channels = slackListChannelsResultSchema.parse(result.value);
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: channels,
        userValue: formatSlackListChannelsResult(
          channels,
          parameters.query?.trim()
        ),
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ExternalAPIError,
        llmError: `Error listing Slack channels: ${errorMessage}`,
        userError: 'Failed to list Slack channels',
      };
    }
  }
}
