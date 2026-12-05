import { z } from 'zod';

import { ToolExecutionErrorType } from '@factory/common/session';
import { fetch } from '@factory/droid-core/api/fetch';
import {
  slackPostMessageResultSchema,
  slackPostMessageSchema,
  type SlackPostMessageResult,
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

type SlackPostMessageInput = z.infer<typeof slackPostMessageSchema>;

function formatSlackPostResult(
  result: SlackPostMessageResult,
  { channel, dmUser, threadTs }: SlackPostMessageInput
): string {
  const target = dmUser ? 'DM' : channel!;
  if (!result.ok) {
    return `Failed to post Slack message to ${target}`;
  }

  const action = threadTs ? 'Posted reply to thread in' : 'Posted message to';
  return `✓ ${action} ${target} (ts: ${result.ts})`;
}

export class SlackPostMessageCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  SlackPostMessageResult,
  never,
  SlackPostMessageInput
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: SlackPostMessageInput
  ): AsyncGenerator<DraftToolFeedback<SlackPostMessageResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    try {
      // Call backend API with session identifiers for proper guardrail enforcement
      const payload = {
        ...parameters,
        sessionId: dependencies.sessionId,
        toolCallId: dependencies.toolCallId,
        toolMessageId: dependencies.toolMessageId,
      };

      const response = await fetch(
        '/api/tools/slack/post-message',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        },
        getFactoryApiConfig()
      );

      const result = await response.json();

      // Check if result indicates error
      if (result.isError) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType:
            result.errorType || ToolExecutionErrorType.ExternalAPIError,
          llmError: result.llmError || 'Failed to post Slack message',
          userError: result.userError || 'Slack post failed',
        };
        return;
      }

      const posted = slackPostMessageResultSchema.parse(result.value);
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: posted,
        userValue: formatSlackPostResult(posted, parameters),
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
        llmError: `Error posting Slack message: ${errorMessage}`,
        userError: 'Failed to post to Slack',
      };
    }
  }
}
