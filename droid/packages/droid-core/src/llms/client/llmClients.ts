/** LLM client bundle factory and shared model initialization primitives. */

import { AuthenticationError, MetaError } from '@factory/logging/errors';
import {
  findUnresolvedCustomModelCredential,
  getModelCredentialRegistryId,
} from '@factory/runtime/settings';
import { resolveCustomModelCapabilityId } from '@factory/utils/llm';
import { isBedrockCustomModel } from '@factory/utils/models';

import { LLMError, LLMInvalidRequestError } from '../errors';
import {
  getApiKeyHelperCacheKey,
  isApiKeyHelperTimeout,
  resolveApiKeyHelperToken,
  resolveApiKeyHelperTtlMs,
} from './apiKeyHelper';
import {
  hasBedrockCredentialFailure,
  initBedrockCredentials,
  invalidateBedrockCredentialFailure,
} from './bedrock/shared';
import { shutdownActiveAuthCommands } from './shellAuthCommand';
import { fetch } from '../../api/fetch';
import { getLeasedCredentialProvider } from '../provider/leased-credentials';

import type { ResolveBedrockClientConfigParams } from './bedrock/types';
import type { FetchLike, LeasedCredentialSources, LlmClients } from './types';
import type { CustomModel } from '@factory/common/settings';

interface ModelInitRequest extends Pick<
  ResolveBedrockClientConfigParams,
  'allowAmbientAwsCredentialProviders' | 'resolveScopedAwsCredentials'
> {
  customModel: CustomModel;
  environment: Record<string, string | undefined>;
  cwd?: string;
  signal: AbortSignal;
  fetchImpl: FetchLike;
  /** Required to initialize a model whose credential the host leases. */
  leasedCredentials?: LeasedCredentialSources;
}

/**
 * The variable and header names identify the customer's setup, so they travel
 * only in the local diagnostic, never in `message`, which logs serialize.
 */
function assertCredentialsResolved(
  customModel: CustomModel,
  options?: { ignoreApiKey?: boolean }
): void {
  const unresolved = findUnresolvedCustomModelCredential(customModel, options);
  if (unresolved?.withheldSource) {
    const { field, envVar, withheldSource: source } = unresolved;
    const detail = `${field} references the environment variable "${envVar}", but ${source} is not allowed to read environment variables into credentials. Move this model to your user settings (~/.factory/settings.json) or organization-managed settings, where ${envVar} is expanded.`;
    throw LLMError.withLocalDiagnosticMessage(
      new LLMInvalidRequestError({
        message:
          'A custom model credential references an environment variable that was not expanded. Define the model in your user settings or organization-managed settings, and make sure the variable is set.',
      }),
      detail
    );
  }
  if (!unresolved) return;
  const remedy =
    'Set it in the environment droid runs in (for a computer, add it as a computer secret), or replace the reference with a literal value.';
  throw LLMError.withLocalDiagnosticMessage(
    new AuthenticationError(
      'Custom model credentials reference an environment variable that is not set on this machine. Set it in the environment droid runs in (for a computer, add it as a computer secret), or replace the reference with a literal value.',
      { reason: 'unresolved_env_var_reference' }
    ),
    `Custom model ${unresolved.field} references the environment variable "${unresolved.envVar}", which is not set on this machine. ${remedy}`
  );
}

async function runModelInit(
  {
    customModel,
    environment,
    cwd,
    signal,
    fetchImpl,
    allowAmbientAwsCredentialProviders,
    resolveScopedAwsCredentials,
    leasedCredentials,
  }: ModelInitRequest,
  cacheApiKeyHelperFailure: boolean
): Promise<CustomModel> {
  if (isBedrockCustomModel(customModel) && customModel.bedrock) {
    // Bedrock signs with AWS credentials, so only its forwarded headers can
    // carry an unresolved reference.
    assertCredentialsResolved(customModel, { ignoreApiKey: true });
    await initBedrockCredentials({
      bedrock: customModel.bedrock,
      environment,
      cwd,
      allowAmbientAwsCredentialProviders,
      resolveScopedAwsCredentials,
      signal,
      fetchImpl,
    });
    return customModel;
  }
  const leasedCredentialProvider = getLeasedCredentialProvider(customModel);
  if (leasedCredentialProvider) {
    // The lease supplies the key, but not environment references in headers.
    assertCredentialsResolved(customModel, { ignoreApiKey: true });
    return await leasedCredentialProvider.resolveCustomModel({
      customModel,
      credentials:
        leasedCredentials?.[leasedCredentialProvider.credentialSource],
      signal,
    });
  }
  if (!customModel.apiKeyHelper) {
    assertCredentialsResolved(customModel);
    return customModel;
  }
  // The helper replaces the key, but not environment references in headers.
  assertCredentialsResolved(customModel, { ignoreApiKey: true });

  const token = await resolveApiKeyHelperToken({
    command: customModel.apiKeyHelper,
    cacheKey: getApiKeyHelperCacheKey(customModel),
    ttlMs: resolveApiKeyHelperTtlMs({
      apiKeyHelperTtlMs: customModel.apiKeyHelperTtlMs,
      environment,
    }),
    environment,
    signal,
    cacheFailure: cacheApiKeyHelperFailure,
  });
  return { ...customModel, apiKey: token };
}

/**
 * Returns a fresh {@link LlmClients} bundle with every field null.
 * Hosts call this once when allocating the ref they'll hand to
 * `createSendMessageClient`.
 */
export function createLlmClients(): LlmClients {
  return {
    anthropic: null,
    openai: null,
    bedrock: null,
    bedrockConverse: null,
    bedrockOpenAI: null,
    openaiResponsesWs: null,
  };
}

/** Credential binding identity takes precedence over an upstream deployment alias. */
export function resolveCredentialModelRegistryId(model: CustomModel) {
  return (
    getModelCredentialRegistryId(model) ?? resolveCustomModelCapabilityId(model)
  );
}

/** Executor-bound image requests never redirect customer credentials. */
export function getModelCredentialFetch(
  model: CustomModel
): FetchLike | undefined {
  return getModelCredentialRegistryId(model)
    ? (input, init) =>
        fetch(input, {
          ...init,
          redirect: 'error',
          requestType: 'external',
          throwOnHttpError: false,
        })
    : undefined;
}

/** Preserve the existing edit restriction for authored custom models. */
export function resolveInlineImageEdits(
  model: CustomModel | null,
  imageCount: number
): boolean {
  if (model && imageCount > 0 && !getModelCredentialRegistryId(model))
    throw new MetaError(
      'Custom image models cannot edit reference images; generate without input images instead'
    );
  return model === null;
}

/** Shared model initialization primitives used by CLI lifecycle and sends. */
export class ModelInit {
  /**
   * Readies the model a send is about to use: none for a built-in model, a
   * plain-key model as is once its credential references are checked (so a
   * withheld `${VAR}` fails before the request and names the setting), and
   * otherwise the apiKeyHelper, leased credential, or Bedrock initialization.
   */
  static async prepare(
    customModel: CustomModel | null | undefined,
    request: Omit<ModelInitRequest, 'customModel'>,
    proactive: boolean
  ): Promise<CustomModel | null> {
    if (!customModel) return null;
    if (
      !customModel.apiKeyHelper &&
      !isBedrockCustomModel(customModel) &&
      !getLeasedCredentialProvider(customModel)
    ) {
      assertCredentialsResolved(customModel);
      return customModel;
    }
    const withModel = { ...request, customModel };
    return proactive
      ? await ModelInit.runProactively(withModel)
      : await ModelInit.run(withModel);
  }

  static isApiKeyHelperTimeout(
    error: unknown,
    customModel: CustomModel | null | undefined
  ): error is AuthenticationError {
    return isApiKeyHelperTimeout(error, customModel);
  }

  /** Waits for active credential command trees to terminate before host exit. */
  static async shutdownActiveAuthCommands(): Promise<void> {
    await shutdownActiveAuthCommands();
  }

  static async run(request: ModelInitRequest): Promise<CustomModel> {
    return await runModelInit(request, true);
  }

  /**
   * Runs best-effort initialization without letting an apiKeyHelper failure
   * block the foreground retry. Bedrock keeps its existing conditional
   * cleanup because its shared resolver owns that cooldown.
   */
  static async runProactively(request: ModelInitRequest): Promise<CustomModel> {
    const { customModel } = request;
    const environment = { ...request.environment };
    const cwd = request.cwd ?? process.cwd();
    const bedrock =
      isBedrockCustomModel(customModel) && customModel.bedrock
        ? customModel.bedrock
        : undefined;
    const failureAlreadyCached =
      !!bedrock &&
      hasBedrockCredentialFailure(
        bedrock,
        environment,
        cwd,
        request.allowAmbientAwsCredentialProviders
      );
    try {
      return await runModelInit({ ...request, environment, cwd }, false);
    } catch (error) {
      if (bedrock && !failureAlreadyCached) {
        invalidateBedrockCredentialFailure(
          bedrock,
          environment,
          cwd,
          request.allowAmbientAwsCredentialProviders
        );
      }
      throw error;
    }
  }
}
