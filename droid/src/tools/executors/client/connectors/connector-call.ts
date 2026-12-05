import { setTimeout as delay } from 'node:timers/promises';

import {
  CallConnectorToolResponseSchema,
  CONNECTORS_API_ROUTES,
  type CallConnectorToolRequest,
} from '@factory/common/api/connectors';
import { ToolExecutionErrorType } from '@factory/common/session';
import { fetch } from '@factory/droid-core/api/fetch';
import { Metric, Metrics } from '@factory/logging';
import { FetchError, MetaError, ToolAbortError } from '@factory/logging/errors';
import {
  type ConnectorRateLimitScope,
  connectorRateLimitScopeOf,
  connectorRateLimitWaitSeconds,
  parseRetryAfterMs,
} from '@factory/utils/connectors';

import { toolCallAttributedPeople } from '@/agent/turnContext';
import { getConnectorApiConfig, getConnectorBackendScope } from '@/api/config';
import { ToolFeedbackError } from '@/hooks/errors';
import { connectorOf } from '@/tools/executors/client/connectors/connector-name';
import { resolveConnectorSessionId } from '@/tools/executors/client/connectors/connector-session';
import { invalidateConnectorToolsReminderCache } from '@/tools/executors/client/connectors/connector-tools-selection';
import {
  AUTHENTICATE_TOOL_PREFIX,
  JSON_HEADERS,
} from '@/tools/executors/client/connectors/constants';
import {
  formatAuthRequired,
  formatCallToolResult,
  formatConnectorRateLimited,
} from '@/tools/executors/client/connectors/format';
import type {
  ConnectorCallOptions,
  ConnectorCallOutcome,
} from '@/tools/executors/client/connectors/types';
import type { CliClientToolDependencies } from '@/tools/types';

/**
 * The attribution a tool call's dependencies put on its connector request:
 * the session and message its turn ran for, and the people it is attributed
 * to.
 */
export function connectorAttributionOptions({
  attribution,
  approvedBy,
}: Pick<CliClientToolDependencies, 'attribution' | 'approvedBy'>): Pick<
  ConnectorCallOptions,
  'sessionId' | 'messageId' | 'attribution'
> {
  return {
    sessionId: attribution?.sessionId,
    messageId: attribution?.messageId,
    attribution: toolCallAttributedPeople(attribution, approvedBy),
  };
}

/**
 * Every connector call shares one upstream (Merge Agent Handler) service.
 * Once the backend reports it unavailable, a session that keeps fanning out
 * calls only deepens the outage for every org, so later calls from this
 * process wait out an exponential cooldown that resets on the next success.
 * Rate limits (429) are handled separately: see {@link connectorRateLimitWindows}.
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

/**
 * Open rate-limit windows per connector backend. A 429 is answered to the
 * model at once rather than slept through, and calls made before the window
 * closes are refused locally with the time left, so neither a waiting tool
 * call nor a retrying model spends the quota being waited out.
 */
const connectorRateLimitWindows = new Map<
  string,
  { until: number; scope: ConnectorRateLimitScope }
>();

function isConnectorUnavailableError(error: unknown): error is FetchError {
  return error instanceof FetchError && error.response.status === 503;
}

export function isConnectorRateLimitError(error: unknown): error is FetchError {
  return error instanceof FetchError && error.response.status === 429;
}

/** The public `code` on a 429's JSON body, kept by FetchError as its text. */
export function rateLimitCodeOf(error: FetchError): unknown {
  const body = error.metadata?.errorMessage;
  if (typeof body !== 'string') {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed !== null && typeof parsed === 'object'
      ? Reflect.get(parsed, 'code')
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Opens (or keeps) the backend's window for a 429. Returns the scope this
 * response reported, for telemetry, and the window now enforced, for the
 * notice: a shorter window landing while a longer one is open does not
 * shorten it, so the model must be told the longer wait.
 */
function openConnectorRateLimitWindow(
  backend: string,
  error: FetchError
): {
  responseScope: ConnectorRateLimitScope;
  enforced: { scope: ConnectorRateLimitScope; retryAfterSeconds: number };
} {
  const retryAfterSeconds = connectorRateLimitWaitSeconds(
    error.response.headers.get('retry-after')
  );
  const scope = connectorRateLimitScopeOf(rateLimitCodeOf(error));
  const until = Date.now() + retryAfterSeconds * 1000;
  const current = connectorRateLimitWindows.get(backend);
  const retained =
    current && current.until > until ? current : { until, scope };
  connectorRateLimitWindows.set(backend, retained);
  return {
    responseScope: scope,
    enforced: {
      scope: retained.scope,
      retryAfterSeconds: Math.ceil((retained.until - Date.now()) / 1000),
    },
  };
}

function currentConnectorRateLimit(
  backend: string
): { scope: ConnectorRateLimitScope; retryAfterSeconds: number } | undefined {
  const window = connectorRateLimitWindows.get(backend);
  if (!window) {
    return undefined;
  }
  const remainingMs = window.until - Date.now();
  if (remainingMs <= 0) {
    connectorRateLimitWindows.delete(backend);
    return undefined;
  }
  return {
    scope: window.scope,
    retryAfterSeconds: Math.ceil(remainingMs / 1000),
  };
}

function recordConnectorRateLimit(
  toolName: string,
  scope: ConnectorRateLimitScope,
  outcome: 'rejected' | 'short_circuited'
): void {
  Metrics.addToCounter(Metric.CONNECTOR_CLIENT_RATE_LIMIT_COUNT, 1, {
    connector: connectorOf(toolName),
    rateLimitScope: scope,
    outcome,
  });
}

function retryAfterMs(response: Response): number {
  return Math.min(
    CONNECTOR_RETRY_AFTER_MAX_MS,
    parseRetryAfterMs(response.headers.get('retry-after')) ?? 0
  );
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
  connectorRateLimitWindows.clear();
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
  // cannot flip between choosing the backend and the scope naming it.
  const apiConfig = getConnectorApiConfig();
  const backend = getConnectorBackendScope();
  const openRateLimit = currentConnectorRateLimit(backend);
  if (openRateLimit) {
    recordConnectorRateLimit(toolName, openRateLimit.scope, 'short_circuited');
    return {
      isError: true,
      value: formatConnectorRateLimited({ ...openRateLimit, sent: false }),
      backend,
    };
  }
  // Attribution only: the backend authenticates the principal from the API
  // key and records these beside it, so a session running as a service
  // account can be traced to the person whose message produced the call.
  const sessionId = resolveConnectorSessionId(options?.sessionId);
  const messageId = options?.messageId;
  const attribution = options?.attribution;
  const body: CallConnectorToolRequest = {
    toolName,
    arguments: toolArguments,
    ...(sessionId ? { sessionId } : {}),
    ...(messageId ? { messageId } : {}),
    ...(attribution?.length ? { attribution: [...attribution] } : {}),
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
    if (isConnectorRateLimitError(error)) {
      const rateLimit = openConnectorRateLimitWindow(backend, error);
      recordConnectorRateLimit(toolName, rateLimit.responseScope, 'rejected');
      return {
        isError: true,
        value: formatConnectorRateLimited({
          ...rateLimit.enforced,
          sent: true,
        }),
        backend,
      };
    }
    if (isConnectorUnavailableError(error)) {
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
    isError: data.isError === true,
    value: program ? data.content : formatCallToolResult(data.content),
    backend,
  };
}

/**
 * Ask the connectors backend to connect `slug` through its
 * `authenticate_<slug>` tool. An auth-required outcome carries the connect
 * link to show the user. Any other success means the app is already connected
 * (typically right after the user completed a link), so the cached connector
 * tools are dropped and the app's tools enter the catalog on the next request
 * instead of after the reminder cache TTL.
 */
export async function authenticateConnector(
  slug: string,
  options?: ConnectorCallOptions
): Promise<ConnectorCallOutcome> {
  const outcome = await callConnectorTool(
    `${AUTHENTICATE_TOOL_PREFIX}${slug}`,
    undefined,
    options
  );
  if (!outcome.isError && !outcome.authRequired) {
    invalidateConnectorToolsReminderCache(outcome.backend);
  }
  return outcome;
}

/**
 * Abort contract for an optional connector call that runs under its own
 * deadline as well as the caller's signal: only the caller's cancellation is
 * rethrown, as a clean {@link ToolAbortError}. An `AbortError` from the
 * internal deadline returns, so the caller can fall back instead of
 * cancelling the whole tool call.
 */
export function throwIfCallerAborted(
  error: unknown,
  callerSignal: AbortSignal | undefined
): void {
  if (error instanceof ToolAbortError) {
    throw error;
  }
  if (callerSignal?.aborted) {
    throw new ToolAbortError();
  }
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
 * cancellations surface as a clean {@link ToolAbortError}; an error outcome
 * (the upstream tool's own failure, a rate-limit notice) surfaces as a
 * {@link ToolFeedbackError}, the tool error the model reads within the
 * result budget, since an upstream failure is as long as the upstream makes
 * it; unexpected failures surface as a {@link MetaError} (preserving the
 * original `cause`). Owns the dispatch + abort/error translation so the
 * generic tool orchestrator keeps only the routing decision.
 */
export async function dispatchConnectorTool(
  toolName: string,
  toolArguments: Record<string, unknown> | undefined,
  options?: ConnectorCallOptions
): Promise<string> {
  try {
    const outcome = await callConnectorTool(toolName, toolArguments, options);
    if (outcome.isError) {
      throw new ToolFeedbackError(
        outcome.value,
        outcome.value,
        ToolExecutionErrorType.ExternalAPIError
      );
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
