import {
  InsufficientScopeError,
  isJSONRPCErrorResponse,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  UnauthorizedError,
  SUPPORTED_PROTOCOL_VERSIONS,
  UnsupportedProtocolVersionError,
} from '@modelcontextprotocol/client';

import { HttpStatusCode } from '@factory/logging/errors';

import { isMcpServerConnectTimeoutError } from '@/mcp/clients/shared';
import type { McpConnectBudget } from '@/mcp/clients/shared';
import {
  MCP_HEADER_MISMATCH_ERROR_CODE,
  MCP_LEGACY_HANDSHAKE_REJECTION_STATUSES,
  MCP_MODERN_PROTOCOL_VERSION,
  McpEraPlans,
} from '@/mcp/constants';
import {
  McpEraEvidence,
  McpEraNegotiation,
  McpEraPlanSource,
  McpProbeTransport,
} from '@/mcp/enums';
import type {
  ILogger,
  McpEraConnection,
  McpEraPlan,
  McpProtocolEraContext,
} from '@/mcp/types';
import { McpOAuthGuidanceError } from '@/services/mcp/oauth/core/errors';

function* errorChain(error: unknown): Generator<unknown> {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    yield current;
    current = current instanceof Error ? current.cause : undefined;
  }
}

/**
 * Whether `link` fails (or prompts the user) the same way under either era:
 * an SDK request timeout, the OAuth flow, or a 401/403.
 */
function isAuthWallOrRequestTimeout(link: unknown): boolean {
  return (
    link instanceof McpOAuthGuidanceError ||
    link instanceof UnauthorizedError ||
    link instanceof InsufficientScopeError ||
    (link instanceof SdkError &&
      (link.code === SdkErrorCode.RequestTimeout ||
        link.code === SdkErrorCode.ClientHttpAuthentication ||
        link.code === SdkErrorCode.ClientHttpForbidden)) ||
    (link instanceof SdkHttpError &&
      (link.status === HttpStatusCode.Unauthorized ||
        link.status === HttpStatusCode.Forbidden))
  );
}

// The SDK's wording when a server answers `initialize` with a version the
// 2025 client cannot speak.
const UNSUPPORTED_LEGACY_VERSION_PREFIX =
  "Server's protocol version is not supported";

// JSON-RPC error codes the 2026-07-28 revision assigns. A 2025 server has no
// reason to send them, so a 5xx carrying one is a modern server refusing the
// probe. Older custom codes in the -32000 range are not listed: 2025 servers
// reuse them freely.
const MODERN_PROBE_REJECTION_CODES: ReadonlySet<number> = new Set([
  MCP_HEADER_MISMATCH_ERROR_CODE,
  ProtocolErrorCode.MissingRequiredClientCapability,
  ProtocolErrorCode.UnsupportedProtocolVersion,
]);

function jsonRpcErrorBody(
  body: unknown
): { code: number; data?: unknown } | undefined {
  if (typeof body !== 'string') {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  return isJSONRPCErrorResponse(parsed) ? parsed.error : undefined;
}

function supportsModernRevision(supported: unknown): boolean {
  return (
    Array.isArray(supported) && supported.includes(MCP_MODERN_PROTOCOL_VERSION)
  );
}

/**
 * A failed `server/discover` probe. Pinned, the SDK reports a probe the
 * server closed, ignored, or answered with an error or an unusable reply
 * this way, all of which a 2025 server does, so the error alone cannot tell
 * a reply from silence. Under auto negotiation the SDK
 * has already classified non-5xx replies (falling back to 2025 itself for a
 * 4xx carrying -32020 or -32021), so only a reply a 2025 server could give
 * an unknown method before `initialize` remains: an HTTP 5xx whose body is
 * not a 2026-07-28 protocol error, or a 2xx the transport could not read as
 * JSON-RPC (a content type that is neither JSON nor SSE, a body that does
 * not parse, or JSON that is not a JSON-RPC message, which includes an
 * empty body under Bun). Network failures share the code but never one of
 * those causes; the name checks match the SDK's own test for a body that
 * did not parse and its schema's error.
 */
function probeFailureEvidence(
  failure: SdkError,
  negotiation: McpEraNegotiation
): McpEraEvidence {
  if (negotiation === McpEraNegotiation.Pinned) {
    return McpEraEvidence.LegacyFallback;
  }
  if (negotiation !== McpEraNegotiation.Auto) {
    return McpEraEvidence.None;
  }
  if (failure instanceof SdkHttpError) {
    const rejection = jsonRpcErrorBody(failure.data.text);
    return failure.status !== undefined &&
      failure.status >= HttpStatusCode.InternalServerError &&
      !(rejection && MODERN_PROBE_REJECTION_CODES.has(rejection.code))
      ? McpEraEvidence.LegacyFallback
      : McpEraEvidence.None;
  }
  const { cause } = failure;
  return (cause instanceof SdkError &&
    cause.code === SdkErrorCode.ClientHttpUnexpectedContent) ||
    (cause instanceof Error &&
      (cause.name === 'SyntaxError' || cause.name === 'ZodError'))
    ? McpEraEvidence.LegacyFallback
    : McpEraEvidence.None;
}

/**
 * A `-32022` refusal listing the versions the server supports. Refusing a
 * 2025 handshake while naming the 2026-07-28 revision proves a modern-only
 * server. Refusing the pinned revision is a 2025 server only when the list
 * holds a revision this client speaks; otherwise the spec says to continue
 * with a version the server advertises rather than fall back.
 */
function unsupportedVersionEvidence(
  supported: unknown,
  negotiation: McpEraNegotiation
): McpEraEvidence {
  if (negotiation !== McpEraNegotiation.Pinned) {
    return supportsModernRevision(supported)
      ? McpEraEvidence.ModernOnly
      : McpEraEvidence.HandshakeRejected;
  }
  return Array.isArray(supported) &&
    supported.some((version) => SUPPORTED_PROTOCOL_VERSIONS.includes(version))
    ? McpEraEvidence.LegacyFallback
    : McpEraEvidence.None;
}

/**
 * An HTTP error for a 2025 handshake: a 400 carrying `-32022` that names the
 * 2026-07-28 revision proves a modern-only server, and any other 400/404/405
 * is a refusal.
 */
function httpHandshakeEvidence(
  failure: SdkHttpError,
  negotiation: McpEraNegotiation
): McpEraEvidence {
  if (
    negotiation === McpEraNegotiation.Pinned ||
    failure.status === undefined
  ) {
    return McpEraEvidence.None;
  }
  const rejection = jsonRpcErrorBody(failure.data.text);
  if (
    failure.status === HttpStatusCode.BadRequest &&
    rejection?.code === ProtocolErrorCode.UnsupportedProtocolVersion &&
    typeof rejection.data === 'object' &&
    rejection.data !== null &&
    supportsModernRevision(Reflect.get(rejection.data, 'supported'))
  ) {
    return McpEraEvidence.ModernOnly;
  }
  return MCP_LEGACY_HANDSHAKE_REJECTION_STATUSES.has(failure.status)
    ? McpEraEvidence.HandshakeRejected
    : McpEraEvidence.None;
}

/**
 * What a failed connect attempt shows about the server's era, read from the
 * SDK's error shapes wherever they sit in the cause chain. The attempt's
 * `negotiation` and `transport` decide what an error means:
 * - a connect timeout allows the 2025 fallback only on a pinned stdio probe,
 *   where a 2025 child stays silent waiting for `initialize`; anywhere else it, like
 *   an SDK request timeout or an auth wall, fails the same way under either
 *   era and is no evidence;
 * - a failed probe is read by {@link probeFailureEvidence};
 * - a `-32022` refusal is read by {@link unsupportedVersionEvidence};
 * - any other JSON-RPC error reply, an `initialize` result naming a version
 *   the 2025 client cannot speak, or an HTTP 400/404/405 is a refusal of the
 *   2025 handshake (see {@link httpHandshakeEvidence}), except on a pinned
 *   probe, which sends no 2025 handshake.
 * Network failures and closed transports report an unreachable server and
 * are no evidence.
 */
export function classifyEraFailure(
  error: unknown,
  {
    transport,
    negotiation,
  }: { transport: McpProbeTransport; negotiation: McpEraNegotiation }
): McpEraEvidence {
  const links = [...errorChain(error)];
  if (links.some(isMcpServerConnectTimeoutError)) {
    return negotiation === McpEraNegotiation.Pinned &&
      transport === McpProbeTransport.Stdio
      ? McpEraEvidence.LegacyFallback
      : McpEraEvidence.None;
  }
  if (links.some(isAuthWallOrRequestTimeout)) {
    return McpEraEvidence.None;
  }
  for (const link of links) {
    if (
      link instanceof SdkError &&
      link.code === SdkErrorCode.EraNegotiationFailed
    ) {
      return probeFailureEvidence(link, negotiation);
    }
    if (link instanceof UnsupportedProtocolVersionError) {
      return unsupportedVersionEvidence(link.supported, negotiation);
    }
    if (link instanceof SdkHttpError) {
      return httpHandshakeEvidence(link, negotiation);
    }
    if (
      link instanceof ProtocolError ||
      (link instanceof Error &&
        link.message.startsWith(UNSUPPORTED_LEGACY_VERSION_PREFIX))
    ) {
      return negotiation === McpEraNegotiation.Pinned
        ? McpEraEvidence.None
        : McpEraEvidence.HandshakeRejected;
    }
  }
  return McpEraEvidence.None;
}

/**
 * The next attempt after `plan` failed with `evidence`, if any:
 * - a 2025 handshake the server refused as a 2026-07-28-only server gets
 *   one connect pinned to that revision, unless a cached verdict was already
 *   re-probed (that rescue would be the connect's fourth stdio process);
 * - a cached legacy verdict whose 2025 handshake the server refused
 *   otherwise re-probes, in case the server stopped speaking 2025;
 * - a probe that failed as against a 2025 server gets one 2025 handshake, so a 2025
 *   server that mishandles `server/discover` still connects as it did
 *   before negotiation existed.
 * Every plan runs at most once per connect, and a rescue ends the chain.
 */
function nextPlanAfterFailure(
  plan: McpEraPlan,
  evidence: McpEraEvidence,
  attempted: ReadonlySet<McpEraPlanSource>
): McpEraPlan | undefined {
  switch (plan.source) {
    case McpEraPlanSource.CachedLegacy:
      if (evidence === McpEraEvidence.ModernOnly) {
        return McpEraPlans.modernRescue;
      }
      return evidence === McpEraEvidence.HandshakeRejected
        ? McpEraPlans.probe
        : undefined;
    case McpEraPlanSource.Probe:
      if (evidence === McpEraEvidence.LegacyFallback) {
        return McpEraPlans.probeFallback;
      }
      return evidence === McpEraEvidence.ModernOnly &&
        !attempted.has(McpEraPlanSource.CachedLegacy)
        ? McpEraPlans.modernRescue
        : undefined;
    case McpEraPlanSource.ProbeFallback:
      return evidence === McpEraEvidence.ModernOnly
        ? McpEraPlans.modernRescue
        : undefined;
    default:
      return undefined;
  }
}

/**
 * Whether a refused 2025 handshake under `plan` has another plan to try. A
 * session the server loses at `notifications/initialized` reads as such a
 * refusal, so that plan's connect opens one session and leaves the rest of
 * the budget to the fallback instead of to retries.
 */
export function hasRefusalFallback(plan: McpEraPlan): boolean {
  return (
    nextPlanAfterFailure(
      plan,
      McpEraEvidence.HandshakeRejected,
      new Set([plan.source])
    ) !== undefined
  );
}

/**
 * Connects under the server's era plan and teaches the store what the
 * connection proved (see {@link nextPlanAfterFailure} for retries). Every
 * attempt claims its time from `budget`, and no further plan starts once it
 * is spent: the last attempt's own failure is surfaced. Any failure under a
 * cached verdict drops it, so the next connect probes, unless `signal`
 * cancelled the connect, which proves nothing. A probe's legacy outcome is
 * recorded unless the connection reports it inconclusive (a stdio probe
 * that timed out may just have met a slow modern server); a modern
 * connection under any plan drops a verdict.
 */
export async function connectWithProtocolEra<T extends McpEraConnection>({
  serverName,
  logger,
  protocolEra,
  transport,
  legacyTransport = false,
  eraNegotiation,
  budget,
  signal,
  connect,
}: {
  serverName: string;
  logger?: ILogger;
  protocolEra?: McpProtocolEraContext;
  /** What the attempts run over; decides what a failure proves. */
  transport: McpProbeTransport;
  /** The transport cannot carry the 2026-07-28 revision (SSE). */
  legacyTransport?: boolean;
  /**
   * Whether this connect may negotiate the 2026-07-28 revision. The caller
   * samples it once, so every attempt of one connect agrees.
   */
  eraNegotiation: boolean;
  /** Shared by every attempt; each `connect` claims its time from it. */
  budget: McpConnectBudget;
  signal?: AbortSignal;
  connect: (plan: McpEraPlan) => Promise<T>;
}): Promise<T> {
  if (legacyTransport || !eraNegotiation) {
    return await connect(McpEraPlans.legacyOnly);
  }

  let plan: McpEraPlan = protocolEra
    ? await protocolEra.store.planFor(protocolEra.key)
    : McpEraPlans.probe;
  const attempted = new Set<McpEraPlanSource>();
  for (;;) {
    attempted.add(plan.source);
    let connection: T;
    try {
      connection = await connect(plan);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (protocolEra && plan.source === McpEraPlanSource.CachedLegacy) {
        await protocolEra.store.forget(protocolEra.key, { signal });
      }
      const next = nextPlanAfterFailure(
        plan,
        classifyEraFailure(error, { transport, negotiation: plan.negotiation }),
        attempted
      );
      if (!next || attempted.has(next.source)) {
        throw error;
      }
      if (budget.peekRemainingMs() === 0) {
        logger?.info('No connect budget left for another protocol era plan', {
          name: serverName,
          previousState: plan.source,
          state: next.source,
        });
        throw error;
      }
      logger?.info('Retrying MCP connection with another protocol era plan', {
        name: serverName,
        previousState: plan.source,
        state: next.source,
        cause: error,
      });
      plan = next;
      continue;
    }

    const era = connection.client.getProtocolEra();
    const inconclusive =
      era === 'legacy' && connection.eraInconclusive === true;
    if (protocolEra && !inconclusive) {
      await protocolEra.store.recordConnected(protocolEra.key, plan, era, {
        signal,
      });
    }
    return connection;
  }
}
