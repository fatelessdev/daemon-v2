import OpenAI, { type ClientOptions } from 'openai';

import { withResponseActivity } from '../../../client/streaming-telemetry';

/**
 * `OpenAI` without ambient custom headers, organization, or project. Users
 * set these for other tools; honoring them would send unrelated settings to
 * the Factory proxy or a custom model host. Its responses record byte
 * activity, because the SDK drops SSE comments that keep a stream alive.
 */
export class ExplicitHeadersOpenAI extends OpenAI {
  constructor(options: ClientOptions) {
    super({
      ...options,
      organization: options.organization ?? null,
      project: options.project ?? null,
      fetch: withResponseActivity(
        options.fetch ?? ((input, init) => globalThis.fetch(input, init))
      ),
    });
    this._options = {
      ...this._options,
      defaultHeaders: options.defaultHeaders,
    };
  }
}
