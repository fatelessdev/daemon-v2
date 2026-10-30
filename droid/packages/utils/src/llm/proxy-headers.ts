import { LLM_PROXY_STREAM_DEADLINE_HEADER } from '@factory/common/api/llm-proxy';
import {
  FACTORY_OPENAI_ORG_ID,
  OPENAI_PLATFORM_HEADER,
} from '@factory/common/llm';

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
