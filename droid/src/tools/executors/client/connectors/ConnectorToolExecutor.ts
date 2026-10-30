import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { ToolAbortError } from '@factory/logging/errors';
import { omitConnectorToolCallSummary } from '@factory/utils/toolCallSummary';

import { ToolResultContent } from '@/hooks/types';
import { dispatchConnectorTool } from '@/tools/executors/client/connectors/connector-call';
import { CliClientToolDependencies } from '@/tools/types';

/**
 * Executor for a registry-backed connector tool. Connector tools run remotely
 * on the Factory backend; this executor only routes the call there by the
 * connector tool name (e.g. `github__list_pull_requests`) via the shared
 * {@link dispatchConnectorTool}, which owns the auth-required / abort / error
 * contract. Mirrors {@link McpToolExecutor} so a connector tool behaves like
 * any other client tool in the registry.
 */
export class ConnectorToolExecutor implements ClientToolExecutor<
  CliClientToolDependencies,
  ToolResultContent
> {
  private toolName: string;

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

    const value = await dispatchConnectorTool(
      this.toolName,
      omitConnectorToolCallSummary(parameters),
      {
        signal: dependencies.abortSignal,
        destination: dependencies.programmaticExecution ? 'program' : 'model',
      }
    );

    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value,
    };
  }
}
