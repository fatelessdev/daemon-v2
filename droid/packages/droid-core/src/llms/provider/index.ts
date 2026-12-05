import { createHash } from 'node:crypto';

import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import {
  CUSTOM_MODEL_SESSION_ID_PLACEHOLDER,
  getCustomModelPolicyBaseUrl,
  hasSessionIdPlaceholder,
  isBedrockCustomModel,
  isConverseBedrockCustomModel,
} from '@factory/utils/models';
import { registerSecretValue } from '@factory/utils/secretScrubber';

import { NON_CREDENTIAL_HEADER_NAMES } from '../client/constants';
import { LLMInvalidRequestError } from '../errors';
import { getOpenCodeSessionHeaders } from './opencode';

import type { SendMessagePlatform } from '../client/types';
import type { CustomModel } from '@factory/common/settings';

/** Provider-owned request headers for a resolved BYOK custom model. */
export function getByokProviderHeaders(request: {
  customModel: Pick<CustomModel, 'baseUrl' | 'bedrock'>;
  sessionId: string;
  customHeaders: Record<string, string>;
}): Record<string, string> {
  return {
    ...getOpenCodeSessionHeaders(request),
  };
}

/** OpenAI rejects longer keys, and compatible servers follow its limit. */
const MAX_PROMPT_CACHE_KEY_LENGTH = 64;

// Load balancers and inference servers in front of self-hosted Chat
// Completions endpoints (vLLM, SGLang, LiteLLM, Envoy) hash one of these to
// keep a session on the replica that holds its KV cache.
const SESSION_AFFINITY_HEADER_NAMES = ['x-session-affinity', 'X-Session-Id'];

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function fillSessionId(value: string, key: string): string {
  // A callback inserts the key literally; a replacement string expands `$&`.
  return value.replaceAll(CUSTOM_MODEL_SESSION_ID_PLACEHOLDER, () => key);
}

function bindHeaders(
  configured: NonNullable<CustomModel['extraHeaders']>,
  key: string,
  sendsAffinityHeaders: boolean
): NonNullable<CustomModel['extraHeaders']> {
  const headers = Object.fromEntries(
    Object.entries(configured).map(([name, value]) => {
      if (!hasSessionIdPlaceholder(value)) return [name, value];
      const filled = fillSessionId(value, key);
      // Registered so a gateway's echo of the filled-in value is redacted.
      if (!NON_CREDENTIAL_HEADER_NAMES.has(name.toLowerCase())) {
        registerSecretValue(filled);
      }
      return [name, filled];
    })
  );
  if (sendsAffinityHeaders) {
    // A model's own header of the same name, in any letter case, wins.
    const names = new Set(Object.keys(configured).map((n) => n.toLowerCase()));
    for (const name of SESSION_AFFINITY_HEADER_NAMES) {
      if (!names.has(name.toLowerCase())) headers[name] = key;
    }
  }
  return headers;
}

function bindPromptCacheKey(
  extraArgs: NonNullable<CustomModel['extraArgs']>,
  key: string
): CustomModel['extraArgs'] {
  const override: unknown = extraArgs.prompt_cache_key;
  // `null` drops the key, which strict proxies (LiteLLM in front of Bedrock
  // or Gemini) reject. An undefined value also overrides the Responses
  // default and is left out of the JSON body.
  if (override === null) return { ...extraArgs, prompt_cache_key: undefined };
  if (typeof override !== 'string') return extraArgs;
  const filled = fillSessionId(override, key);
  return {
    ...extraArgs,
    prompt_cache_key:
      filled.length > MAX_PROMPT_CACHE_KEY_LENGTH ? sha256Hex(filled) : filled,
  };
}

type SessionPlatform = Pick<
  SendMessagePlatform,
  'getSessionAffinityId' | 'getProcessEnvironment'
>;

/**
 * `context` with its custom model as `sessionId`'s send sees it. Every
 * request of the send (retries and credential re-dispatches included) uses
 * this one copy, so none of them can disagree on the key.
 *
 * The key is the SHA-256 of the origin the model contacts and the session at
 * the root of the Task lineage (`getSessionAffinityId`, falling back to the
 * session), so gateways never see a raw session id and a subagent reaches
 * the replica its parent warmed. It fills in `${sessionId}` in header values
 * and, on the OpenAI and Chat Completions routes, in
 * `extraArgs.prompt_cache_key` (SHA-256 past 64 characters; `null` drops the
 * key). Chat Completions endpoints other than Bedrock also get it as
 * `x-session-affinity` and `X-Session-Id`, unless the model sets them.
 */
export function bindModelToSession<
  T extends { customModel: CustomModel | null },
>(context: T, sessionId: string, platform: SessionPlatform): T {
  const { customModel } = context;
  if (!customModel) return context;
  const configured = customModel.extraHeaders ?? {};
  const headersUseKey = Object.values(configured).some(hasSessionIdPlaceholder);
  if (headersUseKey && isConverseBedrockCustomModel(customModel)) {
    throw new LLMInvalidRequestError({
      message: `Bedrock Converse custom models do not send extraHeaders, so a header using ${CUSTOM_MODEL_SESSION_ID_PLACEHOLDER} would never reach the endpoint. Remove the header, or use the anthropic provider with a bedrock block to send headers to Bedrock.`,
    });
  }
  const isChatCompletions =
    customModel.provider === ModelProvider.GENERIC_CHAT_COMPLETION_API;
  const usesPromptCacheKey =
    isChatCompletions || customModel.provider === ModelProvider.OPENAI;
  const promptCacheKey: unknown = usesPromptCacheKey
    ? customModel.extraArgs?.prompt_cache_key
    : undefined;
  const sendsAffinityHeaders =
    isChatCompletions && !isBedrockCustomModel(customModel);
  const usesKey =
    sendsAffinityHeaders ||
    headersUseKey ||
    hasSessionIdPlaceholder(promptCacheKey);
  const reshapesPromptCacheKey =
    promptCacheKey === null ||
    (typeof promptCacheKey === 'string' &&
      promptCacheKey.length > MAX_PROMPT_CACHE_KEY_LENGTH);
  if (!usesKey && !reshapesPromptCacheKey) return context;

  // The lookup reads the Task ledger, so models without the key skip it.
  const rootSessionId =
    (usesKey && sessionId && platform.getSessionAffinityId?.(sessionId)) ||
    sessionId;
  const endpoint =
    getCustomModelPolicyBaseUrl(
      customModel,
      platform.getProcessEnvironment()
    ) ?? '';
  const origin = URL.canParse(endpoint) ? new URL(endpoint).origin : endpoint;
  const key =
    usesKey && rootSessionId ? sha256Hex(`${origin}\n${rootSessionId}`) : '';
  // Settings tag models with non-enumerable symbol properties, which a spread
  // would drop.
  const bound: CustomModel = Object.create(
    Object.getPrototypeOf(customModel),
    Object.getOwnPropertyDescriptors(customModel)
  );
  if (customModel.extraHeaders || (key && sendsAffinityHeaders)) {
    bound.extraHeaders = bindHeaders(
      configured,
      key,
      Boolean(key) && sendsAffinityHeaders
    );
  }
  if (usesPromptCacheKey && customModel.extraArgs) {
    bound.extraArgs = bindPromptCacheKey(customModel.extraArgs, key);
  }
  return { ...context, customModel: bound };
}

export { isLeasedCredentialFailure } from './leased-credentials';
export type {
  FeatureFlagsProvider,
  ExperimentVariantResult,
} from '../../feature-flags';
