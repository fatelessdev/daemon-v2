/**
 * Anthropic-on-Bedrock BYOK client.
 *
 * Speaks the Anthropic Messages dialect over the AWS Bedrock SDK. All the
 * transport-agnostic Bedrock plumbing (credentials, region, cross-region
 * inference profiles, `resolveBedrockClientConfig`, error mapping) lives in
 * `./shared` and is shared with the native Converse adapter
 * (`./converse`). This module retains only the
 * `AnthropicBedrock` SDK construction and the Anthropic-aware reader-error
 * mapper.
 */
import { AnthropicBedrock } from '@anthropic-ai/bedrock-sdk';
import Anthropic from '@anthropic-ai/sdk';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { getFlag } from '@factory/runtime/feature-flags';
import { isBedrockMantleUrl } from '@factory/utils/models';

import { mapAnthropicReaderError } from '../../provider/anthropic/stream-error-handler';
import { AmbientBedrockAuthReason } from '../enums';
import { ExplicitHeadersAnthropicBedrockMantle } from './mantle';
import {
  createBedrockSdkFetch,
  logAmbientBedrockAuth,
  mapBedrockStreamError,
} from './shared';

import type { BedrockClientConfig } from './types';
import type { FetchLike } from '@factory/utils/api/types';

/**
 * Maps an error thrown by `AnthropicBedrock.messages.create({stream:true})`
 * into one of our typed `LLMError` subclasses. The Bedrock SDK throws
 * mid-stream exceptions as `Anthropic.APIError` whose message is the SSE
 * error payload carrying the camel-cased exception name (for example
 * `throttlingException`); the shared mapper handles the name-based
 * classification, and the extractor below threads the HTTP status.
 */
export function mapBedrockReaderError(error: unknown): Error {
  const bedrockError = mapBedrockStreamError(error, (e) =>
    e instanceof Anthropic.APIError ? e.status : undefined
  );
  // Mantle streams Anthropic-native SSE `error` events instead.
  return bedrockError === error ? mapAnthropicReaderError(error) : bedrockError;
}

function getAmbientAuthReason(
  client: AnthropicBedrock,
  config: BedrockClientConfig
): AmbientBedrockAuthReason | undefined {
  // Any token makes the SDK skip SigV4 signing and send it as a bearer token.
  if (config.bearerToken === null && client.authToken !== null) {
    return AmbientBedrockAuthReason.ReplacedSigV4;
  }
  return client.apiKey === null
    ? undefined
    : AmbientBedrockAuthReason.ApiKeyHeader;
}

/**
 * The SDK constructor fills a token it is not given from
 * AWS_BEARER_TOKEN_BEDROCK, which can differ from the environment the config
 * was resolved from, and that token replaces SigV4. No constructor option
 * prevents this, because the options reject null. Pinning therefore resets the
 * token on the constructed client, and also clears an API key so only the
 * resolved credentials authenticate the request.
 */
function applyConfiguredAuth(
  client: AnthropicBedrock,
  config: BedrockClientConfig
): AnthropicBedrock {
  const reason = getAmbientAuthReason(client, config);
  if (reason === undefined) {
    return client;
  }
  if (getFlag(FactoryFeatureFlags.BedrockPinConfiguredAuth)) {
    client.authToken = config.bearerToken;
    client.apiKey = null;
  } else {
    logAmbientBedrockAuth(reason);
  }
  return client;
}

/**
 * `AnthropicBedrock` without the headers the SDK reads from
 * `ANTHROPIC_CUSTOM_HEADERS`, which it would sign and also copy into the
 * request body as `anthropic_beta`.
 */
class ExplicitHeadersAnthropicBedrock extends AnthropicBedrock {
  constructor(
    config: BedrockClientConfig,
    fetchImpl: FetchLike,
    timeoutMs: number
  ) {
    const options = {
      awsRegion: config.region,
      baseURL: config.baseURL,
      fetch: createBedrockSdkFetch(fetchImpl, config.modelSource),
      timeout: timeoutMs,
      maxRetries: 0,
    };
    if (config.bearerToken !== null) {
      super({ ...options, apiKey: config.bearerToken });
    } else {
      super({
        ...options,
        awsAccessKey: config.credentials.accessKeyId,
        awsSecretKey: config.credentials.secretAccessKey,
        awsSessionToken: config.credentials.sessionToken ?? null,
      });
    }
    this._options = { ...this._options, defaultHeaders: undefined };
  }
}

/**
 * Allocates a configured `AnthropicBedrock` instance for a resolved
 * {@link BedrockClientConfig}. Makes no network requests, but may read the
 * feature-flag disk cache for `bedrock_pin_configured_auth`.
 */
export function constructBedrockClient(
  config: BedrockClientConfig,
  fetchImpl: FetchLike,
  timeoutMs: number
): AnthropicBedrock | ExplicitHeadersAnthropicBedrockMantle {
  if (isBedrockMantleUrl(config.baseURL)) {
    // Explicit auth keeps the Mantle SDK from reading AWS_BEARER_TOKEN_BEDROCK.
    return new ExplicitHeadersAnthropicBedrockMantle({
      awsRegion: config.region,
      baseURL: config.baseURL,
      fetch: createBedrockSdkFetch(fetchImpl, config.modelSource),
      timeout: timeoutMs,
      maxRetries: 0,
      ...(config.bearerToken !== null
        ? { apiKey: config.bearerToken }
        : {
            awsAccessKey: config.credentials.accessKeyId,
            awsSecretAccessKey: config.credentials.secretAccessKey,
            awsSessionToken: config.credentials.sessionToken ?? null,
          }),
    });
  }
  return applyConfiguredAuth(
    new ExplicitHeadersAnthropicBedrock(config, fetchImpl, timeoutMs),
    config
  );
}
