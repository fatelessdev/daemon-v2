import {
  MCP_API_ROUTES,
  type McpToolInvocationOutcome,
  type RecordMcpToolInvocationRequest,
} from '@factory/common/api/mcp';
import { ToolExecutionErrorType } from '@factory/common/session';
import { fetch } from '@factory/droid-core/api/fetch';
import { SUPPORTED_IMAGE_TYPES } from '@factory/droid-core/tools/definitions/cli/constants';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { validateToolParameters } from '@factory/droid-core/tools/utils';
import { MCP_TOOL_NAME_SEPARATOR } from '@factory/droid-sdk-core/protocol/tools';
import { Metrics, logInfo, logWarn } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { isRecord } from '@factory/utils/json';

import { getFactoryApiConfig } from '@/api/config';
import { ToolResultContent } from '@/hooks/types';
import { createMcpInputSchemaReadings } from '@/mcp/clients/shared';
import type { McpPreparedInvocation } from '@/mcp/types';
import type { McpService } from '@/services/mcp/McpService';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { AttributeName, MetricName } from '@/telemetry/customer/enums';
import { connectorAttributionOptions } from '@/tools/executors/client/connectors/connector-call';
import { JSON_HEADERS } from '@/tools/executors/client/connectors/constants';
import { formatMcpResult } from '@/tools/executors/client/mcp/formatMcpResult';
import {
  getMcpInvocationReportGate,
  mcpInvocationReportCredential,
} from '@/tools/executors/client/mcp/invocationReportGate';
import { resolveMcpResourceBlobs } from '@/tools/executors/client/mcp/resolveMcpResourceBlobs';
import { CliClientToolDependencies } from '@/tools/types';
import { compressImageForLLM } from '@/utils/images/compressForLLM';
import { MAX_LLM_IMAGE_SIZE_BYTES } from '@/utils/images/constants';

import type { CallToolResult } from '@modelcontextprotocol/client';
import type { AnySchemaObject } from 'ajv';

const readInputSchema = createMcpInputSchemaReadings();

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
    private readonly inputSchema?: AnySchemaObject,
    private readonly declaresOutputSchema = false,
    private readonly prepared?: McpPreparedInvocation
  ) {
    this.serverName = serverName;
    this.toolName = toolName;
  }

  /**
   * Attribution record for a call that reached the server. MCP servers are
   * invisible to the backend, so this is where a call is tied to its session,
   * its turn's message, and the people its turn is attributed to: logged
   * here, and reported to the backend for the org's audit log. Names only;
   * never arguments or results.
   */
  private recordInvocation(
    dependencies: CliClientToolDependencies,
    outcome: McpToolInvocationOutcome
  ): void {
    const {
      sessionId,
      messageId,
      attribution = [],
    } = connectorAttributionOptions(dependencies);
    logInfo('MCP tool invoked', {
      name: this.serverName,
      toolName: this.toolName,
      outcome,
      sessionId,
      messageId,
      requesterId: attribution.find(({ role }) => role === 'author')?.userId,
    });
    void this.reportInvocation({
      server: this.serverName,
      toolName: this.toolName,
      outcome,
      ...(sessionId ? { sessionId } : {}),
      ...(messageId ? { messageId } : {}),
      ...(attribution.length ? { attribution } : {}),
    });
  }

  /**
   * Best-effort: the call already ran, so a backend that is unreachable or
   * predates the endpoint costs only the audit row, never the tool result.
   * The headers are read once so the gate keys the credential the report
   * is actually signed with. A customer deployment accepts only the routes
   * its owner names, and none names this one, so no credential is read for
   * a report it would refuse.
   */
  private async reportInvocation(
    body: RecordMcpToolInvocationRequest
  ): Promise<void> {
    const gate = getMcpInvocationReportGate();
    let credential: string | undefined;
    try {
      const config = getFactoryApiConfig();
      const policy = config.requestPolicy;
      if (
        policy &&
        !policy.allows(
          new URL(MCP_API_ROUTES.toolInvocations, policy.origin),
          'POST'
        )
      ) {
        return;
      }
      const headers = await config.getHeaders();
      credential = mcpInvocationReportCredential(headers);
      if (!gate.admits(credential)) return;
      await fetch(
        MCP_API_ROUTES.toolInvocations,
        {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify(body),
        },
        { ...config, getHeaders: async () => headers }
      );
    } catch (error) {
      if (credential !== undefined) gate.recordFailure(credential, error);
      logWarn('[MCP] Failed to report tool invocation', {
        name: this.serverName,
        toolName: this.toolName,
        cause: error,
      });
    }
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
    // and fills defaults, so it runs on clones and the server receives the
    // original arguments, which are also the recorded tool input. Model calls
    // are left to the server, which may accept what the schema would reject.
    if (dependencies.programmaticExecution && this.inputSchema) {
      const validation = validateToolParameters({
        parameters,
        toolId: `${this.serverName}${MCP_TOOL_NAME_SEPARATOR}${this.toolName}`,
        inputSchema: this.inputSchema,
        schemaReadings: readInputSchema,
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
          llmError: `Invalid arguments for MCP tool ${this.serverName}${MCP_TOOL_NAME_SEPARATOR}${this.toolName}: ${validation.llmError}`,
          userError: validation.humanError ?? 'Invalid tool arguments',
        };
        return;
      }
    }

    // Only a call the server received is recorded, once: a call that failed
    // or was aborted before it was sent did nothing a record could describe,
    // and a failure or abort while the result is being formatted must not
    // re-record a call already recorded.
    let dispatched = false;
    let recorded = false;
    const recordInvocation = (outcome: McpToolInvocationOutcome): void => {
      if (!dispatched || recorded) return;
      recorded = true;
      this.recordInvocation(dependencies, outcome);
    };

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
        ...(this.prepared ? { prepared: this.prepared } : {}),
        signal: dependencies.abortSignal,
        onDispatched: () => {
          dispatched = true;
        },
        onStatus: dependencies.onStatus,
      });

      Metrics.addToCounter(Metric.MCP_TOOL_EXECUTION_COUNT, 1, {
        serverName: this.serverName,
        toolName: this.toolName,
        status: rawResult.isError ? 'error' : 'success',
        ...(rawResult.isError && { failureReason: 'result_is_error' }),
        ...(dependencies.sessionId && { sessionId: dependencies.sessionId }),
      });
      recordInvocation(rawResult.isError ? 'error' : 'success');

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
          llmError: `MCP tool ${this.serverName}${MCP_TOOL_NAME_SEPARATOR}${this.toolName} returned an error: ${userError.replace(/^Error:\s*/, '')}`,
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
            llmError: `MCP tool ${this.serverName}${MCP_TOOL_NAME_SEPARATOR}${this.toolName} declared an output schema but ${problem}`,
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
      // A call already sent may have been acted on, so it is still recorded.
      if (dependencies.abortSignal?.aborted) {
        recordInvocation('cancelled');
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
      recordInvocation('error');

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: `Error executing MCP tool ${this.serverName}${MCP_TOOL_NAME_SEPARATOR}${this.toolName}: ${errorMessage}`,
        userError,
      };
    }
  }
}
