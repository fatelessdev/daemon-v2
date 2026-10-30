/**
 * Gates that keep model and user content off agent-trace spans: the policy
 * gate for content attributes (customer-collector-only, explicit opt-in) and
 * the shape gates for model-originated identifiers, which the raw spans and
 * their GenAI projections both carry.
 */

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { getFlag } from '@factory/runtime/feature-flags';

import { isOtelMessageContentOptedIn } from '@/environment';
import {
  INVALID_TOOL_NAME,
  INVALID_TOOL_USE_ID,
  SPAN_NAME_SUBJECT_REGEX,
} from '@/telemetry/agent/constants';
import type { SpanContentGateDeps } from '@/telemetry/agent/types';
import { isAggregateGranularity } from '@/telemetry/customer/granularity';

import type { TelemetrySettings } from '@factory/common/settings';

/**
 * The one tool-name gate every span-name writer applies: the agent trace
 * before it writes the span name and `tool.name`, the GenAI mapper before it
 * rebuilds the exported span name from that attribute. The placeholder passes
 * the subject regex, so a sanitized name is always usable as a span-name
 * subject and the raw span and its projection name a hallucinated call
 * identically.
 *
 * Lives here rather than in AgentTelemetry so the mapper can import the gate
 * without the orchestrator behind it.
 */
export function sanitizeToolName(toolName: string): string {
  return SPAN_NAME_SUBJECT_REGEX.test(toolName) ? toolName : INVALID_TOOL_NAME;
}

/**
 * Shape gate for `tool.use_id`. The id is model-originated (providers echo
 * ids the model authored), and the attribute is on the agent-span allowlist
 * that survives mapping failures, so it crosses the same identifier check as
 * tool names rather than riding out verbatim. An id that fails the shape
 * correlates with nothing, so the constant placeholder loses nothing.
 */
export function sanitizeToolUseId(toolUseId: string): string {
  return SPAN_NAME_SUBJECT_REGEX.test(toolUseId)
    ? toolUseId
    : INVALID_TOOL_USE_ID;
}

/**
 * Whether the operator has opted into message content, ignoring where it could
 * be sent. The org-managed value is authoritative in both directions; with it
 * unset, the SensitiveCustomerOtel flag OR OTEL_LOG_MESSAGE_CONTENT enables it.
 *
 * Callers wanting the effective answer for a span want
 * {@link isSpanContentEnabled} instead: this ignores sink availability.
 */
function isMessageContentLoggingAllowed(
  managedTelemetry?: TelemetrySettings
): boolean {
  return (
    managedTelemetry?.logMessageContent ??
    (getFlag(FactoryFeatureFlags.SensitiveCustomerOtel) ||
      isOtelMessageContentOptedIn())
  );
}

/**
 * Whether a content attribute may be written on an agent-trace span right now.
 *
 * Read at every content write rather than cached: remote flags settle after
 * telemetry starts, and the answer must follow them.
 */
export function isSpanContentEnabled(deps: SpanContentGateDeps): boolean {
  if (!deps.hasDistinctCustomerTraceSink) return false;
  // Content is per-individual by nature, so aggregate granularity withholds it
  // no matter who opted in.
  if (isAggregateGranularity(deps.managedTelemetry)) return false;
  return isMessageContentLoggingAllowed(deps.managedTelemetry);
}
