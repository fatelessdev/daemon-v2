import { MetaError } from '@factory/common/errors';

// eslint-disable-next-line factory/errors-file-organization
import type { ApiResponse } from './response';

/** A URL validation failure whose message contains the whole diagnosis. */
export class FactoryApiUrlError extends MetaError {
  constructor(...args: ConstructorParameters<typeof MetaError>) {
    super(...args);
    Object.setPrototypeOf(this, FactoryApiUrlError.prototype);
  }
}

/**
 * API error with structured error information
 * Includes status code, request ID, and full response for debugging
 */
export class ApiError extends Error {
  readonly statusCode: number;

  readonly vercelId: string;

  readonly response?: ApiResponse;

  /**
   * True when the request failed in transport (offline, DNS, connection
   * reset, system sleep) rather than the server answering with an error.
   */
  readonly isNetworkError: boolean;

  constructor(
    message: string,
    response?: ApiResponse,
    options: { cause?: unknown; isNetworkError?: boolean } = {}
  ) {
    super(message, 'cause' in options ? { cause: options.cause } : undefined);
    this.name = 'ApiError';
    this.statusCode = response?.status ?? 0;
    this.vercelId = response?.vercelId ?? '';
    this.response = response;
    this.isNetworkError = options.isNetworkError ?? false;
  }
}

/**
 * Thrown by `customFetch` (and `fetchBackend`) when an outbound HTTP request
 * targets the Factory backend / proxy while `FACTORY_AIRGAP_ENABLED=true`.
 *
 * Airgap mode is intended for BYOK-only deployments. The CLI must never
 * contact Factory-controlled hosts (telemetry, auto-update, /whoami, usage
 * metrics, cloud sync, etc.) in this mode -- only BYOK provider hosts,
 * user-configured MCP servers, and plugin marketplace `git clone`s.
 *
 * Callers that fire-and-forget background traffic (CloudSync, telemetry
 * exporters, updater) should still try to short-circuit at init time so
 * this error is not raised on every tick.
 */
export class AirgapBlockedError extends MetaError {
  readonly url: string;

  constructor(url: string, options?: { cause?: unknown }) {
    super(
      'Outbound request blocked because Airgap Mode is enabled; only BYOK, MCP, and marketplaces are permitted.',
      { ...options, url }
    );
    Object.setPrototypeOf(this, AirgapBlockedError.prototype);
    this.name = 'AirgapBlockedError';
    this.url = url;
  }
}
