import OpenAI, { type ClientOptions } from 'openai';

/**
 * `OpenAI` without the headers the SDK reads from `OPENAI_CUSTOM_HEADERS` and
 * adds to each request. Users set it for other tools; honoring it would send
 * those headers to the Factory proxy or a custom model host.
 */
export class ExplicitHeadersOpenAI extends OpenAI {
  constructor(options: ClientOptions) {
    super(options);
    this._options = {
      ...this._options,
      defaultHeaders: options.defaultHeaders,
    };
  }
}
