import { VSCODE_IDE_NOT_CONNECTED_MESSAGE } from '@factory/common/cli';
import { ToolExecutionErrorType } from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { MetaError, ToolAbortError } from '@factory/logging/errors';

import { ToolResultContent } from '@/hooks/types';
import { getAgentIdeClient } from '@/services/IdeContextManager';
import type { CliClientToolDependencies } from '@/tools/types';

/**
 * Executor for a registered editor-protocol tool. It resolves the client per
 * call through the accessor the registrar reconciles from, so a registration
 * never holds a transport and a reconnect needs no re-registration.
 *
 * That accessor serves the process's one editor, and only to the primary
 * scope or a scope sharing its editor and working directory. Any other scope,
 * like a call that crossed a disconnect, gets no client and is answered with
 * the editor's disconnected wording rather than a bare abort. A failure the
 * editor reports is a failed result, as an MCP tool's `isError` reply is.
 */
export class IdeToolExecutor implements ClientToolExecutor<
  CliClientToolDependencies,
  ToolResultContent
> {
  private readonly toolName: string;

  constructor(toolName: string) {
    this.toolName = toolName;
  }

  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: Record<string, unknown>
  ): AsyncGenerator<DraftToolFeedback<ToolResultContent>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }
    const client = getAgentIdeClient();
    if (!client) {
      throw new MetaError(VSCODE_IDE_NOT_CONNECTED_MESSAGE, {
        toolName: this.toolName,
      });
    }

    const { text, isError } = await client.callTool(this.toolName, parameters);
    if (isError) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: `IDE tool ${this.toolName} returned an error: ${text}`,
        userError: text,
      };
      return;
    }
    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: text,
    };
  }
}
