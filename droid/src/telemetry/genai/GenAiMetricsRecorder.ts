/**
 * The `gen_ai.*` instruments of the customer metrics pipeline.
 *
 * Deliberately dumb: it creates the instruments and stamps the datapoint
 * attributes each one requires, and decides nothing. Whether an organization
 * gets GenAI metrics at all, and whether token counts may be recorded, is the
 * caller's decision — `recordTokenUsage` in particular records whatever it is
 * handed, so the caller must apply the same token gate the agent trace applies
 * before calling it.
 *
 * Durations are seconds, per semconv, not the milliseconds the CLI's other
 * metrics report.
 */

import { ATTR_ERROR_TYPE } from '@opentelemetry/semantic-conventions';

import { logWarn } from '@factory/logging';

import {
  DURATION_BUCKET_BOUNDARIES,
  GEN_AI_AGENT_NAME,
  GEN_AI_METRIC_UNITS,
  TOKEN_USAGE_BUCKET_BOUNDARIES,
} from '@/telemetry/genai/constants';
import {
  GenAiAttribute,
  GenAiMetricName,
  GenAiOperationName,
  type GenAiProviderName,
} from '@/telemetry/genai/enums';
import type {
  GenAiClientOperation,
  GenAiInvokeAgent,
  GenAiTimedClientOperation,
  GenAiTokenUsage,
  GenAiToolExecution,
} from '@/telemetry/genai/types';

import type { Attributes, Histogram, Meter } from '@opentelemetry/api';

export class GenAiMetricsRecorder {
  private readonly instruments: Record<GenAiMetricName, Histogram>;

  constructor(meter: Meter) {
    const histogram = (
      name: GenAiMetricName,
      boundaries?: readonly number[]
    ): Histogram =>
      meter.createHistogram(name, {
        unit: GEN_AI_METRIC_UNITS[name],
        // Advice, not a View: the SDK honours explicitBucketBoundaries from the
        // instrument itself, so the boundaries travel with the definition
        // instead of having to be re-declared wherever a provider is built.
        ...(boundaries
          ? { advice: { explicitBucketBoundaries: [...boundaries] } }
          : {}),
      });

    this.instruments = {
      [GenAiMetricName.TokenUsage]: histogram(
        GenAiMetricName.TokenUsage,
        TOKEN_USAGE_BUCKET_BOUNDARIES
      ),
      [GenAiMetricName.OperationDuration]: histogram(
        GenAiMetricName.OperationDuration,
        DURATION_BUCKET_BOUNDARIES
      ),
      [GenAiMetricName.TimeToFirstChunk]: histogram(
        GenAiMetricName.TimeToFirstChunk,
        DURATION_BUCKET_BOUNDARIES
      ),
      [GenAiMetricName.ExecuteToolDuration]: histogram(
        GenAiMetricName.ExecuteToolDuration,
        DURATION_BUCKET_BOUNDARIES
      ),
      [GenAiMetricName.InvokeAgentDuration]: histogram(
        GenAiMetricName.InvokeAgentDuration,
        DURATION_BUCKET_BOUNDARIES
      ),
      // Call counts get no bucket advice: semconv publishes boundaries for the
      // token and duration histograms only, and inventing a set here would
      // out-rank a consumer's own View for no reason.
      [GenAiMetricName.InvokeAgentInferenceCalls]: histogram(
        GenAiMetricName.InvokeAgentInferenceCalls
      ),
      [GenAiMetricName.InvokeAgentToolCalls]: histogram(
        GenAiMetricName.InvokeAgentToolCalls
      ),
    };
  }

  recordTokenUsage({
    tokens,
    tokenType,
    operationName,
    providerName,
    requestModel,
  }: GenAiTokenUsage): void {
    this.record(GenAiMetricName.TokenUsage, tokens, {
      [GenAiAttribute.OperationName]: operationName,
      [GenAiAttribute.TokenType]: tokenType,
      ...GenAiMetricsRecorder.modelAttributes(providerName, requestModel),
    });
  }

  recordOperationDuration(operation: GenAiTimedClientOperation): void {
    this.recordClientOperation(GenAiMetricName.OperationDuration, operation);
  }

  recordTimeToFirstChunk(operation: GenAiTimedClientOperation): void {
    this.recordClientOperation(GenAiMetricName.TimeToFirstChunk, operation);
  }

  recordToolDuration({
    seconds,
    toolName,
    errorType,
  }: GenAiToolExecution): void {
    this.record(GenAiMetricName.ExecuteToolDuration, seconds, {
      [GenAiAttribute.OperationName]: GenAiOperationName.ExecuteTool,
      [GenAiAttribute.ToolName]: toolName,
      ...GenAiMetricsRecorder.errorAttributes(errorType),
    });
  }

  /** One turn: its duration and the work it did, under one attribute set. */
  recordInvokeAgent({
    durationSeconds,
    inferenceCalls,
    toolCalls,
    errorType,
  }: GenAiInvokeAgent): void {
    const attributes: Attributes = {
      [GenAiAttribute.OperationName]: GenAiOperationName.InvokeAgent,
      [GenAiAttribute.AgentName]: GEN_AI_AGENT_NAME,
      ...GenAiMetricsRecorder.errorAttributes(errorType),
    };
    this.record(
      GenAiMetricName.InvokeAgentDuration,
      durationSeconds,
      attributes
    );
    this.record(
      GenAiMetricName.InvokeAgentInferenceCalls,
      inferenceCalls,
      attributes
    );
    this.record(GenAiMetricName.InvokeAgentToolCalls, toolCalls, attributes);
  }

  /** Both client-call histograms take the same seconds-plus-call shape. */
  private recordClientOperation(
    name: GenAiMetricName,
    { seconds, ...operation }: GenAiTimedClientOperation
  ): void {
    this.record(
      name,
      seconds,
      GenAiMetricsRecorder.clientAttributes(operation)
    );
  }

  /**
   * Telemetry may not take down what it measures, and a meter provider that has
   * been shut down under the recorder throws from `record`.
   */
  private record(
    name: GenAiMetricName,
    value: number,
    attributes: Attributes
  ): void {
    try {
      this.instruments[name].record(value, attributes);
    } catch (error) {
      logWarn('[GenAiMetricsRecorder] Failed to record metric', {
        cause: error,
        name,
      });
    }
  }

  /** `chat` is the only client operation the recorder times. */
  private static clientAttributes({
    providerName,
    requestModel,
    errorType,
  }: GenAiClientOperation): Attributes {
    return {
      [GenAiAttribute.OperationName]: GenAiOperationName.Chat,
      ...GenAiMetricsRecorder.modelAttributes(providerName, requestModel),
      ...GenAiMetricsRecorder.errorAttributes(errorType),
    };
  }

  private static modelAttributes(
    providerName: GenAiProviderName | undefined,
    requestModel: string | undefined
  ): Attributes {
    return {
      ...(providerName ? { [GenAiAttribute.ProviderName]: providerName } : {}),
      ...(requestModel ? { [GenAiAttribute.RequestModel]: requestModel } : {}),
    };
  }

  private static errorAttributes(errorType: string | undefined): Attributes {
    return errorType ? { [ATTR_ERROR_TYPE]: errorType } : {};
  }
}
