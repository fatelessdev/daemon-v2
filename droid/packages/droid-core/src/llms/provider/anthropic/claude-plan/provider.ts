import { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';
import { CustomModelCredentialSource } from '@factory/droid-sdk-core/protocol/settings';
import { MetaError } from '@factory/logging/errors';
import { CREDENTIAL_SOURCE_BASE_URLS } from '@factory/utils/llm';
import { isBedrockCustomModel } from '@factory/utils/models';

import { getClaudePlanRelay } from './relay';
import { getClaudePlanErrorCode } from './utils';
import { isCredentialSourceBaseUrl } from '../../connected-accounts/utils';

import type {
  LeasedCredentialProvider,
  ResolveLeasedCredentialModelRequest,
} from '../../../client/types';
import type { CustomModel } from '@factory/common/settings';

/**
 * Claude models billed to the user's Claude plan, through the loopback relay
 * that hands each request to their logged-in `claude`
 * (docs/claude-plan-relay.md). Daemon addition (deviation row 220): shaped
 * like Factory's ChatGPT plan (`openai/chatgpt-plan/provider.ts`), but the
 * "credential" is the relay's address and secret, not a leased token, so it
 * needs no connected account.
 */
export const claudePlanCredentialProvider: LeasedCredentialProvider = {
  credentialSource: CustomModelCredentialSource.ClaudePlan,
  supportsClientToolSearch: true,
  // The plan serves Anthropic's own API, so plan models get the native
  // mid-conversation tool and effort plans (decision 1, deviation row 221).
  nativeApiProvider: ApiProvider.ANTHROPIC,

  appliesTo(customModel: CustomModel): boolean {
    return (
      customModel.credentialSource === CustomModelCredentialSource.ClaudePlan &&
      !isBedrockCustomModel(customModel)
    );
  },

  async resolveCustomModel({
    customModel,
  }: ResolveLeasedCredentialModelRequest): Promise<CustomModel> {
    if (
      !isCredentialSourceBaseUrl(
        CustomModelCredentialSource.ClaudePlan,
        customModel.baseUrl
      )
    ) {
      throw new MetaError(
        `Claude plan models can only be used with ${CREDENTIAL_SOURCE_BASE_URLS[CustomModelCredentialSource.ClaudePlan]}`,
        { modelId: customModel.id, providerType: customModel.credentialSource }
      );
    }
    const relay = await getClaudePlanRelay();
    relay.warm(customModel.model);
    return { ...customModel, baseUrl: relay.baseUrl, apiKey: relay.secret };
  },

  shapeResponsesParams<T extends object>(params: T): T {
    return params;
  },

  // The relay's refusals (no `claude`, signed out, usage credits, usage
  // limit) are not fixed by resending.
  isRefusal: (error: unknown) => getClaudePlanErrorCode(error) !== undefined,

  isCredentialFailure: () => false,

  shouldInvalidateCredential: () => false,
};
