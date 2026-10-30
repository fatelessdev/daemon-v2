import { ToolExecutionErrorType } from '@factory/common/session';
import { SUPPORTED_IMAGE_TYPES } from '@factory/droid-core/tools/definitions/cli/constants';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
  InputJSONSchema,
} from '@factory/droid-core/tools/types';
import { validateToolParameters } from '@factory/droid-core/tools/utils';
import { Metrics, logWarn } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { isRecord } from '@factory/utils/json';

import { ToolResultContent } from '@/hooks/types';
import type { McpService } from '@/services/mcp/McpService';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { AttributeName, MetricName } from '@/telemetry/customer/enums';
import { formatMcpResult } from '@/tools/executors/client/mcp/formatMcpResult';
import { resolveMcpResourceBlobs } from '@/tools/executors/client/mcp/resolveMcpResourceBlobs';
import { CliClientToolDependencies } from '@/tools/types';
import { compressImageForLLM } from '@/utils/images/compressForLLM';
import { MAX_LLM_IMAGE_SIZE_BYTES } from '@/utils/images/constants';

import type { CallToolResult } from '@modelcontextprotocol/client';

/**
 * Compresses image blocks in an MCP tool result to stay within the same
 * per-image limits we use for user attachments. If compression fails for a
 * particular image, that image is replaced with a textual placeholder.
 */
async function compressMcpResultImages(
  result: CallToolResult
): Promise<CallToolResult> {
  if (!result.content || result.content.length === 0) {
    return result;
  }

  const newContent = await Promise.all(
    result.content.map(async (block) => {
      if (block.type !== 'image') {
        return block;
      }

      const mimeType = block.mimeType as string | undefined;
      if (
        !mimeType ||
        !SUPPORTED_IMAGE_TYPES.includes(
          mimeType as (typeof SUPPORTED_IMAGE_TYPES)[number]
        )
      ) {
        return block;
      }

      try {
        const buffer = Buffer.from(block.data, 'base64');

        // Skip compression for images that are already under the limit.
        if (buffer.length <= MAX_LLM_IMAGE_SIZE_BYTES) {
          return block;
        }

        const compressed = await compressImageForLLM(buffer, mimeType);

        return {
          ...block,
          mimeType: compressed.contentType || mimeType,
          data: compressed.buffer.toString('base64'),
        } as typeof block;
      } catch (error) {
        logWarn('[MCP] Failed to compress image result', {
          type: mimeType,
          errorMessage: error instanceof Error ? error.message : String(error),
        });

        return {
          type: 'text',
          text: '[Image result omitted because it could not be compressed under the size limit]',
        } as CallToolResult['content'][number];
      }
    })
  );

  return {
    ...result,
    content: newContent,
  };
}

/**
 * Generic executor for MCP (Model Context Protocol) tools.
 * This executor handles the communication with MCP servers through the McpService.
 */
export class McpToolExecutor implements ClientToolExecutor<
  CliClientToolDependencies,
  ToolResultContent | Record<string, unknown>
> {
  private serverName: string;

  private toolName: string;

  /**
   * @param declaresOutputSchema the server published an `outputSchema` for
   * this tool, so a program is handed `structuredContent` and its
   * declaration types that object. The MCP client validates it against the
   * schema only when `listTools()` populated its validator cache, which the
   * lenient listing fallback bypasses; a missing object is caught here.
   */
  constructor(
    serverName: string,
    toolName: string,
    private readonly mcpService: Pick<McpService, 'callTool' | 'isInitialized'>,
    private readonly inputSchema?: InputJSONSchema,
    private readonly declaresOutputSchema = false
  ) {
    this.serverName = serverName;
    this.toolName = toolName;
  }

  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: Record<string, unknown>
  ): AsyncGenerator<
    DraftToolFeedback<ToolResultContent | Record<string, unknown>>
  > {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    // A program's schema-invalid call (`cursor: null` for a string) is
    // answered here, naming the property, instead of reaching a server that
    // may exit on it and take every later call in the session down with it.
    // Validation is a gate, not a transform: the validator strips unknown keys
    // and fills defaults, so it runs on a clone and the server receives the
    // original arguments, which are also the recorded tool input. Model calls
    // are left to the server, which may accept what the schema would reject.
    if (dependencies.programmaticExecution && this.inputSchema) {
      const validation = validateToolParameters({
        parameters: structuredClone(parameters),
        toolId: `${this.serverName}___${this.toolName}`,
        inputSchema: this.inputSchema,
      });
      if (!validation.isValid) {
        Metrics.addToCounter(Metric.MCP_TOOL_EXECUTION_COUNT, 1, {
          serverName: this.serverName,
          toolName: this.toolName,
          status: 'error',
          failureReason: 'invalid_parameters',
          ...(dependencies.sessionId && { sessionId: dependencies.sessionId }),
        });
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: `Invalid arguments for MCP tool ${this.serverName}___${this.toolName}: ${validation.llmError}`,
          userError: validation.humanError ?? 'Invalid tool arguments',
        };
        return;
      }
    }

    try {
      if (!this.mcpService.isInitialized()) {
        Metrics.addToCounter(Metric.MCP_TOOL_EXECUTION_COUNT, 1, {
          serverName: this.serverName,
          toolName: this.toolName,
          status: 'error',
          failureReason: 'service_not_initialized',
          ...(dependencies.sessionId && { sessionId: dependencies.sessionId }),
        });

        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.ToolInternalError,
          llmError: 'MCP service not initialized',
          userError: 'MCP service is not available',
        };
        return;
      }

      const rawResult = await this.mcpService.callTool({
        serverName: this.serverName,
        toolName: this.toolName,
        args: parameters,
        sessionId: dependencies.sessionId,
        signal: dependencies.abortSignal,
      });

      Metrics.addToCounter(Metric.MCP_TOOL_EXECUTION_COUNT, 1, {
        serverName: this.serverName,
        toolName: this.toolName,
        status: rawResult.isError ? 'error' : 'success',
        ...(rawResult.isError && { failureReason: 'result_is_error' }),
        ...(dependencies.sessionId && { sessionId: dependencies.sessionId }),
      });

      // Customer telemetry for MCP tool usage
      CustomerMetrics.addToCounter(MetricName.MCP_TOOL_INVOCATIONS, 1, {
        [AttributeName.MCP_SERVER]: this.serverName,
        [AttributeName.TOOL_NAME]: this.toolName,
        [AttributeName.TOOL_SUCCEEDED]: !rawResult.isError,
      });

      // Compress any image content to stay within per-image limits
      const compressedResult = await compressMcpResultImages(rawResult);
      const resolvedResult = await resolveMcpResourceBlobs(compressedResult, {
        serverName: this.serverName,
        toolName: this.toolName,
        sessionId: dependencies.sessionId,
      });

      const formattedResult = formatMcpResult(resolvedResult, {
        serverName: this.serverName,
        toolName: this.toolName,
        destination: dependencies.programmaticExecution ? 'program' : 'model',
      });
      if (rawResult.isError) {
        const userError =
          typeof formattedResult === 'string'
            ? formattedResult
            : 'Error: Unknown error occurred';
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.ToolInternalError,
          llmError: `MCP tool ${this.serverName}___${this.toolName} returned an error: ${userError.replace(/^Error:\s*/, '')}`,
          userError,
        };
        return;
      }

      // The structured channel goes to programs only: the model keeps the
      // text rendering (servers mirror the same JSON there), while the
      // program gets the object its declaration promised. Handing it the
      // text instead would break that promise silently, so it is an error.
      if (dependencies.programmaticExecution && this.declaresOutputSchema) {
        const structured = rawResult.structuredContent;
        // An output schema that could not compile leaves the result
        // unvalidated, so a non-object here is the server's error too.
        if (!isRecord(structured)) {
          const problem =
            structured === undefined
              ? 'returned no structuredContent'
              : 'returned structuredContent that is not an object';
          yield {
            type: DraftToolFeedbackType.Result,
            isError: true,
            errorType: ToolExecutionErrorType.ToolInternalError,
            llmError: `MCP tool ${this.serverName}___${this.toolName} declared an output schema but ${problem}`,
            userError: `Error: MCP tool ${this.serverName}/${this.toolName} declared an output schema but ${structured === undefined ? 'returned no structured content' : 'returned structured content that is not an object'}. Contact the MCP server owner to fix the response.`,
          };
          return;
        }
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: structured,
        };
        return;
      }

      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: formattedResult,
      };
    } catch (error) {
      // Post-abort failures are cancellations, not tool errors: abort ends
      // the turn instead of feeding the model a recoverable error result.
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown MCP error';
      const formattedError = formatMcpResult(
        {
          isError: true,
          content: [
            {
              type: 'text',
              text: errorMessage,
            },
          ],
        },
        {
          serverName: this.serverName,
          toolName: this.toolName,
        }
      );
      const userError =
        typeof formattedError === 'string'
          ? formattedError
          : 'Error: Unknown error occurred';

      Metrics.addToCounter(Metric.MCP_TOOL_EXECUTION_COUNT, 1, {
        serverName: this.serverName,
        toolName: this.toolName,
        status: 'error',
        failureReason: 'call_exception',
        ...(dependencies.sessionId && { sessionId: dependencies.sessionId }),
      });

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: `Error executing MCP tool ${this.serverName}___${this.toolName}: ${errorMessage}`,
        userError,
      };
    }
  }
}
