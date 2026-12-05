import { createHash } from 'node:crypto';

import { ChatFailureReason } from '@factory/droid-core/core/enums';
import { ModelInit } from '@factory/droid-core/llms/client/llmClients';
import { getCustomOpenAIResponsesWsConfig } from '@factory/droid-core/llms/client/responsesWebSocket';
import { isMissingCredentialsError } from '@factory/droid-core/llms/errors';
import {
  ApiProvider,
  ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';
import { logWarn, logWarnOnce } from '@factory/logging';
import { AuthenticationError } from '@factory/logging/errors';
import {
  getCachedRegion,
  resolveCliApiBaseUrl,
  getCustomerPremOrigin,
} from '@factory/runtime/auth';
import { fetch as factoryFetch } from '@factory/utils/api/fetch';
import { isAbortError, raceWithAbort } from '@factory/utils/function';
import { isTimeoutError, withTimeout } from '@factory/utils/function/timeout';
import { supportsProviderResponsesWebSocket } from '@factory/utils/llm';
import { findCustomModel } from '@factory/utils/models';

import { BackendClient } from '@/api/BackendClient';
import { getRuntimeAuthConfig } from '@/environment';
import { getNextProvider } from '@/llm-proxy/providerFamilyRouting';
import {
  assertCustomModelUsageAllowed,
  createProxyHeaders,
  createManagedWebSocketAuthorizer,
  getLeasedCredentials,
} from '@/llm-proxy/utils';
import { getTuiModelConfig } from '@/models/config';
import {
  getAgentProcessHost,
  getAgentScopedService,
  getAgentRuntimeScope,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { resolveScopedAwsCredentials } from '@/services/awsCredentials/runtime';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getLoadedTrustedCertificates } from '@/utils/systemCertificates';
import { getUserAgent } from '@/utils/userAgent';

const WARMUP_SETUP_TIMEOUT_MS = 15_000;

interface ActiveModelInit {
  controller?: AbortController;
  connectionScope?: string;
  connectionController?: AbortController;
  modelId?: string;
}

// Airgap may warm a custom endpoint only while organization policy allows it.
function isWarmupAllowed(modelId: string): boolean {
  return (
    !getRuntimeAuthConfig().airgapEnabled ||
    getSettingsService().validateModelAccess(modelId).allowed
  );
}

function resolveCustomConnection(modelId: string) {
  const customModel = findCustomModel(
    modelId,
    getSettingsService().getCustomModels()
  );
  const customWs =
    customModel &&
    !customModel.apiKeyHelper &&
    !customModel.credentialSource &&
    isWarmupAllowed(modelId)
      ? getCustomOpenAIResponsesWsConfig(customModel, getUserAgent())
      : undefined;
  return { customModel, customWs };
}

async function prewarmConnection(
  active: ActiveModelInit,
  modelId: string
): Promise<void> {
  const session = getSessionService();
  // Settings can change while a response is streaming. The next send resolves
  // the new model scope; speculative initialization must not cancel that turn.
  if (session.isResponsesWsTurnActive()) return;
  const sessionId = session.getCurrentSessionId();
  if (
    !sessionId ||
    getTuiModelConfig(modelId).modelProvider !== ModelProvider.OPENAI
  ) {
    active.connectionController?.abort();
    active.connectionController = undefined;
    active.connectionScope = undefined;
    session.closeResponsesWsSession();
    return;
  }
  const { customModel, customWs } = resolveCustomConnection(modelId);
  const authConfig = getRuntimeAuthConfig();
  const apiProvider = customModel
    ? ApiProvider.OPENAI
    : getNextProvider({
        model: modelId,
        lockedProvider: session.getLockedApiProvider(),
      });
  if (
    apiProvider === undefined ||
    (customModel && !customWs) ||
    !supportsProviderResponsesWebSocket(apiProvider)
  ) {
    active.connectionController?.abort();
    active.connectionController = undefined;
    active.connectionScope = undefined;
    session.closeResponsesWsSession();
    return;
  }
  const wsApiProvider = apiProvider;
  const apiBaseUrl = resolveCliApiBaseUrl(authConfig, getCachedRegion());
  const managedCredentialScope = authConfig.apiKey
    ? createHash('sha256').update(authConfig.apiKey).digest('hex')
    : undefined;
  const connectionScope = (
    target: ReturnType<typeof resolveCustomConnection>
  ): string =>
    JSON.stringify([
      sessionId,
      modelId,
      wsApiProvider,
      target.customModel?.model,
      target.customWs?.directOpenAI?.credentialScope ?? managedCredentialScope,
      apiBaseUrl,
    ]);
  const scope = connectionScope({ customModel, customWs });
  if (active.connectionScope !== scope) {
    active.connectionController?.abort();
    session.closeResponsesWsSession();
  } else if (
    active.connectionController &&
    !active.connectionController.signal.aborted
  ) {
    // RPC initialization and the first turn may both request the same warmup.
    return;
  }
  const controller = new AbortController();
  active.connectionController = controller;
  active.connectionScope = scope;
  const { signal } = controller;
  const wireModelId = customModel?.model ?? modelId;
  const prepareTransport = async () => {
    if (customModel) await assertCustomModelUsageAllowed();
    signal.throwIfAborted();
    const processHost = getAgentProcessHost();
    const transport = await session.getResponsesWsSession({
      sessionId,
      modelId: wireModelId,
      apiProvider: wsApiProvider,
      signal,
      apiBaseUrl,
      ...(!customModel && getCustomerPremOrigin(authConfig)
        ? {
            authorizeConnection: createManagedWebSocketAuthorizer(
              new BackendClient()
            ),
          }
        : {}),
      createConnectionHeaders: (connectionModelId) =>
        createProxyHeaders({
          sessionId,
          modelId: connectionModelId,
          proxyApiProvider: wsApiProvider,
        }),
      ...customWs,
      getProcessEnvironment: () => processHost.env(),
      getTrustedCertificates: getLoadedTrustedCertificates,
      getIdleTimeoutMs: () => getSettingsService().getLlmRequestTimeout(),
    });
    signal.throwIfAborted();
    if (customModel) {
      // Settings can change while the connection is prepared.
      const current = resolveCustomConnection(modelId);
      if (!current.customWs || connectionScope(current) !== scope) {
        controller.abort();
        active.connectionScope = undefined;
        session.closeResponsesWsSession();
        return undefined;
      }
    }
    return transport;
  };
  try {
    // The handshake has its own deadline, and a turn bounds its own wait for
    // it. Setup has neither, so a hung step would hold this warmup's slot and
    // skip every later warmup for the same scope. Racing the signal ends a
    // warmup that a newer one or teardown cancelled, which is not a timeout.
    const transport = await withTimeout(
      raceWithAbort(prepareTransport(), signal),
      WARMUP_SETUP_TIMEOUT_MS
    ).catch((error: unknown) => {
      if (isTimeoutError(error)) controller.abort(error);
      throw error;
    });
    // The transport logs a failed handshake itself and skips one it cancelled,
    // so a second report here would duplicate or invent a failure.
    await transport?.prewarm(wireModelId).catch(() => {});
  } finally {
    if (active.connectionController === controller) {
      active.connectionController = undefined;
    }
  }
}

const processModelInit: ActiveModelInit = {};
const modelInitDescriptor = createAgentServiceDescriptor({
  name: 'ActiveModelInit',
  lifecycle: 'agent',
  create: (): ActiveModelInit => ({}),
  dispose: (active: ActiveModelInit) => {
    active.controller?.abort();
    active.connectionController?.abort();
  },
});

function getActiveModelInit(): ActiveModelInit {
  return getAgentScopedService(modelInitDescriptor) ?? processModelInit;
}

/** Releases the current agent's proactive model initialization. */
export function abortActiveModelInit(): void {
  const active = getActiveModelInit();
  active.controller?.abort();
  active.controller = undefined;
  active.modelId = undefined;
}

/** Opens a session-owned connection without resolving tools or sending a turn. */
export function prewarmModelConnection(modelId: string): void {
  const active = getActiveModelInit();
  void prewarmConnection(active, modelId).catch((error: unknown) => {
    if (isAbortError(error)) return;
    logWarn('[LLM] Model connection prewarming did not complete', {
      modelId,
      cause: error,
    });
  });
}

/**
 * Starts best-effort proactive initialization for an explicit model. Callers
 * intentionally do not depend on which model resources are initialized.
 *
 * `onCredentialFailure` receives the terminal `AuthenticationError` itself so
 * the surface decides how to render it: `message` is telemetry-safe, while
 * the local diagnostic may name the configured identity (e.g. AWS profile).
 */
export function initModel(
  modelId: string,
  options?: { onCredentialFailure?: (error: AuthenticationError) => void }
): void {
  const active = getActiveModelInit();
  prewarmModelConnection(modelId);
  if (
    active.modelId === modelId &&
    active.controller?.signal.aborted === false
  ) {
    return;
  }
  abortActiveModelInit();
  const customModel = findCustomModel(
    modelId,
    getSettingsService().getCustomModels()
  );
  if (!customModel || !isWarmupAllowed(modelId)) return;

  const environment = getAgentProcessHost().env();
  const controller = new AbortController();
  active.controller = controller;
  active.modelId = modelId;
  void ModelInit.runProactively({
    customModel,
    modelSource: getSettingsService().getModelSource(modelId),
    orgAllowedBaseUrls:
      getSettingsService().getOrgSettings().general?.modelPolicy
        ?.allowedBaseUrls,
    environment,
    cwd: getAgentWorkingDirectory(),
    allowAmbientAwsCredentialProviders: getAgentRuntimeScope() === undefined,
    resolveScopedAwsCredentials,
    leasedCredentials: getLeasedCredentials(),
    signal: controller.signal,
    fetchImpl: getCustomerPremOrigin(getRuntimeAuthConfig())
      ? (input, init) =>
          factoryFetch(input, { ...init, requestType: 'external' })
      : factoryFetch,
  })
    .catch((error: unknown) => {
      if (isAbortError(error)) return;
      // No turn is active here, so the telemetry client has not stamped the
      // BYOK tags yet; carry them as fields so the warning can be split by
      // provider and joined with the turn-time failures it precedes.
      // Custom model IDs embed the user's display name, so none is logged.
      const metadata = {
        modelProvider: customModel.provider,
        isByok: 'true',
        cause: error,
      };
      // A missing credential fails the same way on every session load until
      // the user provides it, so it is warned once; the notice still fires.
      if (isMissingCredentialsError(error)) {
        logWarnOnce(
          ChatFailureReason.MissingCredentials,
          '[LLM] Model initialization did not complete',
          metadata,
          { scope: { key: 'model-init-credential', maxKeys: 100 } }
        );
      } else {
        logWarn('[LLM] Model initialization did not complete', metadata);
      }
      if (error instanceof AuthenticationError) {
        try {
          options?.onCredentialFailure?.(error);
        } catch (callbackError) {
          logWarn('[LLM] Failed to surface model initialization failure', {
            cause: callbackError,
          });
        }
      }
    })
    .finally(() => {
      if (active.controller === controller) {
        active.controller = undefined;
        active.modelId = undefined;
      }
    });
}
