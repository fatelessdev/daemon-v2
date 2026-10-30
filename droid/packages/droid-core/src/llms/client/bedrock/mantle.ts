import { AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk';

import type { BedrockMantleClientOptions } from '@anthropic-ai/bedrock-sdk';

/** The Mantle client, minus the SDK's `ANTHROPIC_CUSTOM_HEADERS` headers. */
export class ExplicitHeadersAnthropicBedrockMantle extends AnthropicBedrockMantle {
  constructor(options: BedrockMantleClientOptions) {
    super(options);
    this._options = { ...this._options, defaultHeaders: undefined };
  }
}
