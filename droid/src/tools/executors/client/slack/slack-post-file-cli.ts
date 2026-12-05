import fs from 'fs/promises';

import { ToolExecutionErrorType } from '@factory/common/session';
import { fetch } from '@factory/droid-core/api/fetch';
import {
  SLACK_POST_FILE_MAX_BYTES,
  getSlackPostFileMetadata,
  slackPostFilePrepareResultSchema,
  slackPostFileResultSchema,
  type SlackPostFileInput,
  type SlackPostFilePrepareResult,
  type SlackPostFileResult,
} from '@factory/droid-core/tools/definitions/slack';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { ToolAbortError } from '@factory/logging/errors';
import { resolveUserPath } from '@factory/runtime/shell';

import { getFactoryApiConfig } from '@/api/config';
import { slackToolRefusal } from '@/tools/executors/client/slack/slack-create-or-update-code-channel-cli';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

function formatSlackPostFileResult(result: SlackPostFileResult): string {
  const location = result.threadTs
    ? `thread ${result.threadTs} in ${result.channel}`
    : result.channel;
  return `✓ Uploaded ${result.filename} to Slack ${location} (file: ${result.fileId})`;
}

type SlackUploadStep = 'prepare' | 'upload' | 'complete';

/**
 * Model-facing text for a failed upload step. A failure at `complete` comes
 * after the bytes landed in Slack, so the post may exist and a blind retry can
 * post the file twice.
 */
function slackUploadStepFailure(step: SlackUploadStep, reason: string): string {
  const caveat =
    step === 'complete'
      ? ' The file bytes were already uploaded to Slack; whether the post completed is unknown. Check the channel before retrying, or the file may be posted twice.'
      : '';
  return `Slack file upload failed at the ${step} step: ${reason.replace(/\.$/u, '')}.${caveat}`;
}

function invalidParameterResult(
  llmError: string,
  userError: string
): DraftToolFeedback<SlackPostFileResult> {
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.InvalidParameterLLMError,
    llmError,
    userError,
  };
}

export class SlackPostFileCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  SlackPostFileResult,
  never,
  SlackPostFileInput
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    input: SlackPostFileInput
  ): AsyncGenerator<DraftToolFeedback<SlackPostFileResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const resolvedFilePath = resolveUserPath(
      input.filePath,
      dependencies.workingDirectoryFullPath
    );

    let fileBytes: Buffer;
    try {
      const stats = await fs.stat(resolvedFilePath);
      if (!stats.isFile()) {
        yield invalidParameterResult(
          'filePath must point to a file',
          'Invalid parameters: filePath must point to a file'
        );
        return;
      }
      if (stats.size <= 0) {
        yield invalidParameterResult(
          'filePath must point to a non-empty file',
          'Invalid parameters: file must not be empty'
        );
        return;
      }
      if (stats.size > SLACK_POST_FILE_MAX_BYTES) {
        yield invalidParameterResult(
          `file exceeds Slack post file limit of ${SLACK_POST_FILE_MAX_BYTES} bytes`,
          'Invalid parameters: file is too large to upload to Slack'
        );
        return;
      }

      fileBytes = await fs.readFile(resolvedFilePath);
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      yield invalidParameterResult(
        `Could not read filePath: ${errorMessage}`,
        'Invalid parameters: file could not be read'
      );
      return;
    }

    const { filename, title } = getSlackPostFileMetadata(input);

    // Which of the three round trips is in flight, so a failure names it:
    // after the byte upload, a retry may post the file twice.
    let step: SlackUploadStep = 'prepare';
    try {
      const basePayload = {
        ...input,
        filename,
        title,
        sessionId: dependencies.sessionId,
        toolCallId: dependencies.toolCallId,
        toolMessageId: dependencies.toolMessageId,
      };

      const prepareResponse = await fetch(
        '/api/tools/slack/post-file',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            ...basePayload,
            operation: 'prepare',
            length: fileBytes.length,
          }),
        },
        getFactoryApiConfig()
      );

      const prepareResult = await prepareResponse.json();
      if (prepareResult.isError) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType:
            prepareResult.errorType || ToolExecutionErrorType.ExternalAPIError,
          llmError:
            prepareResult.llmError || 'Failed to prepare Slack file upload',
          userError: prepareResult.userError || 'Slack file upload failed',
        };
        return;
      }

      const prepared = slackPostFilePrepareResultSchema.parse(
        prepareResult.value
      ) satisfies SlackPostFilePrepareResult;

      step = 'upload';
      const uploadResponse = await fetch(prepared.uploadUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(fileBytes.length),
        },
        body: fileBytes as BodyInit,
      });

      if (!uploadResponse.ok) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.ExternalAPIError,
          llmError: `Slack file byte upload failed with status ${uploadResponse.status}`,
          userError: 'Failed to upload file bytes to Slack',
        };
        return;
      }

      step = 'complete';
      const completeResponse = await fetch(
        '/api/tools/slack/post-file',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            ...basePayload,
            channel: prepared.channel,
            dmUser: undefined,
            operation: 'complete',
            fileId: prepared.fileId,
          }),
        },
        getFactoryApiConfig()
      );

      const completeResult = await completeResponse.json();
      if (completeResult.isError) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType:
            completeResult.errorType || ToolExecutionErrorType.ExternalAPIError,
          llmError: slackUploadStepFailure(
            step,
            completeResult.llmError || 'Failed to complete Slack file upload'
          ),
          userError:
            completeResult.userError ||
            `Failed to upload file to Slack (${step} step)`,
        };
        return;
      }

      const posted = slackPostFileResultSchema.parse(completeResult.value);
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: posted,
        userValue: formatSlackPostFileResult(posted),
      };
    } catch (error) {
      const refusal = slackToolRefusal(error);
      if (refusal) {
        yield step === 'complete'
          ? {
              ...refusal,
              llmError: slackUploadStepFailure(step, refusal.llmError),
            }
          : refusal;
        return;
      }
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ExternalAPIError,
        llmError: slackUploadStepFailure(step, errorMessage),
        userError: `Failed to upload file to Slack (${step} step)`,
      };
    }
  }
}
