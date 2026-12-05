import { RetryStrategy } from '@factory/droid-core/llms/client/enums';
import { createLlmClients } from '@factory/droid-core/llms/client/llmClients';
import { findCustomModel } from '@factory/utils/models';

import {
  canRotateProvider,
  createOneShotProviderRoutingSession,
  getNextProvider,
  usesFailoverRetryPolicy,
} from '@/llm-proxy/providerFamilyRouting';
import { createProxyHeaders } from '@/llm-proxy/utils';
import { createCliSendMessageClient } from '@/services/llmStreamingPlatform';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import type { CreateOneShotSendMessageClientOptions } from '@/services/types';

import type {
  SendMessageClient,
  SendMessagePlatform,
  SettingsLike,
} from '@factory/droid-core/llms/client/types';

function resolveSettings(
  customModels: CreateOneShotSendMessageClientOptions['customModels']
): SettingsLike {
  const settings = getSettingsService();
  if (!customModels) return settings;
  const { models, origin } = customModels;
  return {
    getCustomModels: () => models,
    getModelCredentials: () => models,
    getModelPolicy: () => settings.getModelPolicy(),
    getModelSource: (modelId) =>
      findCustomModel(modelId, models) ? origin : undefined,
    getLlmRequestTimeout: () => settings.getLlmRequestTimeout(),
  };
}

/**
 * Build an isolated one-shot client for background and foreground auxiliary
 * LLM calls. Its host supplies tools directly, so it does not load the
 * interactive agent tool catalog or its executor graph.
 *
 * One-shot turns always use the HTTP transport (never the OpenAI
 * Responses WebSocket): the core is created per send and disposed
 * in a `finally`, so a fresh WS would be opened and torn down on every
 * call with nothing to reuse — the transport's chained incremental-input
 * turns and connection-local response cache only pay off on a reused
 * connection. HTTP carries the same `prompt_cache_key`/retention params,
 * so no caching capability is lost.
 */
export function createOneShotSendMessageClient(
  options?: CreateOneShotSendMessageClientOptions
): SendMessageClient {
  const messageCallType = options?.messageCallType;
  const sourceToolCallId = options?.sourceToolCallId;
  const promptCacheSessionId = options?.promptCacheSessionId;
  const retryStrategy = options?.retryStrategy ?? RetryStrategy.NonInteractive;
  const emitLlmRetryStatus = options?.emitLlmRetryStatus ?? false;
  const tools = options?.tools ?? { tools: [] };
  const omitErrorDetailFromLogs = options?.omitErrorDetailFromLogs;
  const session = getSessionService();
  const capturedSessionId = session.getCurrentSessionId();
  const capturedPromptCacheSessionId = capturedSessionId
    ? session.getPromptCacheSessionId(capturedSessionId)
    : undefined;
  const providerRouting = options?.providerRouting
    ? { ...options.providerRouting }
    : { apiProviderLock: session.getLockedApiProvider() ?? undefined };
  const routingOperations = new WeakMap<
    object,
    ReturnType<typeof createOneShotProviderRoutingSession>
  >();
  const createClient = () => {
    const origin: { sessionId?: string } = {};
    const isCurrentSession = () =>
      origin.sessionId !== undefined &&
      origin.sessionId === session.getCurrentSessionId();
    const llmClientsRef = { current: createLlmClients() };
    let routingSession = createOneShotProviderRoutingSession(providerRouting);
    const platformOverrides: Partial<SendMessagePlatform> = {
      getNextProvider: (params) => getNextProvider(params, routingSession),
      canRotateProvider: (params) => canRotateProvider(params, routingSession),
      usesFailoverRetryPolicy: (params) =>
        usesFailoverRetryPolicy(params, routingSession),
      // One-shot cores are built per send and disposed in a finally, so
      // they can never amortize a WebSocket connection: every call would open
      // (and tear down) its own WS. HTTP conveys the same prompt_cache_key /
      // retention, so force HTTP and keep connection overhead out of the
      // request path.
      useOpenAIResponsesWebSocket: () => false,
      ...(messageCallType && { messageCallType }),
      ...(omitErrorDetailFromLogs && { omitErrorDetailFromLogs }),
      createProxyHeaders: (params) =>
        createProxyHeaders({
          ...params,
          messageCallType,
          sourceToolCallId,
          routingSession,
        }),
    };
    const client = createCliSendMessageClient(
      {
        llmClientsRef,
        abortControllerRef: { current: null },
        getSystemPromptOverride: () => undefined,
        // One-shot completions (titles, compaction, signals) are never styled
        // and follow no personal instructions.
        getOutputStylePrompt: () => undefined,
        getPersonalInstructions: async () => undefined,
        session: {
          getModel: () => session.getModel(),
          setModel: (model) => session.setModel(model),
          getSpecModeModel: () => session.getSpecModeModel(),
          setSpecModeModel: (model) => session.setSpecModeModel(model),
          hasSpecModeModel: () => session.hasSpecModeModel(),
          getReasoningEffort: () => session.getReasoningEffort(),
          getSpecModeReasoningEffort: () =>
            session.getSpecModeReasoningEffort(),
          isSpecMode: () => session.isSpecMode(),
          getLockedApiProvider: () => routingSession.getLockedApiProvider(),
          // The session's last-call usage sizes its context window, and a
          // one-shot request is not a turn of the conversation. Its spend
          // still reaches the session through the commit below.
          addTokenUsage: () => {},
          commitTurnTokenUsage: (usage, model, usageOptions) => {
            if (isCurrentSession()) {
              session.commitTurnTokenUsage(usage, model, usageOptions);
            }
          },
          recordTimeToFirstToken: (ms) => {
            if (isCurrentSession()) session.recordTimeToFirstToken(ms);
          },
          appendUserOnlySystemMessage: (text) =>
            session.appendUserOnlySystemMessage(text),
          getResponsesWsSession: (request) =>
            session.getResponsesWsSession(request),
          resolvePromptCacheSessionId: async (sessionId, turn) =>
            promptCacheSessionId ??
            (await session.resolvePromptCacheSessionId(sessionId, turn)) ??
            (sessionId === capturedSessionId
              ? capturedPromptCacheSessionId
              : undefined),
        },
        settings: resolveSettings(options?.customModels),
        getRetryStrategy: () => retryStrategy,
        getTools: () => tools,
      },
      { emitLlmRetryStatus, platformOverrides }
    );
    return {
      client,
      origin,
      useRoutingOperation: (operation: object) => {
        routingSession = routingOperations.get(operation) ?? routingSession;
        routingOperations.set(operation, routingSession);
      },
    };
  };
  let nextClient: ReturnType<typeof createClient> | undefined = createClient();
  const activeClients = new Set<SendMessageClient>();
  const getClient = () => {
    nextClient ??= createClient();
    return nextClient;
  };
  return {
    sendMessage: async ({ providerRoutingOperation, ...params }) => {
      const { client, origin, useRoutingOperation } = getClient();
      if (providerRoutingOperation)
        useRoutingOperation(providerRoutingOperation);
      origin.sessionId = params.sessionId || capturedSessionId || undefined;
      nextClient = undefined;
      activeClients.add(client);
      try {
        return await client.sendMessage({
          ...params,
          persistProviderLock: false,
        });
      } finally {
        activeClients.delete(client);
        client.dispose();
      }
    },
    initModel: (params) => getClient().client.initModel(params),
    abortStreaming: () => {
      if (activeClients.size) {
        for (const client of activeClients) client.abortStreaming();
      } else getClient().client.abortStreaming();
    },
    dispose: () => {
      nextClient?.client.dispose();
      nextClient = undefined;
      for (const client of activeClients) client.dispose();
    },
    clearPendingAbort: () => {
      nextClient?.client.clearPendingAbort();
      for (const client of activeClients) client.clearPendingAbort();
    },
    prepareMessagesWithCaching: (history, cachingOptions) =>
      getClient().client.prepareMessagesWithCaching(history, cachingOptions),
    createSystemMessage: (sessionId, pinOptions) =>
      getClient().client.createSystemMessage(sessionId, pinOptions),
    getAllTools: (sessionId, outputFormat, pinOptions) =>
      getClient().client.getAllTools(sessionId, outputFormat, pinOptions),
    get isInitialized() {
      return nextClient?.client.isInitialized ?? false;
    },
  };
}
