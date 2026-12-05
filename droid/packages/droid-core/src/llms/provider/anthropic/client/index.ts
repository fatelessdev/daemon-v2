import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk';

/**
 * `Anthropic` without ambient custom headers or bearer auth. Users set these
 * for other tools; honoring them would send unrelated credentials to the
 * Factory proxy or a custom model host.
 */
export class ExplicitHeadersAnthropic extends Anthropic {
  constructor(options: ClientOptions) {
    super({ ...options, authToken: options.authToken ?? null });
    this._options = {
      ...this._options,
      defaultHeaders: options.defaultHeaders,
    };
  }
}
