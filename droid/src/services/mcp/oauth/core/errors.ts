import { McpAuthOutcome } from '@factory/droid-sdk-core/protocol/droid';
import { MetaError } from '@factory/logging/errors';

// Base class for MCP OAuth failures that carry user-actionable guidance.
// `metadata.errorMessage` holds the guidance, which the connect path surfaces
// verbatim (see http/shared.ts) instead of collapsing it into a generic
// connection failure; `metadata.reason` is a granular telemetry code.
export class McpOAuthGuidanceError extends MetaError {
  constructor(
    message: string,
    metadata: {
      name: string;
      reason: string;
      errorMessage: string;
      url?: string;
      baseUrl?: string;
      timeout?: number;
      cause?: unknown;
    }
  ) {
    super(message, metadata);
    this.name = 'McpOAuthGuidanceError';
    Object.setPrototypeOf(this, McpOAuthGuidanceError.prototype);
  }

  // Granular reason code for telemetry: prefer the driver's specific OAuth
  // reason (registration_unsupported, configured_issuer_mismatch,
  // authorization_timeout, ...), falling back to the coarse cancelled/failed
  // outcome.
  static failureReason(error: unknown, outcome: McpAuthOutcome): string {
    if (
      error instanceof McpOAuthGuidanceError &&
      typeof error.metadata?.reason === 'string'
    ) {
      return error.metadata.reason;
    }
    return outcome === McpAuthOutcome.Cancelled ? 'cancelled' : 'failed';
  }
}

// Rejection carried by a pending authorization wait when the user (or a
// superseding flow) cancels it. Typed so the driver can distinguish an
// explicit cancellation from timeouts and transport failures.
export class McpOAuthFlowCancelledError extends MetaError {
  constructor(metadata: { name: string } = { name: 'unknown' }) {
    super('OAuth flow cancelled', metadata);
    this.name = 'McpOAuthFlowCancelledError';
    Object.setPrototypeOf(this, McpOAuthFlowCancelledError.prototype);
  }
}

// Rejection carried by a pending authorization wait when the authorization
// server returns an OAuth error instead of a code, by redirect or relayed from
// the machine that received it. Typed so a relay can hand the provider's error
// to the flow waiting on another machine.
export class McpOAuthCallbackError extends MetaError {
  readonly oauthError: string;

  readonly errorDescription?: string;

  constructor(oauthError: string, errorDescription?: string) {
    super('OAuth authorization failed', {
      errorMessage: oauthError,
      ...(errorDescription && { reason: errorDescription }),
    });
    this.name = 'McpOAuthCallbackError';
    this.oauthError = oauthError;
    this.errorDescription = errorDescription;
    Object.setPrototypeOf(this, McpOAuthCallbackError.prototype);
  }
}

// Internal control-flow signal: the authorization endpoint preflight rejected
// Factory's CIMD URL client ID. Always caught inside McpOAuthDriver's
// authenticate flow to demote CIMD and retry with DCR; never user-facing.
export class McpCimdClientRejectedError extends MetaError {
  constructor(metadata: { name: string; url: string; baseUrl: string }) {
    super('MCP OAuth URL client ID rejected by authorization server', {
      ...metadata,
      reason: 'cimd_client_rejected',
    });
    this.name = 'McpCimdClientRejectedError';
    Object.setPrototypeOf(this, McpCimdClientRejectedError.prototype);
  }
}

// Thrown when an authorization server cannot mint a client dynamically (no
// registration_endpoint, or it rejects DCR).
export class McpClientRegistrationUnavailableError extends McpOAuthGuidanceError {
  constructor(
    authorizationServerIssuer: string,
    serverName: string,
    serverUrlOrigin: string,
    cause: unknown
  ) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const reason = message.includes(
      'does not support dynamic client registration'
    )
      ? 'registration_unsupported'
      : McpClientRegistrationUnavailableError.isRateLimit(cause)
        ? 'registration_rate_limited'
        : 'registration_failed';
    super(
      reason === 'registration_rate_limited'
        ? 'MCP OAuth dynamic client registration was rate-limited by the authorization server'
        : 'MCP OAuth requires a pre-registered client because dynamic client registration is unavailable',
      {
        name: serverName,
        url: serverUrlOrigin,
        reason,
        cause,
        errorMessage:
          reason === 'registration_rate_limited'
            ? `This server's authorization server rate-limited dynamic client registration ` +
              `(too many registrations from this IP address). Wait for the limit to reset ` +
              `and re-run authentication. ${McpClientRegistrationUnavailableError.preRegisteredClientGuidance(
                authorizationServerIssuer
              )}`
            : `This server's authorization server does not support dynamic client registration, ` +
              `or rejected the request. ${McpClientRegistrationUnavailableError.preRegisteredClientGuidance(
                authorizationServerIssuer
              )}`,
      }
    );
    this.name = 'McpClientRegistrationUnavailableError';
    Object.setPrototypeOf(
      this,
      McpClientRegistrationUnavailableError.prototype
    );
  }

  // The blank line keeps the summary a paragraph of its own: desktop and web
  // alerts show an error's first paragraph and drop text that holds a config
  // snippet, so without it the whole guidance is replaced by a generic hint.
  private static preRegisteredClientGuidance(
    authorizationServerIssuer: string
  ): string {
    return (
      `Add a pre-registered OAuth client to its MCP config.\n\n` +
      `For example:\n` +
      `  "oauth": {\n` +
      `    "authorizationServerIssuer": "${authorizationServerIssuer}",\n` +
      `    "clientId": "<your-client-id>",\n` +
      `    "clientSecret": "<your-client-secret>"\n` +
      `  }`
    );
  }

  // Per-IP DCR throttles (e.g. GitLab allows 10 registrations/hour/IP) arrive
  // either as a parsed OAuth temporarily_unavailable/too_many_requests error
  // or, when the server answers with a plain-text throttle page, as an SDK
  // ServerError quoting the HTTP 429.
  private static isRateLimit(cause: unknown): boolean {
    if (cause !== null && typeof cause === 'object' && 'errorCode' in cause) {
      const errorCode = String((cause as { errorCode: unknown }).errorCode);
      if (
        errorCode === 'temporarily_unavailable' ||
        errorCode === 'too_many_requests'
      ) {
        return true;
      }
    }
    return cause instanceof Error && cause.message.includes('HTTP 429');
  }
}
