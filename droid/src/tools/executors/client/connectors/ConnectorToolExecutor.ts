import path from 'node:path';

import { ToolExecutionErrorType } from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { ToolAbortError } from '@factory/logging/errors';
import { omitConnectorToolCallSummary } from '@factory/utils/toolCallSummary';

import { ToolResultContent } from '@/hooks/types';
import { getSandboxService } from '@/services/SandboxService';
import {
  connectorAttributionOptions,
  dispatchConnectorTool,
} from '@/tools/executors/client/connectors/connector-call';
import { ConnectorFileArgumentError } from '@/tools/executors/client/connectors/errors';
import { resolveConnectorFileArguments } from '@/tools/executors/client/connectors/file-arguments';
import type { ConnectorFileArgument } from '@/tools/executors/client/connectors/types';
import { CliClientToolDependencies } from '@/tools/types';

/**
 * Executor for a registry-backed connector tool. Connector tools run remotely
 * on the Factory backend; this executor only routes the call there by the
 * connector tool name (e.g. `github__list_pull_requests`) via the shared
 * {@link dispatchConnectorTool}, which owns the auth-required / abort / error
 * contract. Mirrors {@link McpToolExecutor} so a connector tool behaves like
 * any other client tool in the registry.
 *
 * Before dispatch, any local file path arguments are read and sent as the
 * base64 content the connector expects, so file bytes never have to be
 * written out by the model.
 */
export class ConnectorToolExecutor implements ClientToolExecutor<
  CliClientToolDependencies,
  ToolResultContent
> {
  private toolName: string;

  private fileArguments: readonly ConnectorFileArgument[];

  constructor(
    toolName: string,
    fileArguments: readonly ConnectorFileArgument[] = []
  ) {
    this.toolName = toolName;
    this.fileArguments = fileArguments;
  }

  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: Record<string, unknown>
  ): AsyncGenerator<DraftToolFeedback<ToolResultContent>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    let toolArguments: Record<string, unknown>;
    try {
      toolArguments = await resolveConnectorFileArguments(
        omitConnectorToolCallSummary(parameters),
        this.fileArguments,
        dependencies.workingDirectoryFullPath,
        (canonicalPath) =>
          getSandboxService().checkDirectoryReadPolicy(
            path.dirname(canonicalPath),
            [path.basename(canonicalPath)],
            dependencies.sandboxScopedReadPaths
          ).deniedEntries.size === 0
      );
    } catch (error) {
      if (!(error instanceof ConnectorFileArgumentError)) {
        throw error;
      }
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: error.modelMessage,
        userError: `Invalid parameters: ${error.modelMessage}`,
      };
      return;
    }

    const value = await dispatchConnectorTool(this.toolName, toolArguments, {
      signal: dependencies.abortSignal,
      destination: dependencies.programmaticExecution ? 'program' : 'model',
      ...connectorAttributionOptions(dependencies),
    });

    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value,
    };
  }
}
