import { MetaError } from '@factory/logging/errors';
import { mergeHeaders } from '@factory/utils/api/fetch';
import { CREDENTIAL_SOURCE_BASE_URLS } from '@factory/utils/llm';
import { isBedrockCustomModel } from '@factory/utils/models';

import { LeasedCredentialFailureReason } from './enums';
import { LeasedCredentialError } from './errors';
import { getCredentialSourceLabel, isCredentialSourceBaseUrl } from './utils';

import type {
  LeasedCredential,
  LeasedCredentialProvider,
  ResolveLeasedCredentialModelRequest,
} from '../../client/types';
import type { CustomModel } from '@factory/common/settings';
import type { CustomModelCredentialSource } from '@factory/droid-sdk-core/protocol/settings';

interface ConnectedAccountCredentialProviderOptions {
  credentialSource: CustomModelCredentialSource;
  /** False when the provider's route rejects the native client `tool_search` tool. */
  supportsClientToolSearch?: boolean;
  /** Responses request fields the provider's route rejects. */
  unsupportedResponsesFields?: readonly string[];
  /** True for a provider refusal that neither a resend nor a new token fixes. */
  isRefusal?: (error: unknown) => boolean;
  /** True when a failure means the cached token's grant is gone. */
  shouldInvalidateCredential?: (error: unknown) => boolean;
  /**
   * Headers the provider's route requires on every request. They replace a
   * model's own `extraHeaders` of the same name in any letter case.
   */
  extraHeaders?: Readonly<Record<string, string>>;
  /**
   * Headers derived from the person's lease, such as the team they bill to.
   * They replace `extraHeaders` and the model's own headers of the same name.
   */
  leaseHeaders?: (
    credential: LeasedCredential
  ) => Readonly<Record<string, string>>;
  /**
   * Request header the provider's route derives prompt cache affinity from.
   * It carries the request's prompt cache key.
   */
  sessionAffinityHeader?: string;
}

/**
 * Leased-credential behavior for custom models billed to a model provider
 * account the user connected to Factory. Providers differ only in the options
 * they configure; the token destination is fixed per credential source.
 */
export class ConnectedAccountCredentialProvider implements LeasedCredentialProvider {
  readonly credentialSource: CustomModelCredentialSource;

  readonly supportsClientToolSearch: boolean;

  private readonly label: string;

  private readonly unsupportedResponsesFields: readonly string[];

  private readonly refusal: (error: unknown) => boolean;

  private readonly invalidatesCredential: (error: unknown) => boolean;

  private readonly extraHeaders: Readonly<Record<string, string>> | undefined;

  private readonly leaseHeaders:
    | ((credential: LeasedCredential) => Readonly<Record<string, string>>)
    | undefined;

  private readonly sessionAffinityHeader: string | undefined;

  constructor({
    credentialSource,
    supportsClientToolSearch = true,
    unsupportedResponsesFields = [],
    isRefusal = () => false,
    shouldInvalidateCredential = () => false,
    extraHeaders,
    leaseHeaders,
    sessionAffinityHeader,
  }: ConnectedAccountCredentialProviderOptions) {
    this.credentialSource = credentialSource;
    this.supportsClientToolSearch = supportsClientToolSearch;
    this.label = getCredentialSourceLabel(credentialSource);
    this.unsupportedResponsesFields = unsupportedResponsesFields;
    this.refusal = isRefusal;
    this.invalidatesCredential = shouldInvalidateCredential;
    this.extraHeaders = extraHeaders;
    this.leaseHeaders = leaseHeaders;
    this.sessionAffinityHeader = sessionAffinityHeader;
  }

  appliesTo(customModel: CustomModel): boolean {
    return (
      customModel.credentialSource === this.credentialSource &&
      !isBedrockCustomModel(customModel)
    );
  }

  /**
   * Returns the model with the leased access token in `apiKey`, so the
   * request path sends it as a bearer credential exactly like a static key,
   * and with the provider's required headers in `extraHeaders`.
   * The base URL is re-checked here, after settings resolution, because a
   * historical settings row can bypass the schema refinement and the token
   * must never leave for another host.
   */
  async resolveCustomModel({
    customModel,
    credentials,
    forceRefresh = false,
    rejectedAccessToken,
    signal,
  }: ResolveLeasedCredentialModelRequest): Promise<CustomModel> {
    if (
      !isCredentialSourceBaseUrl(this.credentialSource, customModel.baseUrl)
    ) {
      throw new MetaError(
        `${this.label} credentials can only be used with ${CREDENTIAL_SOURCE_BASE_URLS[this.credentialSource]}`,
        { modelId: customModel.id, providerType: this.credentialSource }
      );
    }
    if (!credentials) {
      throw new LeasedCredentialError(
        this.credentialSource,
        LeasedCredentialFailureReason.Unavailable,
        `${this.label} is not available in this environment.`
      );
    }
    const request = { forceRefresh, rejectedAccessToken, signal };
    if (this.leaseHeaders) {
      const credential = await credentials.getCredential(request);
      return {
        ...customModel,
        apiKey: credential.accessToken,
        extraHeaders: mergeHeaders(
          customModel.extraHeaders,
          this.extraHeaders,
          this.leaseHeaders(credential)
        ),
      };
    }
    const accessToken = await credentials.getAccessToken(request);
    if (!this.extraHeaders) return { ...customModel, apiKey: accessToken };
    return {
      ...customModel,
      apiKey: accessToken,
      extraHeaders: mergeHeaders(customModel.extraHeaders, this.extraHeaders),
    };
  }

  shapeResponsesParams<T extends object>(params: T): T {
    if (this.unsupportedResponsesFields.length === 0) return params;
    const copy = { ...params };
    for (const field of this.unsupportedResponsesFields) {
      Reflect.deleteProperty(copy, field);
    }
    return copy;
  }

  sessionAffinityHeaders(promptCacheKey: string): Record<string, string> {
    if (!this.sessionAffinityHeader || !promptCacheKey) return {};
    return { [this.sessionAffinityHeader]: promptCacheKey };
  }

  isRefusal(error: unknown): boolean {
    return this.refusal(error);
  }

  isCredentialFailure(error: unknown): boolean {
    return (
      error instanceof LeasedCredentialError &&
      error.credentialSource === this.credentialSource
    );
  }

  shouldInvalidateCredential(error: unknown): boolean {
    return this.invalidatesCredential(error);
  }
}
