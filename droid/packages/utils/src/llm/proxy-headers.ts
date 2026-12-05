import {
  LLM_PROXY_STREAM_DEADLINE_HEADER,
  UsageClientAttributionWriteSchema,
} from '@factory/common/api/llm-proxy';
import {
  FACTORY_OPENAI_ORG_ID,
  OPENAI_PLATFORM_HEADER,
  ROOT_TURN_ID_HEADER,
  ROUTER_ID_HEADER,
  TURN_ID_HEADER,
  TURN_TRIGGER_HEADER,
} from '@factory/common/llm';
import {
  FACTORY_CLIENT_HEADER,
  FACTORY_CLIENT_VERSION,
  FACTORY_EXEC_INPUT_FORMAT_HEADER,
  FACTORY_EXEC_OUTPUT_FORMAT_HEADER,
  FACTORY_REQUEST_SURFACE_HEADER,
  FACTORY_SDK_HEADER,
} from '@factory/droid-sdk-core/protocol/droid';
import { parseSdkClientMetadata } from '@factory/droid-sdk-core/protocol/shared';

import type { UsageClientAttribution } from '@factory/common/api/llm-proxy';

/**
 * Header hygiene for LLM proxies. Both the SaaS proxy (`apps/backend`) and the
 * on-prem proxy (`apps/prem`) forward a client's request to a model provider,
 * so the rule for what each provider protocol may see lives here once rather
 * than being copied per app.
 */

const COMMON_UPSTREAM_HEADERS = ['accept', 'content-type'];

const ANTHROPIC_UPSTREAM_HEADERS = new Set([
  ...COMMON_UPSTREAM_HEADERS,
  'anthropic-beta',
  'anthropic-version',
]);

const OPENAI_UPSTREAM_HEADERS = new Set([
  ...COMMON_UPSTREAM_HEADERS,
  'openai-beta',
]);

const OPENAI_COMPATIBLE_UPSTREAM_HEADERS = new Set(COMMON_UPSTREAM_HEADERS);

/**
 * Copies only the caller-controlled headers consumed by an upstream protocol.
 * Provider credentials, attribution, affinity, and signing headers are never
 * copied from the caller; canonical values are added after filtering.
 */
function prepareAllowlistedUpstreamHeaders(
  requestHeaders: Headers,
  allowedHeaders: ReadonlySet<string>
): Headers {
  const upstreamHeaders = new Headers();
  allowedHeaders.forEach((key) => {
    const value = requestHeaders.get(key);
    if (value !== null) {
      upstreamHeaders.set(key, value);
    }
  });
  return upstreamHeaders;
}

/** Builds headers for Anthropic Messages-compatible endpoints. */
export function prepareAnthropicUpstreamHeaders(
  requestHeaders: Headers
): Headers {
  return prepareAllowlistedUpstreamHeaders(
    requestHeaders,
    ANTHROPIC_UPSTREAM_HEADERS
  );
}

/**
 * Builds the bounded header set forwarded to direct OpenAI endpoints. OpenAI's
 * edge rejects requests above a fixed header-count limit, so this must remain
 * an allowlist rather than accepting the client-controlled `openai-*` prefix.
 */
export function prepareOpenAIUpstreamHeaders(requestHeaders: Headers): Headers {
  const upstreamHeaders = prepareAllowlistedUpstreamHeaders(
    requestHeaders,
    OPENAI_UPSTREAM_HEADERS
  );
  upstreamHeaders.set(OPENAI_PLATFORM_HEADER, FACTORY_OPENAI_ORG_ID);
  return upstreamHeaders;
}

/** Builds headers for OpenAI-compatible endpoints operated by other vendors. */
export function prepareOpenAICompatibleUpstreamHeaders(
  requestHeaders: Headers
): Headers {
  return prepareAllowlistedUpstreamHeaders(
    requestHeaders,
    OPENAI_COMPATIBLE_UPSTREAM_HEADERS
  );
}

/**
 * The turn facts and the router a request carries in Factory headers, as raw
 * input for `UsageClientAttributionWriteSchema`.
 */
export function getUsageTurnAttributionHeaderValues(headers: Headers) {
  return {
    turn_id: headers.get(TURN_ID_HEADER),
    turn_trigger: headers.get(TURN_TRIGGER_HEADER),
    root_turn_id: headers.get(ROOT_TURN_ID_HEADER),
    router_id: headers.get(ROUTER_ID_HEADER),
  };
}

/**
 * Decodes the caller facts a request carries in Factory headers. Proxies read
 * them from HTTP requests; a Responses WebSocket client sends the same decoded
 * snapshot with each turn, so both transports attribute usage identically.
 */
export function getUsageClientAttributionFromHeaders(
  headers: Headers
): UsageClientAttribution {
  return UsageClientAttributionWriteSchema.parse({
    ...getUsageTurnAttributionHeaderValues(headers),
    client_type: headers.get(FACTORY_CLIENT_HEADER),
    client_version: headers.get(FACTORY_CLIENT_VERSION),
    sdk: parseSdkClientMetadata(headers.get(FACTORY_SDK_HEADER) ?? ''),
    request_surface: headers.get(FACTORY_REQUEST_SURFACE_HEADER),
    exec_output_format: headers.get(FACTORY_EXEC_OUTPUT_FORMAT_HEADER),
    exec_input_format: headers.get(FACTORY_EXEC_INPUT_FORMAT_HEADER),
  });
}

/** Reads the stream deadline a proxy advertises; a malformed value counts as absent. */
export function parseStreamDeadlineHeader(
  headers: Headers | undefined
): number | undefined {
  const deadlineMs = Number(headers?.get(LLM_PROXY_STREAM_DEADLINE_HEADER));
  return Number.isSafeInteger(deadlineMs) && deadlineMs > 0
    ? deadlineMs
    : undefined;
}

/** Advertises a stream deadline, or removes the header when there is none. */
export function setStreamDeadlineHeader(
  headers: Headers,
  deadlineMs: number | undefined
): void {
  if (deadlineMs === undefined) {
    headers.delete(LLM_PROXY_STREAM_DEADLINE_HEADER);
  } else {
    headers.set(LLM_PROXY_STREAM_DEADLINE_HEADER, String(deadlineMs));
  }
}
