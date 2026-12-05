import { MetaError } from '@factory/logging/errors';

import type { ConnectorRateLimitScope } from '@factory/utils/connectors';

/**
 * Thrown when the connectors API returns a payload that does not match the
 * expected `tools/list` shape. Distinct from network/HTTP errors so callers can
 * surface the precise "unexpected response" feedback.
 */
export class ConnectorToolsResponseError extends MetaError {
  constructor() {
    super('Unexpected response shape from the connectors API.');
    // MetaError's constructor forces its own prototype; reset it so
    // `instanceof ConnectorToolsResponseError` holds for the locally-caught
    // sentinel.
    Object.setPrototypeOf(this, ConnectorToolsResponseError.prototype);
    this.name = 'ConnectorToolsResponseError';
  }
}

/**
 * Thrown in place of a catalog listing while a recorded request hold for its
 * scope is still running. No request was sent, so a startup offer rejected
 * with it stands in for none.
 */
export class ConnectorCatalogRequestHeldError extends MetaError {
  constructor() {
    super('Connector catalog requests are held after a 429 or 503.');
    Object.setPrototypeOf(this, ConnectorCatalogRequestHeldError.prototype);
    this.name = 'ConnectorCatalogRequestHeldError';
  }
}

/**
 * A listing sent again after a 429 did not answer by the listing's deadline.
 * It keeps whose limit the 429 named, but no wait: that 429's Retry-After
 * had passed before the retry was sent, and no response since named another.
 */
export class ConnectorListingRetryTimeoutError extends MetaError {
  readonly scope: ConnectorRateLimitScope;

  constructor(scope: ConnectorRateLimitScope) {
    super(
      'Connector tools are rate limited, and the retried listing did not answer before its deadline.'
    );
    this.scope = scope;
    Object.setPrototypeOf(this, ConnectorListingRetryTimeoutError.prototype);
    this.name = 'ConnectorListingRetryTimeoutError';
  }
}

/**
 * A connector call's local file argument could not be turned into content:
 * the path is unreadable, not a file, too large, or given alongside inline
 * content. {@link modelMessage} tells the model how to correct the call; it
 * stays off `message`, which reaches logs, because it names local paths.
 */
export class ConnectorFileArgumentError extends MetaError {
  readonly modelMessage: string;

  constructor(
    modelMessage: string,
    options?: ConstructorParameters<typeof MetaError>[1]
  ) {
    super('Invalid connector file argument', options);
    this.modelMessage = modelMessage;
    Object.setPrototypeOf(this, ConnectorFileArgumentError.prototype);
    this.name = 'ConnectorFileArgumentError';
  }
}
