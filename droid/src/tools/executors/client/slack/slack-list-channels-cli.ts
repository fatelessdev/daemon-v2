import { ToolExecutionErrorType } from '@factory/common/session';
import { fetch } from '@factory/droid-core/api/fetch';
import {
  slackListChannelsRequestSchema,
  slackListChannelsResultSchema,
  type SlackListChannelsInput,
  type SlackListChannelsRequest,
  type SlackListChannelsResult,
} from '@factory/droid-core/tools/definitions/slack';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { ToolAbortError } from '@factory/logging/errors';

import { getFactoryApiConfig } from '@/api/config';
import { slackToolRefusal } from '@/tools/executors/client/slack/slack-create-or-update-code-channel-cli';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

const MISSING_CHANNEL_HINT =
  'A public channel appears once the Factory Slack app is invited to it. A private channel appears only in a direct message with the app. In an automation run, pass the exact name of a private channel to the posting tool; elsewhere ask for its channel ID.';

function formatSlackListChannelsResult(
  result: SlackListChannelsResult,
  query?: string
): string {
  if (result.channels.length === 0) {
    return query
      ? `No Slack channels matching "${query}" are listed. ${MISSING_CHANNEL_HINT}`
      : `No Slack channels are listed. ${MISSING_CHANNEL_HINT}`;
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

    // The backend admits a person's computer key only from a Slack delegation
    // it owns, which it finds by this session id. A local session id that is
    // not a UUID names no delegation, and the backend would refuse it.
    const sessionId = slackListChannelsRequestSchema.shape.sessionId.safeParse(
      dependencies.sessionId
    );

    try {
      const response = await fetch(
        '/api/tools/slack/list-channels',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          // The backend lists the channels of the app this session posts as.
          body: JSON.stringify({
            ...parameters,
            ...(sessionId.success && { sessionId: sessionId.data }),
          } satisfies SlackListChannelsRequest),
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
      const refusal = slackToolRefusal(error);
      if (refusal) {
        yield refusal;
        return;
      }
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
