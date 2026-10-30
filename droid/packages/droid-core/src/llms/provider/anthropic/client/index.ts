import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk';

/**
 * `Anthropic` without the headers the SDK reads from `ANTHROPIC_CUSTOM_HEADERS`
 * and adds to each request. Users set it for other tools; honoring it would
 * send those headers to the Factory proxy or a custom model host.
 */
export class ExplicitHeadersAnthropic extends Anthropic {
  constructor(options: ClientOptions) {
    super(options);
    this._options = {
      ...this._options,
      defaultHeaders: options.defaultHeaders,
    };
  }
}
