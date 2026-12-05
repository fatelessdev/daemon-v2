import { createHash } from 'node:crypto';

import {
  ApiProvider,
  ThinkingDisplay,
} from '@factory/droid-sdk-core/protocol/llm';
import { logWarn } from '@factory/logging';
import { resolveCustomEndpointApiProvider } from '@factory/utils/llm';

import {
  extractHttpStatus,
  extractProviderErrorType,
  isPossibleThinkingDisplayRejection,
  isThinkingBlockBindingRejectionError,
  isThinkingBlockBindingRequiredError,
} from '../errors/utils';

function isAbortedSendResult(result: unknown): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    'wasAborted' in result &&
    (result as { wasAborted?: unknown }).wasAborted === true
  );
}

/**
 * Shared retry-once coordinator for per-route thinking capability fallbacks.
 */
type FallbackWarningKind =
  | 'display_refused'
  | 'block_binding_enabled'
  | 'block_binding_disabled';

async function runRetryOnceRouteFallback<T>({
  send,
  signal,
  shouldRetry,
  onBeforeRetry,
  onRetrySuccess,
  onRetryError,
  ignoreAbortedRetryResult = false,
}: {
  send: () => Promise<T>;
  signal: AbortSignal;
  shouldRetry: (error: unknown) => boolean;
  onBeforeRetry: (error: unknown) => void;
  onRetrySuccess: (initialError: unknown) => {
    kind: FallbackWarningKind;
    metadata: Record<string, unknown>;
  };
  onRetryError: (retryError: unknown, initialError: unknown) => unknown;
  ignoreAbortedRetryResult?: boolean;
}): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (signal.aborted || !shouldRetry(error)) {
      throw error;
    }
    onBeforeRetry(error);
    let result: T;
    try {
      result = await send();
    } catch (retryError) {
      throw onRetryError(retryError, error);
    }
    if (
      ignoreAbortedRetryResult &&
      (signal.aborted || isAbortedSendResult(result))
    ) {
      return result;
    }
    const warning = onRetrySuccess(error);
    if (warning.kind === 'display_refused') {
      logWarn(
        '[LLM] Provider refused thinking display updates; later requests on this provider and model skip them',
        warning.metadata
      );
    } else if (warning.kind === 'block_binding_enabled') {
      logWarn(
        '[LLM] Enabled thinking.block_binding drop_block for BYOK endpoint after prefix mismatch',
        warning.metadata
      );
    } else {
      logWarn(
        '[LLM] Disabled learned thinking.block_binding for BYOK endpoint after rejection; retried without it',
        warning.metadata
      );
    }
    return result;
  }
}

// Provider and model pairs that refused `thinking.display: "updates"`. Later
// requests on a refused pair skip the display for the rest of the process.
const thinkingDisplayRefusedRoutes = new Set<string>();

function thinkingDisplayRouteKey(
  apiProvider: ApiProvider | undefined,
  model: string
): string {
  return `${apiProvider ?? 'default'}:${model}`;
}

export function resetThinkingDisplayRefusalsForTesting(): void {
  thinkingDisplayRefusedRoutes.clear();
}

/**
 * One Anthropic send's progress-update requests: which display each attempt
 * asks for, and one retry without updates when a provider refuses them.
 */
export function createThinkingDisplayFallback({
  sessionThinkingDisplay,
  model,
  sessionId,
}: {
  sessionThinkingDisplay: ThinkingDisplay | undefined;
  model: string;
  sessionId: string;
}) {
  let attemptUsedUpdates = false;
  let updatesAttemptProvider: ApiProvider | undefined;

  return {
    /** The display to request on this provider: none once it refused updates. */
    displayFor(apiProvider: ApiProvider | undefined) {
      return thinkingDisplayRefusedRoutes.has(
        thinkingDisplayRouteKey(apiProvider, model)
      )
        ? undefined
        : sessionThinkingDisplay;
    },

    /**
     * Records whether the attempt about to be sent asks for updates, and
     * returns whether its thinking blocks are progress updates for the user.
     */
    recordAttempt(
      thinking: { type?: string; display?: string } | undefined,
      apiProvider: ApiProvider | undefined
    ): boolean {
      attemptUsedUpdates = thinking?.display === ThinkingDisplay.Updates;
      if (attemptUsedUpdates) updatesAttemptProvider = apiProvider;
      // between_tools rejects a display field, yet its thinking blocks are
      // always user-facing progress notes.
      return (
        attemptUsedUpdates ||
        (thinking?.type === 'between_tools' &&
          sessionThinkingDisplay === ThinkingDisplay.Updates)
      );
    },

    /**
     * Runs `send`. When its last attempt asked for updates and the provider
     * refused them, records the route and runs `send` once more without them.
     */
    async send<T>(send: () => Promise<T>, signal: AbortSignal): Promise<T> {
      let refusedRoute: string | undefined;
      let recordedRefusal = false;

      return runRetryOnceRouteFallback({
        send,
        signal,
        shouldRetry: (error) =>
          attemptUsedUpdates && isPossibleThinkingDisplayRejection(error),
        onBeforeRetry: () => {
          refusedRoute = thinkingDisplayRouteKey(updatesAttemptProvider, model);
          recordedRefusal = !thinkingDisplayRefusedRoutes.has(refusedRoute);
          thinkingDisplayRefusedRoutes.add(refusedRoute);
        },
        onRetrySuccess: (initialError) => ({
          kind: 'display_refused' as const,
          metadata: {
            modelId: model,
            apiProvider: updatesAttemptProvider,
            sessionId,
            statusCode: extractHttpStatus(initialError),
            reason: extractProviderErrorType(initialError),
          },
        }),
        onRetryError: (retryError) => {
          // It failed without the display too, so the refusal was not about it.
          // A concurrent request may have recorded the route, so leave its entry.
          if (recordedRefusal && refusedRoute !== undefined) {
            thinkingDisplayRefusedRoutes.delete(refusedRoute);
          }
          return retryError;
        },
      });
    },
  };
}

// BYOK endpoint + model + credential/header routes that proved support for
// Anthropic's preserved-thinking `thinking.block_binding` (`drop_block`) after
// a prefix-binding 400. Bounded so long-lived daemons never grow unboundedly.
const DEFAULT_MAX_LEARNED_BLOCK_BINDING_ROUTES = 256;
let maxLearnedBlockBindingRoutes = DEFAULT_MAX_LEARNED_BLOCK_BINDING_ROUTES;
const thinkingBlockBindingEnabledRoutes = new Set<string>();

interface ThinkingBlockBindingCustomModel {
  baseUrl?: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
}

function normalizeHttpEndpoint(url: string | undefined): string | undefined {
  if (!url || !URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin.toLowerCase()}${normalizedPath}`;
}

function isDirectAnthropicEndpointUrl(url: string | undefined): boolean {
  if (!url || !URL.canParse(url)) return false;
  return (
    new URL(url).protocol === 'https:' &&
    resolveCustomEndpointApiProvider(url) === ApiProvider.ANTHROPIC
  );
}

function hashRouteAuthContext(
  customModel: ThinkingBlockBindingCustomModel
): string {
  const normalizedHeaders = customModel.extraHeaders
    ? Object.entries(customModel.extraHeaders)
        .map(([k, v]) => [k.toLowerCase(), v] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    : [];
  const payload = JSON.stringify([customModel.apiKey ?? '', normalizedHeaders]);
  return createHash('sha256').update(payload).digest('hex');
}

function thinkingBlockBindingRouteKey(
  customModel: ThinkingBlockBindingCustomModel,
  model: string
): string | undefined {
  const endpoint = normalizeHttpEndpoint(customModel.baseUrl);
  if (!endpoint) return undefined;
  return `${endpoint}:${model}:${hashRouteAuthContext(customModel)}`;
}

function rememberBlockBindingRoute(routeKey: string): void {
  if (thinkingBlockBindingEnabledRoutes.has(routeKey)) return;
  while (
    thinkingBlockBindingEnabledRoutes.size >= maxLearnedBlockBindingRoutes
  ) {
    const oldest = thinkingBlockBindingEnabledRoutes.values().next().value;
    if (oldest === undefined) break;
    thinkingBlockBindingEnabledRoutes.delete(oldest);
  }
  thinkingBlockBindingEnabledRoutes.add(routeKey);
}

export function resetThinkingBlockBindingRoutesForTesting(): void {
  thinkingBlockBindingEnabledRoutes.clear();
  maxLearnedBlockBindingRoutes = DEFAULT_MAX_LEARNED_BLOCK_BINDING_ROUTES;
}

export function setMaxLearnedThinkingBlockBindingRoutesForTesting(
  limit: number
): void {
  maxLearnedBlockBindingRoutes = Math.max(1, limit);
}

export function getLearnedThinkingBlockBindingRouteCountForTesting(): number {
  return thinkingBlockBindingEnabledRoutes.size;
}

export function getMaxLearnedThinkingBlockBindingRoutesForTesting(): number {
  return maxLearnedBlockBindingRoutes;
}

/**
 * BYOK preserved-thinking block-binding controller for Anthropic requests:
 * - Identifies direct `api.anthropic.com` BYOK endpoints so
 *   `configureAnthropicRequest` can proactively apply its model rule.
 * - For arbitrary BYOK proxies/gateways (which may front Bedrock/Vertex or
 *   strip unknown thinking fields), leaves `block_binding` unset until the
 *   endpoint itself returns Anthropic's prefix-binding 400 instructing
 *   `thinking.block_binding` + `thinking-binding-controls`, then retries once
 *   with a per-send override and caches the `(endpoint, model, authHash)` route
 *   only after a non-aborted retry succeeds.
 * - When a send carrying a learned binding receives an HTTP 400 naming
 *   `block_binding` or `thinking-binding-controls`, unlearns the route and
 *   retries once plain so the turn recovers instead of failing.
 */
export function createThinkingBlockBindingFallback({
  customModel,
  model,
  bedrockEnabled,
  sessionId,
}: {
  customModel: ThinkingBlockBindingCustomModel | null | undefined;
  model: string;
  bedrockEnabled: boolean;
  sessionId: string;
}) {
  const routeKey =
    customModel && !bedrockEnabled
      ? thinkingBlockBindingRouteKey(customModel, model)
      : undefined;
  const directAnthropicEndpoint =
    Boolean(customModel) &&
    !bedrockEnabled &&
    isDirectAnthropicEndpointUrl(customModel?.baseUrl);

  let attemptUsedAdaptiveWithoutBinding = false;
  let attemptUsedAdaptiveWithBinding = false;
  let attemptUsedLearnedBinding = false;
  let retryWithBinding = false;

  const classifyRetryMode = (
    error: unknown
  ): 'learn' | 'unlearn' | undefined => {
    if (routeKey === undefined) return undefined;
    if (
      attemptUsedAdaptiveWithoutBinding &&
      isThinkingBlockBindingRequiredError(error)
    ) {
      return 'learn';
    }
    if (
      attemptUsedLearnedBinding &&
      attemptUsedAdaptiveWithBinding &&
      isThinkingBlockBindingRejectionError(error)
    ) {
      return 'unlearn';
    }
    return undefined;
  };

  return {
    /**
     * Whether this BYOK send targets Anthropic's direct public HTTPS endpoint
     * (and is not Bedrock-routed).
     */
    isDirectAnthropicEndpoint(): boolean {
      return directAnthropicEndpoint;
    },

    /**
     * One-way override for `configureAnthropicRequest`: `true` during an
     * active binding-probe retry or after this `(endpoint, model, authHash)`
     * route has proved support for `thinking.block_binding`.
     */
    shouldForceBinding(): boolean {
      if (retryWithBinding) return true;
      const fromLearnedRoute =
        routeKey !== undefined &&
        thinkingBlockBindingEnabledRoutes.has(routeKey);
      attemptUsedLearnedBinding = fromLearnedRoute;
      return fromLearnedRoute;
    },

    /** Records whether the outgoing attempt sent adaptive thinking with or without `block_binding`. */
    recordAttempt(
      thinking: { type?: string; block_binding?: unknown } | undefined
    ): void {
      attemptUsedAdaptiveWithoutBinding =
        thinking?.type === 'adaptive' && thinking.block_binding === undefined;
      attemptUsedAdaptiveWithBinding =
        thinking?.type === 'adaptive' && thinking.block_binding !== undefined;
    },

    /**
     * Runs `send`.
     * - When a BYOK adaptive-thinking request without `block_binding` fails
     *   with Anthropic's prefix-binding 400, retries once with `drop_block` and
     *   remembers the route only on a confirmed non-aborted retry.
     * - When a request carrying a learned binding fails with an HTTP 400
     *   rejecting `block_binding` or `thinking-binding-controls`, unlearns the
     *   route and retries once plain.
     */
    async send<T>(send: () => Promise<T>, signal: AbortSignal): Promise<T> {
      let retryMode: 'learn' | 'unlearn' | undefined;

      return runRetryOnceRouteFallback({
        send,
        signal,
        ignoreAbortedRetryResult: true,
        shouldRetry: (error) => classifyRetryMode(error) !== undefined,
        onBeforeRetry: (error) => {
          retryMode = classifyRetryMode(error);
          if (retryMode === 'learn') {
            retryWithBinding = true;
          } else if (retryMode === 'unlearn') {
            retryWithBinding = false;
            if (routeKey !== undefined) {
              thinkingBlockBindingEnabledRoutes.delete(routeKey);
            }
          }
        },
        onRetrySuccess: (initialError) => {
          if (retryMode === 'learn') {
            if (routeKey !== undefined) {
              rememberBlockBindingRoute(routeKey);
            }
            return {
              kind: 'block_binding_enabled' as const,
              metadata: {
                modelId: model,
                sessionId,
                statusCode: extractHttpStatus(initialError),
                reason: 'thinking_block_binding_required',
              },
            };
          }
          return {
            kind: 'block_binding_disabled' as const,
            metadata: {
              modelId: model,
              sessionId,
              statusCode: extractHttpStatus(initialError),
              reason: 'thinking_block_binding_rejected',
            },
          };
        },
        onRetryError: (retryError, initialError) => {
          if (retryMode === 'learn') {
            // The retry failed for any reason, so the route remains unproven
            // without touching entries confirmed by concurrent callers. Rethrow
            // the original prefix-mismatch error so AgentLoop's
            // `isThinkingSignatureError` history-stripping recovery still runs.
            logWarn(
              '[LLM] BYOK thinking.block_binding retry failed; falling back to signature recovery',
              {
                modelId: model,
                sessionId,
                statusCode: extractHttpStatus(retryError),
                reason: 'thinking_block_binding_retry_failed',
              }
            );
            return initialError;
          }
          return retryError;
        },
      });
    },
  };
}
