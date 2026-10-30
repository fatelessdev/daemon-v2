/**
 * Fixed values of the GenAI surface: the agent's name, the units and bucket
 * advice of its instruments. Value spaces live in `genai/enums.ts`; the two
 * general semconv attribute keys the surface uses (`error.type`,
 * `server.address`) come from `@opentelemetry/semantic-conventions`, which
 * ships both as stable.
 */

import { GenAiMetricName } from '@/telemetry/genai/enums';

/** Value of `gen_ai.agent.name` on every span the CLI maps. */
export const GEN_AI_AGENT_NAME = 'droid';

/**
 * `error.type` of a mapped `execute_tool` span whose call the approver turned
 * down. The raw `tool.decision` is not part of the mapped surface, so this is
 * how a consumer tells a denied call from one that ran and failed.
 */
export const REJECTED_TOOL_ERROR_TYPE = 'rejected';

/**
 * Instrumentation scope of the `gen_ai.*` instruments. It replaces the
 * `cli-customer-metrics` mirror on the customer metric leg under the `genai`
 * format, and is dropped from Factory's leg in every format.
 */
export const GENAI_METER_NAME = 'cli-genai-metrics';

/**
 * UCUM unit per instrument. `s` is the semconv unit for every GenAI duration —
 * seconds, not the milliseconds the rest of the CLI's metrics report in.
 */
export const GEN_AI_METRIC_UNITS: Record<GenAiMetricName, string> = {
  [GenAiMetricName.TokenUsage]: '{token}',
  [GenAiMetricName.OperationDuration]: 's',
  [GenAiMetricName.TimeToFirstChunk]: 's',
  [GenAiMetricName.ExecuteToolDuration]: 's',
  [GenAiMetricName.InvokeAgentDuration]: 's',
  [GenAiMetricName.InvokeAgentInferenceCalls]: '{inference_call}',
  [GenAiMetricName.InvokeAgentToolCalls]: '{tool_call}',
};

/** Bucket advice semconv gives for `gen_ai.client.token.usage`. */
export const TOKEN_USAGE_BUCKET_BOUNDARIES: readonly number[] = [
  1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304,
  16777216, 67108864,
];

/** Bucket advice semconv gives for every GenAI duration histogram. */
export const DURATION_BUCKET_BOUNDARIES: readonly number[] = [
  0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48,
  40.96, 81.92,
];
