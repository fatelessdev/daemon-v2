import {
  ChatFailureReason,
  NetworkFailureCause,
} from '@factory/droid-core/core/enums';
import { RetryStrategy } from '@factory/droid-core/llms/client/enums';
import { sendCompletion } from '@factory/droid-core/llms/client/sendMessage';
import {
  classifyLlmFailureReason,
  classifyNetworkFailureCause,
  extractHttpStatus,
  findErrorCode,
  hasTransientConnectionCode,
  isAuthenticationError,
  isThrottlingError,
  isTimeoutError,
  LLMEmptyResponseError,
  LLMError,
} from '@factory/droid-core/llms/errors';
import { LanguageModelFinishReason } from '@factory/droid-core/streaming/enums';
import { CustomModelTestFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { SettingsOrigin } from '@factory/runtime/settings';
import { scrubSecrets } from '@factory/utils/secretScrubber';

import type { ProbeCustomModelParams } from '@/services/daemon/types';
import { createOneShotSendMessageClient } from '@/services/oneShotSendMessageClient';

import type { CustomModel } from '@factory/common/settings';
import type { CustomModelTestRequest } from '@factory/daemon-core';
import type { DaemonTestCustomModelResult } from '@factory/droid-sdk-core/protocol/daemon';

const SYSTEM_PROMPT = 'Reply with OK.';
const USER_CONTENT = 'Reply with OK.';
// The one-shot path adds reasoning headroom for custom models, so the
// request is stopped at the first streamed chunk to keep the cost on the
// user's key to a few tokens.
const MAX_OUTPUT_TOKENS = 64;
const DETAIL_MAX_LENGTH = 300;
const MAX_CAUSE_DEPTH = 6;

// Provider wordings for a model id the endpoint does not serve or the
// credential cannot use (OpenAI, Anthropic `model: <id>`, Gemini
// `models/<id> is not found`, Ollama, vLLM, OpenRouter, Bedrock).
const MODEL_UNAVAILABLE_PATTERNS = [
  /\bmodels?\b[^.\n]{0,80}?\b(?:not found|does not exist|doesn't exist|is not (?:available|supported|valid|allowed|permitted)|unavailable|unsupported|invalid|no access|do(?:es)? not have access)/i,
  /\b(?:no access|do(?:es)? not have access|not allowed|not permitted)\b[^.\n]{0,40}\bmodels?\b/i,
  /\b(?:unknown|invalid|unsupported|unrecognized|not a valid) model\b/i,
  /\bno such model\b/i,
  /^model:\s*\S+$/im,
];
const HTML_PATTERN = /<!doctype\s+html|<html[\s>]/i;
const INVALID_URL_PATTERN = /\binvalid url\b|\bfailed to parse url\b/i;
const CONNECTION_REFUSED_CODES = [
  'ECONNREFUSED',
  'ConnectionRefused',
  'FailedToOpenSocket',
] as const;
const INVALID_URL_CODES = [
  'ERR_INVALID_URL',
  'ERR_INVALID_URL_SCHEME',
] as const;
const GATEWAY_STATUSES = new Set([502, 503, 504]);
const CREDENTIAL_REJECTED_CODES = [
  'invalid_api_key',
  'authentication_error',
  'API_KEY_INVALID',
] as const;
const CREDENTIAL_REJECTED_PATTERN =
  /\b(?:invalid|incorrect|expired|revoked|disabled|unknown)\b[^.\n]{0,40}\b(?:api[ _-]?key|key|token|credentials?)\b|\b(?:api[ _-]?key|token|credentials?)\b[^.\n]{0,40}\b(?:invalid|incorrect|expired|revoked|disabled|not valid)\b/i;

function errorCause(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'cause' in error
    ? error.cause
    : undefined;
}

function bodyMessage(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  if ('message' in body && typeof body.message === 'string')
    return body.message;
  // Anthropic SDK errors keep the whole `{ type, error: { message } }` body.
  return 'error' in body ? bodyMessage(body.error) : undefined;
}

/** Messages along the cause chain, outermost first, including provider bodies. */
function collectMessages(error: unknown): string[] {
  const messages: string[] = [];
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current; depth++) {
    if (current instanceof Error) {
      messages.push(LLMError.getLocalDiagnosticMessage(current));
    } else if (typeof current === 'string') {
      messages.push(current);
    }
    const body =
      typeof current === 'object' && current !== null && 'error' in current
        ? bodyMessage(current.error)
        : undefined;
    if (body !== undefined) messages.push(body);
    current = errorCause(current);
  }
  return messages.filter((message) => message.trim().length > 0);
}

function findEmptyResponse(error: unknown): LLMEmptyResponseError | undefined {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current; depth++) {
    if (current instanceof LLMEmptyResponseError) return current;
    current = errorCause(current);
  }
  return undefined;
}

/**
 * An empty stream that ended on the output cap still proves the endpoint,
 * credential, and model id work; the one-shot path reports it as an error
 * only because it expects text.
 */
function isAnsweredWithoutText(error: unknown): boolean {
  const empty = findEmptyResponse(error);
  return (
    empty !== undefined &&
    (empty.stopReason === LanguageModelFinishReason.Length ||
      (empty.outputTokens ?? 0) > 0)
  );
}

function redactCredentials(
  text: string,
  model: CustomModel | undefined
): string {
  const credentials = [
    model?.apiKey,
    ...Object.values(model?.extraHeaders ?? {}),
  ].filter(
    (value): value is string => typeof value === 'string' && value.length >= 4
  );
  return credentials.reduce(
    (redacted, credential) => redacted.split(credential).join('[redacted]'),
    text
  );
}

/**
 * The innermost message is the provider's or transport's own wording, which
 * says more than the client wrappers around it. It is scrubbed of the entry's
 * credentials and of anything that looks like a secret before it leaves the
 * daemon.
 */
function buildDetail(
  messages: readonly string[],
  model: CustomModel | undefined
): string | undefined {
  const raw = messages.at(-1);
  if (raw === undefined) return undefined;
  if (HTML_PATTERN.test(raw))
    return 'The endpoint returned an HTML page instead of an API response.';
  // The telemetry policy also masks helper-resolved tokens and opaque bearer
  // tokens, which the model's own settings do not list.
  const text = scrubSecrets(redactCredentials(raw, model), {
    redactTelemetryContent: true,
  })
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  return text.length > DETAIL_MAX_LENGTH
    ? `${text.slice(0, DETAIL_MAX_LENGTH - 1)}…`
    : text;
}

function classifyReason(
  error: unknown,
  status: number | undefined,
  messages: readonly string[]
): CustomModelTestFailureReason {
  if (status === 401) return CustomModelTestFailureReason.InvalidKey;
  if (status === 429 || isThrottlingError(error))
    return CustomModelTestFailureReason.RateLimited;
  const text = messages.join('\n');
  const modelUnavailable =
    findErrorCode(error, ['model_not_found']) !== undefined ||
    MODEL_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(text));
  const networkCause = classifyNetworkFailureCause(error);
  // A firewall block page also arrives as a 403, so it is not a key failure.
  if (
    networkCause === NetworkFailureCause.Firewall ||
    networkCause === NetworkFailureCause.Tls
  )
    return CustomModelTestFailureReason.Network;
  if (
    networkCause === NetworkFailureCause.Dns ||
    networkCause === NetworkFailureCause.Connect ||
    findErrorCode(error, CONNECTION_REFUSED_CODES) !== undefined ||
    findErrorCode(error, INVALID_URL_CODES) !== undefined ||
    INVALID_URL_PATTERN.test(text)
  )
    return CustomModelTestFailureReason.BaseUrl;
  // A bare 403 can be an organization or gateway policy denial of a valid
  // key, so it names the key only when the provider says the key is at fault.
  if (status === 403)
    return modelUnavailable
      ? CustomModelTestFailureReason.ModelNotFound
      : findErrorCode(error, CREDENTIAL_REJECTED_CODES) !== undefined ||
          CREDENTIAL_REJECTED_PATTERN.test(text)
        ? CustomModelTestFailureReason.InvalidKey
        : CustomModelTestFailureReason.Unknown;
  if (status === undefined && isAuthenticationError(error))
    return CustomModelTestFailureReason.InvalidKey;
  // Status-less errors are raised locally (policy, configuration), where the
  // same wording does not mean the provider rejected the model.
  if (modelUnavailable && status !== undefined && status >= 400 && status < 500)
    return CustomModelTestFailureReason.ModelNotFound;
  if (status === 404 || status === 405 || HTML_PATTERN.test(text))
    return CustomModelTestFailureReason.BaseUrl;
  if (status !== undefined && GATEWAY_STATUSES.has(status))
    return CustomModelTestFailureReason.Network;
  if (
    status === undefined &&
    (isTimeoutError(error) ||
      hasTransientConnectionCode(error) ||
      classifyLlmFailureReason(error) === ChatFailureReason.NetworkError)
  )
    return CustomModelTestFailureReason.Network;
  return CustomModelTestFailureReason.Unknown;
}

function failure(
  error: unknown,
  model: CustomModel | undefined
): Extract<DaemonTestCustomModelResult, { ok: false }> {
  const status = extractHttpStatus(error);
  const messages = collectMessages(error);
  const detail = buildDetail(messages, model);
  return {
    ok: false,
    reason: classifyReason(error, status, messages),
    ...(detail !== undefined && { detail }),
    ...(status !== undefined && { status }),
  };
}

/**
 * The one definition of "this custom model works", shared by `droid doctor`
 * and `daemon.test_custom_model`. Sends one minimal completion through the
 * one-shot client sessions use for auxiliary calls, with retries off. The
 * first streamed chunk proves the endpoint, credential, and model id work, so
 * the request is aborted there and the latency is the time to that chunk.
 * Provider failures are results, classified here.
 */
export async function probeCustomModel(
  params: ProbeCustomModelParams
): Promise<DaemonTestCustomModelResult> {
  const { signal, pinnedModel } = params;
  const modelId = pinnedModel ? pinnedModel.id : params.modelId;
  signal.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const client = createOneShotSendMessageClient({
    retryStrategy: RetryStrategy.NoRetry,
    // The model's extraArgs can replace the probe prompt, and provider error
    // prose can quote that content back, so only bounded classification may
    // reach telemetry. The caller still gets the redacted detail.
    omitErrorDetailFromLogs: true,
    ...(pinnedModel && {
      customModels: {
        models: [pinnedModel],
        origin: SettingsOrigin.UserSettings,
      },
    }),
  });
  let firstChunkAt: number | undefined;
  const startedAt = Date.now();
  const answered = () => ({
    ok: true as const,
    latencyMs: (firstChunkAt ?? Date.now()) - startedAt,
    modelId,
  });
  try {
    await sendCompletion(client, {
      modelId,
      systemPrompt: SYSTEM_PROMPT,
      userContent: USER_CONTENT,
      maxTokensOverride: MAX_OUTPUT_TOKENS,
      sessionId: 'custom-model-probe',
      abortSignal: controller.signal,
      onFirstChunk: () => {
        firstChunkAt = Date.now();
        controller.abort();
      },
    });
    if (firstChunkAt === undefined) signal.throwIfAborted();
    return answered();
  } catch (error) {
    if (firstChunkAt !== undefined) return answered();
    signal.throwIfAborted();
    if (isAnsweredWithoutText(error)) return answered();
    return failure(error, pinnedModel);
  } finally {
    signal.removeEventListener('abort', abort);
    client.dispose();
  }
}

/** Probes a stored user-settings entry for `daemon.test_custom_model`. */
export async function testCustomModel({
  model,
  timeoutMs,
}: CustomModelTestRequest): Promise<DaemonTestCustomModelResult> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await probeCustomModel({ signal, pinnedModel: model });
  } catch (error) {
    if (!signal.aborted) throw error;
    return {
      ok: false,
      reason: CustomModelTestFailureReason.Network,
      detail: `The provider did not respond within ${Math.max(1, Math.round(timeoutMs / 1000))} seconds.`,
    };
  }
}
