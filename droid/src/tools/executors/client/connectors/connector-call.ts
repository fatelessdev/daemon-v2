import { setTimeout as delay } from 'node:timers/promises';

import {
  CallConnectorToolResponseSchema,
  CONNECTORS_API_ROUTES,
  type CallConnectorToolRequest,
} from '@factory/common/api/connectors';
import { fetch } from '@factory/droid-core/api/fetch';
import { FetchError, MetaError, ToolAbortError } from '@factory/logging/errors';

import { getConnectorApiConfig, getConnectorBackendScope } from '@/api/config';
import { resolveConnectorRequestSessionId } from '@/tools/executors/client/connectors/connector-session';
import { JSON_HEADERS } from '@/tools/executors/client/connectors/constants';
import {
  formatAuthRequired,
  formatCallToolResult,
} from '@/tools/executors/client/connectors/format';
import { invalidateConnectorToolsReminderCache } from '@/tools/executors/client/connectors/reminder';
import type {
  ConnectorCallOptions,
  ConnectorCallOutcome,
} from '@/tools/executors/client/connectors/types';

/**
 * Every connector call shares one upstream (Merge Agent Handler) rate limit
 * across all customers. Once the backend reports that limit (or our own
 * per-user limit) as exhausted, a session that keeps fanning out calls only
 * deepens the outage for every org, so later calls from this process wait out
 * an exponential cooldown that resets on the next success.
 */
const CONNECTOR_BACKOFF_BASE_MS = 1000;
const CONNECTOR_BACKOFF_MAX_MS = 30_000;
/**
 * A server-supplied Retry-After outranks the exponential cap, but a bogus
 * header must not park the session for an hour, so it gets its own ceiling.
 */
const CONNECTOR_RETRY_AFTER_MAX_MS = 120_000;
/** Spreads waiters so they do not all resume on the same instant. */
const CONNECTOR_BACKOFF_JITTER_RATIO = 0.25;

const connectorBackoff = { until: 0, consecutiveFailures: 0 };

function isConnectorThrottleError(error: unknown): error is FetchError {
  return (
    error instanceof FetchError &&
    (error.response.status === 429 || error.response.status === 503)
  );
}

function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(CONNECTOR_RETRY_AFTER_MAX_MS, seconds * 1000)
    : 0;
}

function recordConnectorThrottle(response: Response): void {
  connectorBackoff.consecutiveFailures += 1;
  const exponential = Math.min(
    CONNECTOR_BACKOFF_MAX_MS,
    CONNECTOR_BACKOFF_BASE_MS * 2 ** (connectorBackoff.consecutiveFailures - 1)
  );
  const waitMs = Math.max(exponential, retryAfterMs(response));
  connectorBackoff.until = Math.max(
    connectorBackoff.until,
    Date.now() + waitMs
  );
}

async function waitForConnectorBackoff(signal?: AbortSignal): Promise<void> {
  // A throttle reported while this call sleeps extends the deadline. Waking
  // on the original one would release the queued fan-out into the exhausted
  // upstream, so keep waiting until the deadline has actually passed.
  for (;;) {
    const remainingMs = connectorBackoff.until - Date.now();
    if (remainingMs <= 0) {
      return;
    }
    const jitterMs =
      remainingMs * CONNECTOR_BACKOFF_JITTER_RATIO * Math.random();
    await delay(remainingMs + jitterMs, undefined, signal ? { signal } : {});
  }
}

/** Test seam: clears process-wide backoff state between cases. */
export function resetConnectorBackoffForTests(): void {
  connectorBackoff.until = 0;
  connectorBackoff.consecutiveFailures = 0;
}

const UNEXPECTED_RESPONSE = {
  isError: true,
  value: 'Unexpected response shape from the connectors API.',
} satisfies Omit<ConnectorCallOutcome, 'backend'>;

/**
 * Invoke a single connector tool on the Factory backend and return formatted,
 * model-facing text. Auth-required responses are returned as a non-error with a
 * connect link (the caller surfaces it to the user) and drop the cached
 * connector tools, so once the user completes the link the new connection
 * surfaces on the next turn instead of waiting out the reminder cache TTL.
 * Shared by the ConnectApp connect flow and the unified direct-call routing
 * in executeTool so connector dispatch lives in exactly one place.
 */
export async function callConnectorTool(
  toolName: string,
  toolArguments: Record<string, unknown> | undefined,
  options?: ConnectorCallOptions
): Promise<ConnectorCallOutcome> {
  await waitForConnectorBackoff(options?.signal);
  // Resolved together after the wait, with no await between them, so the gate
  // cannot flip between choosing the backend, the scope naming it, and the
  // session it attributes.
  const apiConfig = getConnectorApiConfig();
  const backend = getConnectorBackendScope();
  const sessionId = resolveConnectorRequestSessionId();
  const body: CallConnectorToolRequest = {
    toolName,
    arguments: toolArguments,
    ...(sessionId ? { sessionId } : {}),
  };
  let response: Response;
  try {
    response = await fetch(
      CONNECTORS_API_ROUTES.toolsCall,
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(body),
        ...(options?.signal ? { signal: options.signal } : {}),
      },
      apiConfig
    );
  } catch (error) {
    if (isConnectorThrottleError(error)) {
      recordConnectorThrottle(error.response);
    }
    throw error;
  }
  connectorBackoff.consecutiveFailures = 0;
  const parsed = CallConnectorToolResponseSchema.safeParse(
    await response.json()
  );
  if (!parsed.success) {
    return { ...UNEXPECTED_RESPONSE, backend };
  }
  const data = parsed.data;
  const program = options?.destination === 'program';
  if (data.status === 'authentication_required') {
    invalidateConnectorToolsReminderCache(backend);
    // A model reads the connect link and relays it. A program would index
    // the prose as data and fail somewhere else, unnamed; it rejects here.
    return {
      isError: program,
      value: formatAuthRequired(data),
      authRequired: true,
      backend,
    };
  }
  return {
    isError: false,
    value: program ? data.content : formatCallToolResult(data.content),
    backend,
  };
}

/**
 * Shared abort contract for connector calls: a user cancellation (an
 * already-thrown {@link ToolAbortError}, an aborted signal, or a fetch
 * `AbortError`) is rethrown as a clean {@link ToolAbortError}; any other error
 * returns to the caller to surface through its own error shape.
 */
export function throwIfConnectorAbort(
  error: unknown,
  signal: AbortSignal | undefined
): void {
  if (error instanceof ToolAbortError) {
    throw error;
  }
  if (
    signal?.aborted ||
    (error instanceof Error && error.name === 'AbortError')
  ) {
    throw new ToolAbortError();
  }
}

/**
 * Route a by-name connector tool call through {@link callConnectorTool} and
 * return its model-facing text, applying the executeTool error contract:
 * cancellations surface as a clean {@link ToolAbortError}, error outcomes and
 * unexpected failures surface as a {@link MetaError} (preserving the original
 * `cause`). Owns the dispatch + abort/error translation so the generic tool
 * orchestrator keeps only the routing decision.
 */
export async function dispatchConnectorTool(
  toolName: string,
  toolArguments: Record<string, unknown> | undefined,
  options?: ConnectorCallOptions
): Promise<string> {
  try {
    const outcome = await callConnectorTool(toolName, toolArguments, options);
    if (outcome.isError) {
      throw new MetaError(outcome.value);
    }
    return outcome.value;
  } catch (error) {
    throwIfConnectorAbort(error, options?.signal);
    if (error instanceof MetaError) {
      throw error;
    }
    throw new MetaError(
      error instanceof Error ? error.message : 'Connector tool call failed',
      { cause: error }
    );
  }
}

/**
 * Safety-net message for a stale transcript (or habit) that still calls the
 * retired ConnectorSearch tool: redirect to the direct by-name + ConnectApp
 * flow instead of a bare "unknown tool" error.
 */
export function getRetiredConnectorSearchMessage(): string {
  return 'ConnectorSearch has been retired. Connected apps now expose their tools directly in the unified tool list — load one with ToolSearch (query "select:<name>") and call it by name. To connect a new app, use the ConnectApp tool.';
}
