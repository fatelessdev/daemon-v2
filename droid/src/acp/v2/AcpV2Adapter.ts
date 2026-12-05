import {
  agent as createV2AcpApp,
  ContentBlock,
  PROTOCOL_VERSION as ACP_V2_PROTOCOL_VERSION,
  RequestError,
  type AgentContext as V2AgentContext,
  type AgentRequestContext,
  type CancelSessionNotification,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type InitializeRequest,
  type InitializeResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoginAuthRequest,
  type LoginAuthResponse,
  type LogoutAuthRequest,
  type LogoutAuthResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest as V2PromptRequest,
  type PromptResponse as V2PromptResponse,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
} from '@agentclientprotocol/sdk/experimental/v2';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { logInfo } from '@factory/logging';
import {
  getAuthToken,
  getFreshCredentialSnapshot,
} from '@factory/runtime/auth';

import {
  AcpAgent,
  getAcpAgentInfo,
  toClientInfoLogFields,
} from '@/acp/AcpAgent';
import {
  ACP_AUTH_METHOD_API_KEY,
  ACP_AUTH_METHOD_CUSTOMER_PREM,
  ACP_AUTH_METHOD_DEVICE_PAIRING,
  SUBAGENT_VIEW_READ_ONLY_MESSAGE,
} from '@/acp/constants';
import { classifyPromptImage } from '@/acp/protocol/translator';
import type {
  AcpPromptContentBlock,
  AcpPromptInput,
} from '@/acp/protocol/types';
import type { AcpWire } from '@/acp/types';
import {
  buildV2AgentCapabilities,
  buildV2AuthMethods,
} from '@/acp/v2/capabilities';
import {
  parseV2SetConfigOptionValue,
  requireAbsoluteExistingCwd,
  requireAbsolutePath,
  toV2AvailableCommands,
  toV2SessionConfigOptions,
  validateV2McpServers,
} from '@/acp/v2/session';
import { AcpV2SessionUpdateEncoder } from '@/acp/v2/v2SessionUpdateEncoder';
import { authFailureMessage } from '@/commands/authHelpers';
import { getRuntimeAuthConfig } from '@/environment';
import { customerLoginRequiredMessage } from '@/i18n/authMessages';

const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

function parseV2IdempotencyKey(
  idempotencyKey: V2PromptRequest['idempotencyKey']
): string | undefined {
  if (idempotencyKey == null) return undefined;
  if (
    typeof idempotencyKey !== 'string' ||
    idempotencyKey.length < 1 ||
    idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
  ) {
    throw RequestError.invalidParams(
      { idempotencyKey },
      'idempotencyKey must be a non-empty string up to 255 characters'
    );
  }
  return idempotencyKey;
}

/**
 * Validates every content block in an ACP v2 `session/prompt` request via the
 * SDK's schema-backed `ContentBlock` guards and projects them into the shared
 * protocol-neutral `AcpPromptInput`. Any unsupported or malformed block throws
 * `-32602` instead of being silently dropped.
 */
function projectV2PromptRequest(params: V2PromptRequest): AcpPromptInput {
  const idempotencyKey = parseV2IdempotencyKey(params.idempotencyKey);
  const prompt: AcpPromptContentBlock[] = [];
  for (const block of params.prompt) {
    if (ContentBlock.isText(block)) {
      prompt.push({ type: 'text', text: block.text });
    } else if (ContentBlock.isImage(block)) {
      const classified = classifyPromptImage(block.data, block.mimeType, {
        forceImage: true,
      });
      if (classified.kind !== 'supported') {
        throw RequestError.invalidParams(
          { mimeType: block.mimeType },
          `Unsupported or invalid image block: ${block.mimeType}`
        );
      }
      prompt.push({
        type: 'image',
        data: classified.image.data,
        mimeType: classified.image.mediaType,
      });
    } else if (ContentBlock.isResourceLink(block)) {
      prompt.push({ type: 'resource_link', uri: block.uri });
    } else if (ContentBlock.isResource(block)) {
      const res = block.resource;
      if ('text' in res) {
        prompt.push({
          type: 'resource',
          resource: { uri: res.uri, text: res.text, mimeType: res.mimeType },
        });
      } else {
        const classified = classifyPromptImage(res.blob, res.mimeType);
        if (classified.kind === 'unsupported') {
          throw RequestError.invalidParams(
            { mimeType: res.mimeType },
            `Unsupported or invalid embedded image resource: ${res.mimeType}`
          );
        }
        prompt.push({
          type: 'resource',
          resource: {
            uri: res.uri,
            blob: res.blob,
            mimeType:
              classified.kind === 'supported'
                ? classified.image.mediaType
                : res.mimeType,
          },
        });
      }
    } else {
      throw RequestError.invalidParams(
        { type: block.type },
        `Unsupported or malformed prompt content block: ${block.type}`
      );
    }
  }
  return {
    sessionId: params.sessionId,
    prompt,
    ...(idempotencyKey !== undefined && { idempotencyKey }),
  };
}

export function createV2AcpWire(connection: V2AgentContext): AcpWire {
  return {
    protocolVersion: 2,
    createSessionUpdatePipeline({ sessionId }) {
      const encoder = new AcpV2SessionUpdateEncoder();
      return {
        encode: (event) =>
          encoder.encode(event).map((update) => ({
            kind: 'session_update',
            logType: update.sessionUpdate,
            deliver: () =>
              connection.notify('session/update', {
                sessionId,
                update,
              }),
          })),
      };
    },
    async sendUrlElicitation(params, signal) {
      if (params.requestId === null) {
        throw RequestError.invalidRequest(
          undefined,
          'URL elicitation requires a non-null JSON-RPC requestId'
        );
      }
      const result = await connection.request(
        'elicitation/create',
        {
          mode: 'url',
          requestId: params.requestId,
          elicitationId: params.elicitationId,
          message: params.message,
          url: params.url,
        },
        { cancellationSignal: signal, stopWaitingOnCancel: true }
      );
      return { accepted: result.action === 'accept' };
    },
    completeElicitation(elicitationId) {
      return connection.notify('elicitation/complete', { elicitationId });
    },
    requestPermission(params, signal) {
      return connection.request(
        'session/request_permission',
        {
          sessionId: params.sessionId,
          title: params.title,
          ...(params.description !== undefined && {
            description: params.description,
          }),
          options: params.options,
        },
        {
          ...(signal && {
            cancellationSignal: signal,
            stopWaitingOnCancel: true,
          }),
        }
      );
    },
    requestFormElicitation(params, signal) {
      return connection.request(
        'elicitation/create',
        {
          mode: 'form',
          sessionId: params.sessionId,
          ...(params.toolCallId !== undefined && {
            toolCallId: params.toolCallId,
          }),
          message: params.message,
          requestedSchema: params.requestedSchema,
        },
        {
          ...(signal && {
            cancellationSignal: signal,
            stopWaitingOnCancel: true,
          }),
        }
      );
    },
    notifyAuthStatusUpdate() {
      return Promise.resolve();
    },
    notifyStateUpdate(sessionId, update) {
      if (update.state === 'idle' && update.stopReason === 'error') {
        return connection.notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'state_update',
            state: 'idle',
            stopReason: 'error',
            error: {
              code: -32603,
              message: `Internal error: ${update.error.message}`,
              data: {
                sessionId,
                reason: update.error.reason,
              },
            },
          },
        });
      }
      return connection.notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'state_update',
          ...update,
        },
      });
    },
    terminalTextEligible({ intervalVisible }) {
      return intervalVisible;
    },
    sessionNotFoundError(sessionId) {
      return RequestError.sessionNotFound(sessionId);
    },
    subagentReadOnlyError(sessionId) {
      return RequestError.invalidParams(
        { sessionId },
        SUBAGENT_VIEW_READ_ONLY_MESSAGE
      );
    },
  };
}

/**
 * ACP v2 wire adapter. Handles v2 protocol negotiation, auth, session, and
 * asynchronous prompt endpoints while delegating session and daemon lifecycle
 * to the shared `AcpAgent` engine through `AcpWire`.
 */
class AcpV2Adapter {
  private readonly engine: AcpAgent;

  constructor(connection: V2AgentContext) {
    this.engine = new AcpAgent(createV2AcpWire(connection));
  }

  async initialize(request: InitializeRequest): Promise<InitializeResponse> {
    const clientInfoLogFields = toClientInfoLogFields(request.info);
    this.engine.setClientContext(request.info, {
      elicitation: request.capabilities?.elicitation,
    });

    logInfo('[Daemon] ACP v2 initialized', {
      protocolVersion: String(ACP_V2_PROTOCOL_VERSION),
      featureFlag: FactoryFeatureFlags.AcpV2.statsigName,
      isEnabled: true,
      ...clientInfoLogFields,
    });

    return {
      protocolVersion: ACP_V2_PROTOCOL_VERSION,
      info: getAcpAgentInfo(),
      capabilities: buildV2AgentCapabilities(),
      authMethods: buildV2AuthMethods(),
    };
  }

  async login(
    params: LoginAuthRequest,
    context: Pick<AgentRequestContext<LoginAuthRequest>, 'requestId' | 'signal'>
  ): Promise<LoginAuthResponse> {
    const config = getRuntimeAuthConfig();
    await this.engine.runLogin(params.methodId, async (login) => {
      if (config.deployment?.kind === 'customer-prem') {
        if (params.methodId !== ACP_AUTH_METHOD_CUSTOMER_PREM) {
          throw RequestError.invalidParams(
            { methodId: params.methodId },
            `Unknown authentication method: ${params.methodId}`
          );
        }
        const token = await login.checkCustomerPrem();
        if (!token) {
          throw RequestError.authRequired(
            { methodId: params.methodId },
            customerLoginRequiredMessage()
          );
        }
        return token;
      }

      if (params.methodId === ACP_AUTH_METHOD_API_KEY) {
        const snapshot = await getFreshCredentialSnapshot(config);
        const user = snapshot?.user;
        const orgId = snapshot?.activeOrganizationId ?? user?.orgId;
        if (!snapshot || !user?.userId || !orgId) {
          const message =
            snapshot?.user === null
              ? authFailureMessage(snapshot.reason)
              : 'API key authentication failed: No authentication available. Set FACTORY_API_KEY or login.';
          throw RequestError.authRequired(
            { methodId: params.methodId },
            message
          );
        }
        return snapshot.token.token;
      }

      if (params.methodId === ACP_AUTH_METHOD_DEVICE_PAIRING) {
        if (!login.explicitlyLoggedOut) {
          const existingToken = await getAuthToken(config);
          if (existingToken) {
            return existingToken;
          }
        }

        try {
          const token = await login.pairDevice({
            context,
            completeAlways: false,
            onBrowserOpenFailed: ({ verificationUri, userCode }) => {
              throw RequestError.authRequired(
                {
                  methodId: params.methodId,
                  verificationUri,
                  userCode,
                },
                `Could not open a browser automatically. Open ${verificationUri} and enter code ${userCode}, or authenticate with FACTORY_API_KEY.`
              );
            },
          });
          if (!token) {
            throw RequestError.authRequired(
              { methodId: params.methodId },
              'Device authentication failed: No credentials were stored after login.'
            );
          }
          return token;
        } catch (error) {
          if (error instanceof RequestError) {
            throw error;
          }
          const message =
            error instanceof Error ? error.message : 'Authentication failed';
          throw RequestError.authRequired(
            { methodId: params.methodId },
            `Device authentication failed: ${message}`
          );
        }
      }

      throw RequestError.invalidParams(
        { methodId: params.methodId },
        `Unknown authentication method: ${params.methodId}`
      );
    });
    return {};
  }

  async logout(_params: LogoutAuthRequest): Promise<LogoutAuthResponse> {
    await this.engine.logout({}, { blockAmbientAuth: true });
    return {};
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    requireAbsoluteExistingCwd(params.cwd);
    if (params.systemPrompt != null) {
      throw RequestError.invalidParams(
        { systemPrompt: params.systemPrompt },
        'systemPrompt capability is not supported'
      );
    }
    if (
      params.additionalDirectories &&
      params.additionalDirectories.length > 0
    ) {
      throw RequestError.invalidParams(
        { additionalDirectories: params.additionalDirectories },
        'additionalDirectories capability is not supported'
      );
    }
    const mcpServers = validateV2McpServers(params.mcpServers);
    const result = await this.engine.createSessionWithCommands({
      cwd: params.cwd,
      mcpServers,
    });
    return {
      sessionId: result.sessionId,
      configOptions: toV2SessionConfigOptions(result.configOptions ?? []),
      availableCommands: toV2AvailableCommands(result.availableCommands),
    };
  }

  async listSessions(
    params: ListSessionsRequest
  ): Promise<ListSessionsResponse> {
    if (params.cwd != null) {
      requireAbsolutePath(params.cwd);
    }
    const result = await this.engine.listSessions(
      {
        cwd: params.cwd ?? undefined,
        cursor: params.cursor ?? undefined,
      },
      { excludeSubagents: true, strictCursor: true }
    );
    return {
      sessions: result.sessions.map((session) => ({
        sessionId: session.sessionId,
        cwd: session.cwd,
        title: session.title ?? null,
        updatedAt: session.updatedAt ?? null,
        ...(session._meta !== undefined && { _meta: session._meta }),
      })),
      ...(result.nextCursor !== undefined && {
        nextCursor: result.nextCursor,
      }),
    };
  }

  async closeSession(
    params: CloseSessionRequest
  ): Promise<CloseSessionResponse> {
    const outcome = await this.engine.closeSessionOutcome(params.sessionId, {
      flushHeldUsage: true,
    });
    if (outcome.status === 'subagent_view') {
      throw RequestError.invalidParams(
        { sessionId: params.sessionId },
        SUBAGENT_VIEW_READ_ONLY_MESSAGE
      );
    }
    if (outcome.status === 'closing') {
      await outcome.done;
    }
    return {};
  }

  async setSessionConfigOption(
    params: SetSessionConfigOptionRequest
  ): Promise<SetSessionConfigOptionResponse> {
    const { configOptions } = await this.engine.setSessionConfigOption({
      sessionId: params.sessionId,
      configId: params.configId,
      value: () => parseV2SetConfigOptionValue(params),
    });
    return {
      configOptions: toV2SessionConfigOptions(configOptions),
    };
  }

  async prompt(
    params: V2PromptRequest,
    context: Pick<AgentRequestContext<V2PromptRequest>, 'signal'>
  ): Promise<V2PromptResponse> {
    return this.engine.promptV2(projectV2PromptRequest(params), context);
  }

  async cancel(params: CancelSessionNotification): Promise<void> {
    await this.engine.cancel(params, { drainUpdates: true });
  }

  dispose(): Promise<void> {
    return this.engine.dispose();
  }
}

export function createAcpV2App() {
  let adapter: AcpV2Adapter | undefined;
  const app = createV2AcpApp()
    .onConnect(({ client }) => {
      adapter = new AcpV2Adapter(client);
    })
    .onRequest('initialize', ({ params }) => adapter!.initialize(params))
    .onRequest('auth/login', (context) =>
      adapter!.login(context.params, context)
    )
    .onRequest('auth/logout', ({ params }) => adapter!.logout(params))
    .onRequest('session/new', ({ params }) => adapter!.newSession(params))
    .onRequest('session/list', ({ params }) => adapter!.listSessions(params))
    .onRequest('session/close', ({ params }) => adapter!.closeSession(params))
    .onRequest('session/set_config_option', ({ params }) =>
      adapter!.setSessionConfigOption(params)
    )
    .onRequest('session/prompt', (context) =>
      adapter!.prompt(context.params, context)
    )
    .onNotification('session/cancel', ({ params }) => adapter!.cancel(params));
  return {
    app,
    dispose: () => adapter?.dispose() ?? Promise.resolve(),
  };
}
