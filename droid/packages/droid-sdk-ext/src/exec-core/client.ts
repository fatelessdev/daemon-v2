import EventEmitter from 'events';

import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';

import {
  AddMcpServerResponseSchema,
  AddUserMessageResponseSchema,
  AskUserResultSchema,
  PickOptionsResultSchema,
  AppendMessagesResponseSchema,
  AuthenticateMcpServerResponseSchema,
  CancelMcpAuthResponseSchema,
  ChangeWorkingDirectoryResponseSchema,
  ClearMcpAuthResponseSchema,
  CliRequestOrNotificationSchema,
  CloseSessionResponseSchema,
  CompactSessionResponseSchema,
  DroidClientMethod,
  DroidErrorType,
  DroidWorkingState,
  DroidServerMethod,
  ExecuteRewindResponseSchema,
  FACTORY_PROTOCOL_VERSION,
  ForkSessionRequestParamsSchema,
  ForkSessionResponseSchema,
  GetContextBreakdownResponseSchema,
  GetContextStatsResponseSchema,
  GetRewindInfoResponseSchema,
  InitializeSessionResultSchema,
  InterruptSessionResponseSchema,
  JSONRPC_VERSION,
  KillBackgroundProcessResponseSchema,
  KillWorkerSessionResponseSchema,
  LEGACY_FACTORY_API_VERSION,
  ListCommandsResponseSchema,
  ListModelsResponseSchema,
  ListMcpRegistryResponseSchema,
  ListMcpServersResponseSchema,
  ListMcpToolsResponseSchema,
  ListSkillsResponseSchema,
  SetSkillDisabledResponseSchema,
  ListToolsResponseSchema,
  ListToolsResultSchema,
  RefreshConnectorToolCatalogResponseSchema,
  type RefreshConnectorToolCatalogRequest,
  QueuePlacement,
  RemoveMcpServerResponseSchema,
  RenameSessionResponseSchema,
  RequestPermissionResultSchema,
  ResolveQueuedUserMessageResponseSchema,
  SessionNotificationType,
  SubmitBugReportResponseSchema,
  SubmitMcpAuthCodeRequestParamsSchema,
  SubmitMcpAuthCodeResponseSchema,
  SubmitMcpAuthErrorRequestParamsSchema,
  SubmitMcpAuthErrorResponseSchema,
  ToggleMcpServerResponseSchema,
  ToggleMcpToolResponseSchema,
  ToolConfirmationOutcome,
  UpdateSessionSettingsResponseSchema,
  WarmupCacheResponseSchema,
  type KillWorkerSessionRequest,
  type KillWorkerSessionParams,
  type KillWorkerSessionResponse,
  type RequestPermissionResponse,
  type RequestPermissionResult,
  type GetContextStatsRequest,
  type GetContextBreakdownRequest,
  type KillBackgroundProcessRequest,
  type ToggleMcpServerRequest,
  type AuthenticateMcpServerRequest,
  type CancelMcpAuthRequest,
  type ClearMcpAuthRequest,
  type SessionNotificationEvent,
  type SessionNotification,
  type AddMcpServerRequest,
  type RemoveMcpServerRequest,
  type ListModelsRequest,
  type ListMcpRegistryRequest,
  type ListMcpToolsRequest,
  type ListToolsRequest,
  type ListMcpServersRequest,
  type ToggleMcpToolRequest,
  type SubmitMcpAuthCodeRequest,
  type SubmitMcpAuthErrorRequest,
  type ListSkillsRequest,
  type SetSkillDisabledRequest,
  type ListCommandsRequest,
  type SubmitBugReportRequest,
  type RenameSessionRequestParams,
  type AddUserMessageParams,
  type AddUserMessageRequest,
  type AddUserMessageResponse,
  type AppendMessagesParams,
  type AppendMessagesRequest,
  type AppendMessagesResponse,
  type ResolveQueuedUserMessageParams,
  type ResolveQueuedUserMessageRequest,
  type ResolveQueuedUserMessageResponse,
  type AskUserEvent,
  type AskUserResponse,
  type AskUserResult,
  type PickOptionsEvent,
  type PickOptionsResponse,
  type PickOptionsResult,
  type ClientRequest,
  type DroidClientOptions,
  type DroidClientTransport,
  type InitializeSessionRequest,
  type InterruptSessionParams,
  type InterruptSessionRequest,
  type InterruptSessionResponse,
  type LoadSessionRequest,
  type RequestPermissionEvent,
  type UpdateSessionSettingsRequest,
  type UpdateSessionSettingsResponse,
  type ChangeWorkingDirectoryParams,
  type ChangeWorkingDirectoryRequest,
  type ChangeWorkingDirectoryResponse,
  type CloseSessionParams,
  type CloseSessionRequest,
  type CloseSessionResponse,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  JsonRpcBaseRequest,
  JsonRpcBaseResponse,
  JsonRpcBaseResponseSchema,
  JsonRpcEnvelopeSchema,
  JsonRpcErrorCode,
  JsonRpcMessageType,
  isProtocolVersionAtLeast,
  type JsonRpcBaseResponseFailure,
  type JsonRpcProtocolVersionMismatchErrorData,
  type TraceContextMeta,
  type JsonRpcMessage,
} from '@factory/droid-sdk-core/protocol/shared';

import {
  COMPACTION_TIMEOUT,
  DEFAULT_REQUEST_TIMEOUT,
  MCP_AUTH_TIMEOUT,
  SESSION_INIT_TIMEOUT,
} from './constants.js';
import { defaultExecCoreDeps } from './default-deps.js';
import { DroidClientEvent } from './enums.js';
import {
  ConnectionError,
  DroidClientError,
  PickOptionsUnavailableError,
  ProcessExitError,
  ProtocolError,
  SessionError,
  SessionNotFoundError,
  TimeoutError,
} from './errors.js';
import { resolveExecCoreDeps } from './observability-adapter.js';
import {
  InitializeSessionResponseSchema,
  ListToolsResultWithSchemasSchema,
  LoadSessionResponseSchema,
  type InitializeSessionResponse,
  type InitializeSessionRequestParams,
  type ListToolsRequestParams,
  type ListToolsResponse,
  type LoadSessionResponse,
  type LoadSessionRequestParams,
  type RequestPermissionHandlerResult,
  type UpdateSessionSettingsRequestParams,
} from '../schemas/sdk-local.js';

import type { DroidEventMap, ExecCoreDeps, Logger, Tracing } from './types.js';
import type { ListModelsOptions } from '@factory/droid-sdk-core/protocol/models';
import type { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';

type McpSettingsLevel = SettingsLevel.User;
type PermissionHandlerResult =
  | RequestPermissionHandlerResult
  | ToolConfirmationOutcome
  | RequestPermissionResult;

const JsonRpcEnvelopePeekSchema = JsonRpcEnvelopeSchema.partial()
  .extend({
    type: z.nativeEnum(JsonRpcMessageType).optional(),
    method: z.string().optional(),
    id: z.string().nullable().optional(),
  })
  .passthrough();

// Reads the id from the envelope alone so a response whose body fails every
// variant still reaches its pending request and is rejected immediately.
function getResponseId(response: unknown): string | null | undefined {
  const parsed = JsonRpcEnvelopePeekSchema.safeParse(response);
  return parsed.success ? parsed.data.id : undefined;
}

/** First protocol version whose MCP server configs accept `oauth: false`. */
const MCP_OAUTH_OPT_OUT_PROTOCOL_VERSION = '1.78.0';

function inspectJsonRpcEnvelope(message: unknown): {
  protocolVersionMismatch: JsonRpcProtocolVersionMismatchErrorData | null;
} {
  const result = JsonRpcEnvelopePeekSchema.safeParse(message);
  if (!result.success) {
    return { protocolVersionMismatch: null };
  }
  const envelope = result.data;
  return {
    protocolVersionMismatch:
      envelope.factoryProtocolVersion !== undefined &&
      envelope.factoryProtocolVersion !== FACTORY_PROTOCOL_VERSION
        ? {
            localFactoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
            peerFactoryProtocolVersion: envelope.factoryProtocolVersion,
            messageType: envelope.type,
            method: envelope.method,
            requestId: envelope.id,
          }
        : null,
  };
}

/**
 * Derive the JSON-RPC error code for an outgoing failure response. An error can
 * opt into a specific code by setting `metadata.code` on a {@link DroidClientError}
 * (e.g. {@link JsonRpcErrorCode.CONFLICT} for a duplicate request); anything
 * else falls back to INTERNAL_ERROR.
 */
export class DroidClient extends EventEmitter<DroidEventMap> {
  private transport: DroidClientTransport;

  private requestTimeout: number;

  private sessionInitTimeout: number;

  private pendingRequests: Map<
    string,
    {
      method: DroidServerMethod;
      resolve: (value: JsonRpcBaseResponse) => void;
      reject: (error: Error) => void;
      timeoutId: NodeJS.Timeout | undefined;
      sessionId?: string;
    }
  > = new Map();

  private permissionHandlers: Map<
    string,
    (event: RequestPermissionEvent) => Promise<PermissionHandlerResult>
  > = new Map();

  private askUserHandlers: Map<
    string,
    (event: AskUserEvent) => Promise<AskUserResult>
  > = new Map();

  private pickOptionsHandlers: Map<
    string,
    (event: PickOptionsEvent) => Promise<PickOptionsResult>
  > = new Map();

  private pendingPermissionRequests: Map<
    string,
    {
      reject: (error: Error) => void;
    }
  > = new Map();

  private pendingAskUserRequests: Map<
    string,
    {
      reject: (error: Error) => void;
    }
  > = new Map();

  private pendingPickOptionsRequests: Map<
    string,
    {
      reject: (error: Error) => void;
    }
  > = new Map();

  private currentSessionId: string | null = null;

  private peerProtocolVersion: string | undefined;

  /**
   * Sticky error from a transport failure. Once set, all subsequent
   * `sendRequest()` calls throw this error immediately, preventing
   * requests from hanging on a dead transport.
   */
  private transportError: Error | null = null;

  private completedTurnObserved = false;

  private readonly logger: Logger;

  private readonly tracing: Tracing;

  private readonly onRequestSettled: ((requestId: string) => void) | undefined;

  private readonly getRequestAttribution:
    | DroidClientOptions['getRequestAttribution']
    | undefined;

  constructor(
    options: DroidClientOptions,
    deps: ExecCoreDeps = defaultExecCoreDeps
  ) {
    super();
    const resolved = resolveExecCoreDeps(options.observability, deps);
    this.transport = options.transport;
    this.logger = resolved.logger;
    this.tracing = resolved.tracing;
    this.requestTimeout = options.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT;
    this.sessionInitTimeout =
      options.sessionInitTimeout ?? SESSION_INIT_TIMEOUT;
    this.onRequestSettled = options.onRequestSettled;
    this.getRequestAttribution = options.getRequestAttribution;

    this.transport.onMessage((message) => {
      void this.handleMessage(message).catch((error) => {
        // Fallback error handler in case event emitter fails
        const err = error instanceof Error ? error : new Error(String(error));
        this.emit(
          DroidClientEvent.SESSION_NOTIFICATION,
          DroidClient.createNotificationEvent(
            DroidClient.createErrorNotification(err)
          )
        );
      });
    });
    this.transport.onError((error: Error) => {
      const err = error instanceof Error ? error : new Error(String(error));
      const pendingSessionIds = new Set<string>();
      let hasPendingIdlessSessionStart = false;
      for (const pendingRequest of this.pendingRequests.values()) {
        if (
          pendingRequest.method === DroidServerMethod.INITIALIZE_SESSION &&
          pendingRequest.sessionId === undefined
        ) {
          hasPendingIdlessSessionStart = true;
        } else if (pendingRequest.sessionId !== undefined) {
          pendingSessionIds.add(pendingRequest.sessionId);
        }
      }
      const pendingSessionId =
        pendingSessionIds.size === 1
          ? pendingSessionIds.values().next().value
          : undefined;
      const sessionId =
        hasPendingIdlessSessionStart || pendingSessionIds.size > 1
          ? undefined
          : (pendingSessionId ?? this.currentSessionId ?? undefined);
      // Neither a requested stop nor a worker finishing its turn is a failure.
      const expectedExit =
        err instanceof ProcessExitError &&
        (err.isRequestedStop ||
          (err.exitCode === 0 && this.completedTurnObserved));
      if (expectedExit) {
        this.logger.info('[DroidClient] Process exited as expected', {
          sessionId,
          exitCode: err.exitCode,
          signal: err.signal,
        });
      } else {
        this.logger.exception(err, 'Transport error', {
          sessionId,
        });
      }
      this.transportError = err;
      this.rejectAllPending(err);
      if (this.listenerCount(DroidClientEvent.ERROR) > 0) {
        this.emit(DroidClientEvent.ERROR, err);
      }
      this.emit(
        DroidClientEvent.SESSION_NOTIFICATION,
        DroidClient.createNotificationEvent(
          DroidClient.createErrorNotification(err)
        )
      );
    });
  }

  get sessionId(): string | null {
    return this.currentSessionId;
  }

  get isConnected(): boolean {
    return this.transport.isConnected;
  }

  private requireMcpOAuthOptOutSupport(): void {
    if (
      isProtocolVersionAtLeast(
        this.peerProtocolVersion,
        MCP_OAUTH_OPT_OUT_PROTOCOL_VERSION
      )
    ) {
      return;
    }

    throw new ProtocolError(
      `MCP OAuth opt-out requires Droid protocol version ${MCP_OAUTH_OPT_OUT_PROTOCOL_VERSION} or newer. The connected Droid reported an older or unknown protocol version and cannot disable OAuth for MCP servers.`,
      {
        value: {
          localFactoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          minimumFactoryProtocolVersion: MCP_OAUTH_OPT_OUT_PROTOCOL_VERSION,
          peerFactoryProtocolVersion: this.peerProtocolVersion,
        },
      }
    );
  }

  private validateMcpServersProtocolSupport(
    mcpServers: InitializeSessionRequestParams['mcpServers']
  ): void {
    if (
      mcpServers?.some((server) => 'oauth' in server && server.oauth === false)
    ) {
      this.requireMcpOAuthOptOutSupport();
    }
  }

  async initializeSession(
    params: InitializeSessionRequestParams
  ): Promise<InitializeSessionResponse> {
    const request: InitializeSessionRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.INITIALIZE_SESSION,
      params,
    };

    // Use extended timeout for session initialization since it involves
    // spawning CLI process, loading modules, and setting up services
    const rawResponse = await this.sendRequest(
      request,
      this.sessionInitTimeout,
      params.sessionId
    );
    const response = InitializeSessionResponseSchema.parse(rawResponse);
    this.peerProtocolVersion = response.factoryProtocolVersion;
    if (response.error) {
      throw new ProtocolError('Initialize session request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    this.validateMcpServersProtocolSupport(params.mcpServers);
    // This is needed to satisfy type checker
    const result = InitializeSessionResultSchema.parse(response.result);
    this.currentSessionId = result.sessionId;
    return response;
  }

  async loadSession(
    params: LoadSessionRequestParams
  ): Promise<LoadSessionResponse> {
    const request: LoadSessionRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LOAD_SESSION,
      params,
    };

    // Use extended timeout for session load since it may involve CLI startup
    const rawResponse = await this.sendRequest(
      request,
      this.sessionInitTimeout,
      params.sessionId
    );
    // handleResponse already validates with method-specific schema
    const response = LoadSessionResponseSchema.parse(rawResponse);
    this.peerProtocolVersion = response.factoryProtocolVersion;
    if (response.error) {
      // Check if this is a session not found error
      const isSessionNotFound =
        response.error.code === JsonRpcErrorCode.ENTITY_NOT_FOUND;

      if (isSessionNotFound) {
        throw new SessionNotFoundError(params.sessionId, {
          requestId: request.id,
          code: response.error.code,
          message: response.error.message,
          data: response.error.data,
        });
      }

      throw new ProtocolError('Load session request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    this.validateMcpServersProtocolSupport(params.mcpServers);
    this.currentSessionId = params.sessionId;
    return response;
  }

  async addUserMessage(
    params: AddUserMessageParams,
    requestId?: string
  ): Promise<AddUserMessageResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }
    this.completedTurnObserved = false;

    const request: AddUserMessageRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: requestId ?? uuidv4(),
      method: DroidServerMethod.ADD_USER_MESSAGE,
      params: {
        ...params,
        queuePlacement: params.queuePlacement ?? QueuePlacement.EndOfTurn,
      },
    };

    const rawResponse = await this.sendRequest(request);
    // handleResponse already validates with method-specific schema
    const response = AddUserMessageResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Add user message request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  /**
   * Persists user-only messages without starting an agent turn.
   *
   * Use for daemon-owned activity that belongs in session history but was not
   * produced by the agent, such as commands run while a session starts.
   */
  async appendMessages(
    params: AppendMessagesParams,
    requestId?: string
  ): Promise<AppendMessagesResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: AppendMessagesRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: requestId ?? uuidv4(),
      method: DroidServerMethod.APPEND_MESSAGES,
      params,
    };

    const rawResponse = await this.sendRequest(request);
    const response = AppendMessagesResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Append messages request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  async resolveQueuedUserMessage(
    params: ResolveQueuedUserMessageParams
  ): Promise<ResolveQueuedUserMessageResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ResolveQueuedUserMessageRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.RESOLVE_QUEUED_USER_MESSAGE,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ResolveQueuedUserMessageResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Resolve queued user message request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  async interruptSession(
    params: InterruptSessionParams = {}
  ): Promise<InterruptSessionResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: InterruptSessionRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.INTERRUPT_SESSION,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    // handleResponse already validates with method-specific schema
    const response = InterruptSessionResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Interrupt session request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  async closeSession(
    params: CloseSessionParams = {}
  ): Promise<CloseSessionResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: CloseSessionRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.CLOSE_SESSION,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = CloseSessionResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Close session request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  async killWorkerSession(
    params: KillWorkerSessionParams
  ): Promise<KillWorkerSessionResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: KillWorkerSessionRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.KILL_WORKER_SESSION,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    // handleResponse already validates with method-specific schema
    const response = KillWorkerSessionResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Kill worker session request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  async updateSessionSettings(
    params: UpdateSessionSettingsRequestParams,
    requestId?: string
  ): Promise<UpdateSessionSettingsResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: UpdateSessionSettingsRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: requestId ?? uuidv4(),
      method: DroidServerMethod.UPDATE_SESSION_SETTINGS,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const responseParsed =
      UpdateSessionSettingsResponseSchema.safeParse(rawResponse);
    if (!responseParsed.success) {
      throw new ProtocolError(
        'Invalid update session settings response format',
        {
          requestId: request.id,
          code: JsonRpcErrorCode.PARSE_ERROR,
          message: responseParsed.error.message,
          data: rawResponse,
        }
      );
    }
    const response = responseParsed.data;
    if (response.error) {
      throw new ProtocolError('Update session settings request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  async changeWorkingDirectory(
    params: ChangeWorkingDirectoryParams
  ): Promise<ChangeWorkingDirectoryResponse> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ChangeWorkingDirectoryRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.CHANGE_WORKING_DIRECTORY,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ChangeWorkingDirectoryResponseSchema.parse(rawResponse);
    if (response.error) {
      throw new ProtocolError('Change working directory request failed', {
        requestId: request.id,
        code: response.error.code,
        message: response.error.message,
        data: response.error.data,
      });
    }
    return response;
  }

  async toggleMcpServer(params: {
    serverName: string;
    enabled: boolean;
    settingsLevel: McpSettingsLevel;
  }): Promise<z.infer<typeof ToggleMcpServerResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ToggleMcpServerRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.TOGGLE_MCP_SERVER,
      params: {
        serverName: params.serverName,
        enabled: params.enabled,
        settingsLevel: params.settingsLevel,
      },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ToggleMcpServerResponseSchema.parse(rawResponse);
    return response;
  }

  async authenticateMcpServer(params: {
    serverName: string;
  }): Promise<z.infer<typeof AuthenticateMcpServerResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: AuthenticateMcpServerRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.AUTHENTICATE_MCP_SERVER,
      params: {
        serverName: params.serverName,
      },
    };

    // Use extended timeout: OAuth requires user interaction (browser login)
    const rawResponse = await this.sendRequest(request, MCP_AUTH_TIMEOUT);
    const response = AuthenticateMcpServerResponseSchema.parse(rawResponse);
    return response;
  }

  async cancelMcpAuth(params: {
    serverName: string;
  }): Promise<z.infer<typeof CancelMcpAuthResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: CancelMcpAuthRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.CANCEL_MCP_AUTH,
      params: {
        serverName: params.serverName,
      },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = CancelMcpAuthResponseSchema.parse(rawResponse);
    return response;
  }

  async clearMcpAuth(params: {
    serverName: string;
  }): Promise<z.infer<typeof ClearMcpAuthResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ClearMcpAuthRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.CLEAR_MCP_AUTH,
      params: {
        serverName: params.serverName,
      },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ClearMcpAuthResponseSchema.parse(rawResponse);
    return response;
  }

  async addMcpServer(
    params: AddMcpServerRequest['params']
  ): Promise<z.infer<typeof AddMcpServerResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }
    if (params.oauth === false) {
      this.requireMcpOAuthOptOutSupport();
    }

    const request: AddMcpServerRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.ADD_MCP_SERVER,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = AddMcpServerResponseSchema.parse(rawResponse);
    return response;
  }

  async removeMcpServer(params: {
    serverName: string;
    settingsLevel: McpSettingsLevel;
  }): Promise<z.infer<typeof RemoveMcpServerResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: RemoveMcpServerRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.REMOVE_MCP_SERVER,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = RemoveMcpServerResponseSchema.parse(rawResponse);
    return response;
  }

  async listModels(
    params: ListModelsOptions = {}
  ): Promise<z.infer<typeof ListModelsResponseSchema>> {
    const request: ListModelsRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LIST_MODELS,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    return ListModelsResponseSchema.parse(rawResponse);
  }

  async listMcpRegistry(): Promise<
    z.infer<typeof ListMcpRegistryResponseSchema>
  > {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ListMcpRegistryRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LIST_MCP_REGISTRY,
      params: {},
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ListMcpRegistryResponseSchema.parse(rawResponse);
    return response;
  }

  async refreshConnectorToolCatalog(
    params: RefreshConnectorToolCatalogRequest['params'] = {}
  ): Promise<z.infer<typeof RefreshConnectorToolCatalogResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }
    const request: RefreshConnectorToolCatalogRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request',
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.REFRESH_CONNECTOR_TOOL_CATALOG,
      params,
    };
    const response = await this.sendRequest(request, this.requestTimeout);
    return RefreshConnectorToolCatalogResponseSchema.parse(response);
  }

  async listMcpTools(): Promise<z.infer<typeof ListMcpToolsResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ListMcpToolsRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LIST_MCP_TOOLS,
      params: {},
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ListMcpToolsResponseSchema.parse(rawResponse);
    return response;
  }

  async listTools(
    params: ListToolsRequestParams = {}
  ): Promise<ListToolsResponse> {
    const schemasRequested = params.includeSchemas === true;
    const request: ListToolsRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LIST_TOOLS,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ListToolsResponseSchema.parse(rawResponse);
    if (!schemasRequested || !('result' in response)) {
      return response;
    }

    const strictResult = ListToolsResultWithSchemasSchema.safeParse(
      response.result
    );
    if (strictResult.success) {
      return response;
    }

    const result = ListToolsResultSchema.parse(response.result);
    const missingSchemaIds: string[] = [];
    for (const tool of result.tools) {
      if (tool.schemas === undefined) {
        missingSchemaIds.push(tool.llmId);
      }
    }
    if (missingSchemaIds.length > 0) {
      throw new ProtocolError(
        'The installed Droid version did not return requested schemas for ' +
          `tool IDs: ${missingSchemaIds.join(', ')}. Update Droid and try again.`
      );
    }

    throw strictResult.error;
  }

  async listMcpServers(): Promise<
    z.infer<typeof ListMcpServersResponseSchema>
  > {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ListMcpServersRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LIST_MCP_SERVERS,
      params: {},
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ListMcpServersResponseSchema.parse(rawResponse);
    return response;
  }

  async toggleMcpTool(
    serverName: string,
    toolName: string,
    enabled: boolean
  ): Promise<z.infer<typeof ToggleMcpToolResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ToggleMcpToolRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.TOGGLE_MCP_TOOL,
      params: { serverName, toolName, enabled },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ToggleMcpToolResponseSchema.parse(rawResponse);
    return response;
  }

  async submitMcpAuthCode(
    params: z.infer<typeof SubmitMcpAuthCodeRequestParamsSchema>
  ): Promise<z.infer<typeof SubmitMcpAuthCodeResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: SubmitMcpAuthCodeRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.SUBMIT_MCP_AUTH_CODE,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = SubmitMcpAuthCodeResponseSchema.parse(rawResponse);
    return response;
  }

  async submitMcpAuthError(
    params: z.infer<typeof SubmitMcpAuthErrorRequestParamsSchema>
  ): Promise<z.infer<typeof SubmitMcpAuthErrorResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: SubmitMcpAuthErrorRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.SUBMIT_MCP_AUTH_ERROR,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = SubmitMcpAuthErrorResponseSchema.parse(rawResponse);
    return response;
  }

  async listSkills(
    params: ListSkillsRequest['params'] = {}
  ): Promise<z.infer<typeof ListSkillsResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ListSkillsRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LIST_SKILLS,
      params,
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ListSkillsResponseSchema.parse(rawResponse);
    return response;
  }

  async setSkillDisabled(
    skillName: string,
    disabled: boolean,
    settingsLevel?: SetSkillDisabledRequest['params']['settingsLevel']
  ): Promise<z.infer<typeof SetSkillDisabledResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: SetSkillDisabledRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.SET_SKILL_DISABLED,
      params: { skillName, disabled, settingsLevel },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    return SetSkillDisabledResponseSchema.parse(rawResponse);
  }

  async listCommands(): Promise<z.infer<typeof ListCommandsResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: ListCommandsRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.LIST_COMMANDS,
      params: {},
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = ListCommandsResponseSchema.parse(rawResponse);
    return response;
  }

  async getContextStats(): Promise<
    z.infer<typeof GetContextStatsResponseSchema>
  > {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: GetContextStatsRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.GET_CONTEXT_STATS,
      params: {},
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = GetContextStatsResponseSchema.parse(rawResponse);
    return response;
  }

  async getContextBreakdown(): Promise<
    z.infer<typeof GetContextBreakdownResponseSchema>
  > {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: GetContextBreakdownRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.GET_CONTEXT_BREAKDOWN,
      params: {},
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = GetContextBreakdownResponseSchema.parse(rawResponse);
    return response;
  }

  async killBackgroundProcess(
    processId: string
  ): Promise<z.infer<typeof KillBackgroundProcessResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: KillBackgroundProcessRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.KILL_BACKGROUND_PROCESS,
      params: { processId },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    return KillBackgroundProcessResponseSchema.parse(rawResponse);
  }

  async submitBugReport(
    userComment: string,
    clientLogs?: string,
    source?: SubmitBugReportRequest['params']['source'],
    tuiLogs?: string
  ): Promise<z.infer<typeof SubmitBugReportResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request: SubmitBugReportRequest = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.SUBMIT_BUG_REPORT,
      params: { userComment, clientLogs, source, tuiLogs },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    const response = SubmitBugReportResponseSchema.parse(rawResponse);
    return response;
  }

  async getRewindInfo(
    params: {
      messageId: string;
    },
    timeout: number = this.requestTimeout
  ): Promise<z.infer<typeof GetRewindInfoResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.GET_REWIND_INFO as const,
      params: {
        sessionId: this.currentSessionId,
        messageId: params.messageId,
      },
    };

    const rawResponse = await this.sendRequest(request, timeout);
    return GetRewindInfoResponseSchema.parse(rawResponse);
  }

  async executeRewind(params: {
    messageId: string;
    filesToRestore: Array<{
      filePath: string;
      contentHash: string;
      size: number;
    }>;
    filesToDelete: Array<{ filePath: string }>;
    forkTitle: string;
  }): Promise<z.infer<typeof ExecuteRewindResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.EXECUTE_REWIND as const,
      params: {
        sessionId: this.currentSessionId,
        messageId: params.messageId,
        filesToRestore: params.filesToRestore,
        filesToDelete: params.filesToDelete,
        forkTitle: params.forkTitle,
      },
    };

    const rawResponse = await this.sendRequest(
      request,
      this.requestTimeout * 2
    );
    return ExecuteRewindResponseSchema.parse(rawResponse);
  }

  async compactSession(params: {
    customInstructions?: string;
    mode?: 'handoff';
  }): Promise<z.infer<typeof CompactSessionResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.COMPACT_SESSION as const,
      params: {
        customInstructions: params.customInstructions,
        mode: params.mode,
      },
    };

    const rawResponse = await this.sendRequest(request, COMPACTION_TIMEOUT);
    return CompactSessionResponseSchema.parse(rawResponse);
  }

  async forkSession(
    params?: z.infer<typeof ForkSessionRequestParamsSchema>
  ): Promise<z.infer<typeof ForkSessionResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      method: DroidServerMethod.FORK_SESSION as const,
      params: params ?? {},
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    return ForkSessionResponseSchema.parse(rawResponse);
  }

  async renameSession(
    params: RenameSessionRequestParams,
    requestId?: string
  ): Promise<z.infer<typeof RenameSessionResponseSchema>> {
    if (!this.currentSessionId) {
      throw new SessionError(
        'No active session. Call initializeSession or loadSession first.'
      );
    }

    const request = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'request' as const,
      jsonrpc: JSONRPC_VERSION,
      id: requestId ?? uuidv4(),
      method: DroidServerMethod.RENAME_SESSION as const,
      params: {
        title: params.title,
      },
    };

    const rawResponse = await this.sendRequest(request, this.requestTimeout);
    return RenameSessionResponseSchema.parse(rawResponse);
  }

  async warmupCache(): Promise<z.infer<typeof WarmupCacheResponseSchema>> {
    const response = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      type: 'response' as const,
      jsonrpc: JSONRPC_VERSION,
      id: uuidv4(),
      result: {},
    };

    return WarmupCacheResponseSchema.parse(response);
  }

  onNotification(
    callback: (notification: Record<string, unknown>) => void,
    filter?: { type?: string }
  ): () => void {
    const handler = (notification: SessionNotificationEvent): void => {
      if (
        filter?.type !== undefined &&
        filter.type !== notification.params.notification.type
      ) {
        return;
      }
      try {
        callback(notification);
      } catch {
        // Consumer callbacks must not interrupt protocol handling.
      }
    };
    this.on(DroidClientEvent.SESSION_NOTIFICATION, handler);
    return () => this.off(DroidClientEvent.SESSION_NOTIFICATION, handler);
  }

  onError(callback: (error: Error) => void): () => void {
    const handler = (error: Error): void => {
      try {
        callback(error);
      } catch {
        // Consumer callbacks must not interrupt protocol handling.
      }
    };
    this.on(DroidClientEvent.ERROR, handler);
    if (this.transportError) {
      handler(this.transportError);
    }
    return () => this.off(DroidClientEvent.ERROR, handler);
  }

  setPermissionHandler(
    handler: (
      event: RequestPermissionEvent
    ) => Promise<PermissionHandlerResult> | PermissionHandlerResult
  ): void {
    this.permissionHandlers.set(
      'default',
      async (event) => await handler(event)
    );
  }

  clearPermissionHandler(): void {
    this.permissionHandlers.delete('default');
  }

  setAskUserHandler(
    handler: (event: AskUserEvent) => Promise<AskUserResult> | AskUserResult
  ): void {
    this.askUserHandlers.set('default', async (event) => await handler(event));
  }

  clearAskUserHandler(): void {
    this.askUserHandlers.delete('default');
  }

  setPickOptionsHandler(
    handler: (
      event: PickOptionsEvent
    ) => Promise<PickOptionsResult> | PickOptionsResult
  ): void {
    this.pickOptionsHandlers.set(
      'default',
      async (event) => await handler(event)
    );
  }

  clearPickOptionsHandler(): void {
    this.pickOptionsHandlers.delete('default');
  }

  async close(options?: { closeTransportFirst?: boolean }): Promise<void> {
    // Typed so callers can detect a transport-level cancellation by class
    // rather than by message text.
    const closeError = new ConnectionError(
      'Droid client closed: pending requests cancelled'
    );
    // A daemon restart preserves outstanding prompts for replay. Close the
    // worker's wire before rejecting its callbacks so a synthetic permission
    // cancellation cannot be delivered and written into the transcript.
    if (options?.closeTransportFirst) {
      try {
        await this.transport.close();
      } finally {
        this.rejectAllPending(closeError);
        this.permissionHandlers.clear();
        this.askUserHandlers.clear();
        this.removeAllListeners();
      }
      return;
    }
    this.rejectAllPending(closeError);
    this.permissionHandlers.clear();
    this.askUserHandlers.clear();
    this.pickOptionsHandlers.clear();
    this.removeAllListeners();
    await this.transport.close();
  }

  private rejectAllPending(error: Error): void {
    this.pendingRequests.forEach(({ timeoutId, reject }, requestId) => {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
      reject(error);
      this.notifyRequestSettled(requestId);
    });
    this.pendingRequests.clear();

    this.pendingPermissionRequests.forEach(({ reject }) => {
      reject(error);
    });
    this.pendingPermissionRequests.clear();

    this.pendingAskUserRequests.forEach(({ reject }) => {
      reject(error);
    });
    this.pendingAskUserRequests.clear();

    this.pendingPickOptionsRequests.forEach(({ reject }) => {
      reject(error);
    });
    this.pendingPickOptionsRequests.clear();
  }

  private settleRequest(requestId: string): void {
    this.pendingRequests.delete(requestId);
    this.notifyRequestSettled(requestId);
  }

  private notifyRequestSettled(requestId: string): void {
    try {
      this.onRequestSettled?.(requestId);
    } catch {
      // Routing cleanup must not affect request completion.
    }
  }

  private async sendRequest(
    request: ClientRequest,
    timeout?: number,
    sessionId?: string
  ): Promise<JsonRpcBaseResponse> {
    if (this.transportError) {
      throw this.transportError;
    }

    // Build metadata before registering the request so a failing supplier or
    // tracing adapter cannot leave an unsent request pending until timeout.
    const requestAttribution = this.getRequestAttribution?.();
    const _meta: TraceContextMeta = {
      ...(requestAttribution && { requestAttribution }),
    };
    this.tracing.injectContext(_meta, this.tracing.getCurrentContext());
    const requestWithMeta: JsonRpcBaseRequest =
      _meta.traceparent || _meta.requestAttribution
        ? { ...request, _meta }
        : request;

    // Set up a promise that will be resolved when the response arrives
    const responsePromise: Promise<JsonRpcBaseResponse> = new Promise(
      (resolve, reject) => {
        // Set up timeout for the request (if specified)
        const timeoutId = timeout
          ? setTimeout(() => {
              this.settleRequest(request.id);
              reject(
                new TimeoutError('Send request timed out', {
                  requestId: request.id,
                  method: request.method,
                  timeout,
                })
              );
            }, timeout)
          : undefined;

        // Store promise handlers for when response arrives via handleMessage()
        this.pendingRequests.set(request.id, {
          method: request.method,
          resolve,
          reject,
          timeoutId,
          sessionId,
        });
      }
    );

    // close(), transport failure, or timeout can reject this deferred while
    // send() is still blocked. Observe it now to avoid a process-level unhandled
    // rejection; returning the original promise below still rejects the caller.
    void responsePromise.catch(() => {});

    // Send the request to the transport
    try {
      this.logger.info('[DroidClient] [daemon -> droid] sending request', {
        requestId: request.id,
        method: request.method,
      });
      await this.transport.send(requestWithMeta);
    } catch (error) {
      // The deferred is the single source of truth for this request's
      // outcome. If close() or the request timeout rejected it mid-write,
      // the entry is gone and the caller observes that rejection.
      const pending = this.pendingRequests.get(request.id);
      if (pending) {
        if (pending.timeoutId) {
          clearTimeout(pending.timeoutId);
        }
        this.settleRequest(request.id);
        pending.reject(
          new ProtocolError('[daemon -> droid] Failed to send request', {
            requestId: request.id,
            cause: error,
          })
        );
      }
    }

    // Wait for response to arrive via handleMessage() → handleResponse()
    return responsePromise;
  }

  private async handleMessage(message: JsonRpcMessage): Promise<void> {
    try {
      if (message.type === 'response') {
        this.handleResponse(message);
      } else {
        await this.handleEvent(message);
      }
    } catch {
      // A downstream throw is logged and dropped; never
      // synthesize a user-visible ERROR notification here.
      this.logger.warn('[DroidClient] Failed to handle message');
    }
  }

  private handleResponse(response: unknown): void {
    try {
      // Extract the ID first to look up the request method
      const responseId = getResponseId(response);

      // Only process if we have an ID (error responses may have null ID)
      if (responseId !== null && responseId !== undefined) {
        const pending = this.pendingRequests.get(responseId);

        if (pending) {
          // Use method-specific schema for faster, more accurate validation
          let validatedResponse: JsonRpcBaseResponse;

          switch (pending.method) {
            case DroidServerMethod.INITIALIZE_SESSION:
              validatedResponse =
                InitializeSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.LOAD_SESSION:
              validatedResponse = LoadSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.ADD_USER_MESSAGE:
              validatedResponse = AddUserMessageResponseSchema.parse(response);
              break;
            case DroidServerMethod.APPEND_MESSAGES:
              validatedResponse = AppendMessagesResponseSchema.parse(response);
              break;
            case DroidServerMethod.RESOLVE_QUEUED_USER_MESSAGE:
              validatedResponse =
                ResolveQueuedUserMessageResponseSchema.parse(response);
              break;
            case DroidServerMethod.INTERRUPT_SESSION:
              validatedResponse =
                InterruptSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.CLOSE_SESSION:
              validatedResponse = CloseSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.UPDATE_SESSION_SETTINGS:
              validatedResponse =
                UpdateSessionSettingsResponseSchema.parse(response);
              break;
            case DroidServerMethod.CHANGE_WORKING_DIRECTORY:
              validatedResponse =
                ChangeWorkingDirectoryResponseSchema.parse(response);
              break;
            case DroidServerMethod.TOGGLE_MCP_SERVER:
              validatedResponse = ToggleMcpServerResponseSchema.parse(response);
              break;
            case DroidServerMethod.AUTHENTICATE_MCP_SERVER:
              validatedResponse =
                AuthenticateMcpServerResponseSchema.parse(response);
              break;
            case DroidServerMethod.CANCEL_MCP_AUTH:
              validatedResponse = CancelMcpAuthResponseSchema.parse(response);
              break;
            case DroidServerMethod.CLEAR_MCP_AUTH:
              validatedResponse = ClearMcpAuthResponseSchema.parse(response);
              break;
            case DroidServerMethod.ADD_MCP_SERVER:
              validatedResponse = AddMcpServerResponseSchema.parse(response);
              break;
            case DroidServerMethod.REMOVE_MCP_SERVER:
              validatedResponse = RemoveMcpServerResponseSchema.parse(response);
              break;
            case DroidServerMethod.LIST_MODELS:
              validatedResponse = ListModelsResponseSchema.parse(response);
              break;
            case DroidServerMethod.LIST_MCP_REGISTRY:
              validatedResponse = ListMcpRegistryResponseSchema.parse(response);
              break;
            case DroidServerMethod.LIST_MCP_TOOLS:
              validatedResponse = ListMcpToolsResponseSchema.parse(response);
              break;
            case DroidServerMethod.LIST_TOOLS:
              validatedResponse = ListToolsResponseSchema.parse(response);
              break;
            case DroidServerMethod.REFRESH_CONNECTOR_TOOL_CATALOG:
              validatedResponse =
                RefreshConnectorToolCatalogResponseSchema.parse(response);
              break;
            case DroidServerMethod.TOGGLE_MCP_TOOL:
              validatedResponse = ToggleMcpToolResponseSchema.parse(response);
              break;
            case DroidServerMethod.SUBMIT_MCP_AUTH_CODE:
              validatedResponse =
                SubmitMcpAuthCodeResponseSchema.parse(response);
              break;
            case DroidServerMethod.SUBMIT_MCP_AUTH_ERROR:
              validatedResponse =
                SubmitMcpAuthErrorResponseSchema.parse(response);
              break;
            case DroidServerMethod.KILL_WORKER_SESSION:
              validatedResponse =
                KillWorkerSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.LIST_SKILLS:
              validatedResponse = ListSkillsResponseSchema.parse(response);
              break;
            case DroidServerMethod.SET_SKILL_DISABLED:
              validatedResponse =
                SetSkillDisabledResponseSchema.parse(response);
              break;
            case DroidServerMethod.LIST_COMMANDS:
              validatedResponse = ListCommandsResponseSchema.parse(response);
              break;
            case DroidServerMethod.SUBMIT_BUG_REPORT:
              validatedResponse = SubmitBugReportResponseSchema.parse(response);
              break;
            case DroidServerMethod.LIST_MCP_SERVERS:
              validatedResponse = ListMcpServersResponseSchema.parse(response);
              break;
            case DroidServerMethod.GET_REWIND_INFO:
              validatedResponse = GetRewindInfoResponseSchema.parse(response);
              break;
            case DroidServerMethod.EXECUTE_REWIND:
              validatedResponse = ExecuteRewindResponseSchema.parse(response);
              break;
            case DroidServerMethod.COMPACT_SESSION:
              validatedResponse = CompactSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.FORK_SESSION:
              validatedResponse = ForkSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.RENAME_SESSION:
              validatedResponse = RenameSessionResponseSchema.parse(response);
              break;
            case DroidServerMethod.GET_CONTEXT_STATS:
              validatedResponse = GetContextStatsResponseSchema.parse(response);
              break;
            case DroidServerMethod.GET_CONTEXT_BREAKDOWN:
              validatedResponse =
                GetContextBreakdownResponseSchema.parse(response);
              break;
            case DroidServerMethod.WARMUP_CACHE:
              validatedResponse = WarmupCacheResponseSchema.parse(response);
              break;
            case DroidServerMethod.KILL_BACKGROUND_PROCESS:
              validatedResponse =
                KillBackgroundProcessResponseSchema.parse(response);
              break;
            default: {
              // Exhaustiveness check - TypeScript will error if we missed a method
              const exhaustiveCheck: never = pending.method;
              throw new DroidClientError(
                'Unsupported method in response handler',
                {
                  method: exhaustiveCheck,
                }
              );
            }
          }

          if (pending.timeoutId) {
            clearTimeout(pending.timeoutId);
          }
          this.settleRequest(responseId);
          pending.resolve(validatedResponse);
        } else {
          // Response for a request that isn't pending (could be timed out or never sent)
          // Use generic schema as we don't know the method
          const validatedResponse = JsonRpcBaseResponseSchema.parse(response);
          this.logger.info(
            '[DroidClient] Received response for request not in pending map',
            {
              requestId: validatedResponse.id ?? undefined,
            }
          );
        }
      }
    } catch (error) {
      // A response failed validation or handling. Rather than crashing
      // the pending request with an out-of-band ProtocolError or
      // surfacing a user-visible ERROR notification, synthesize a
      // structurally valid JsonRpcBaseResponseFailure and route it
      // through the normal resolve path so callers see a well-formed
      // failure response (their `if (response.error)` branch will fire).
      //
      // Distinguish failure classes:
      //   - ZodError      → PARSE_ERROR  (schema/shape violation)
      //   - anything else → INTERNAL_ERROR (coding bug, unexpected throw)
      const responseId = getResponseId(response);
      const pending =
        responseId !== null && responseId !== undefined
          ? this.pendingRequests.get(responseId)
          : undefined;
      const zodIssues =
        error instanceof z.ZodError
          ? error.issues.map((issue) => ({
              path: issue.path,
              code: issue.code,
              message: issue.message,
            }))
          : undefined;
      this.logger.exception(error, 'Invalid response format', {
        method: pending?.method,
        requestId: responseId ?? undefined,
        zodIssues,
      });
      const err = error instanceof Error ? error : new Error(String(error));
      const code =
        error instanceof z.ZodError
          ? JsonRpcErrorCode.PARSE_ERROR
          : JsonRpcErrorCode.INTERNAL_ERROR;
      const message =
        code === JsonRpcErrorCode.PARSE_ERROR
          ? 'Invalid response format'
          : 'Internal error while handling response';

      if (responseId === null || responseId === undefined) {
        // Nothing we can correlate this to; log and drop.
        return;
      }

      if (!pending) {
        // Response for a request that isn't pending (timed out, etc.);
        // log and drop, no user-visible error.
        this.logger.info(
          '[DroidClient] Dropping unhandleable response with no pending request',
          {
            requestId: responseId,
            code,
            message: err.message,
          }
        );
        return;
      }

      if (pending.timeoutId) {
        clearTimeout(pending.timeoutId);
      }
      this.settleRequest(responseId);

      const syntheticFailure: JsonRpcBaseResponseFailure = {
        jsonrpc: JSONRPC_VERSION,
        type: 'response',
        factoryApiVersion: LEGACY_FACTORY_API_VERSION,
        factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
        id: responseId,
        error: {
          code,
          message,
          data: err.message,
        },
      };
      pending.resolve(syntheticFailure);
    }
  }

  private async handleEvent(event: unknown): Promise<void> {
    try {
      const validatedEvent = CliRequestOrNotificationSchema.parse(event);

      if (validatedEvent.method === DroidClientMethod.SESSION_NOTIFICATION) {
        const notification = validatedEvent.params.notification;
        if (
          notification.type === SessionNotificationType.AGENT_TURN_COMPLETED
        ) {
          this.completedTurnObserved = true;
        } else if (
          notification.type ===
            SessionNotificationType.DROID_WORKING_STATE_CHANGED &&
          notification.newState !== DroidWorkingState.Idle
        ) {
          this.completedTurnObserved = false;
        }
        this.emit(DroidClientEvent.SESSION_NOTIFICATION, validatedEvent);
      } else if (
        validatedEvent.method === DroidClientMethod.REQUEST_PERMISSION
      ) {
        await this.handlePermissionRequest(validatedEvent);
      } else if (validatedEvent.method === DroidClientMethod.ASK_USER) {
        await this.handleAskUserRequest(validatedEvent);
      } else if (validatedEvent.method === DroidClientMethod.PICK_OPTIONS) {
        await this.handlePickOptionsRequest(validatedEvent);
      }
    } catch (error) {
      this.logDroppedEventParseError(error, event);

      // If the malformed event was a request (CLI waiting on a reply),
      // respond with a well-formed JSON-RPC failure so the peer's pending
      // promise resolves instead of hanging until timeout.
      await this.replyWithParseFailureIfRequest(error, event);
    }
  }

  /**
   * When an incoming CLI->client request fails to parse, send back a
   * structurally valid JsonRpcBaseResponseFailure so the peer's pending
   * request doesn't hang. No-ops for notifications (no id to reply on)
   * or events we can't correlate.
   */
  private async replyWithParseFailureIfRequest(
    error: unknown,
    event: unknown
  ): Promise<void> {
    const type = DroidClient.getNestedString(event, ['type']);
    const id = DroidClient.getNestedString(event, ['id']);
    if (type !== 'request' || !id) {
      return;
    }

    const err = error instanceof Error ? error : new Error(String(error));
    const code =
      error instanceof z.ZodError
        ? JsonRpcErrorCode.INVALID_REQUEST
        : JsonRpcErrorCode.INTERNAL_ERROR;
    const message =
      code === JsonRpcErrorCode.INVALID_REQUEST
        ? 'Invalid request format'
        : 'Internal error while handling request';

    const errorResponse: JsonRpcBaseResponseFailure = {
      jsonrpc: JSONRPC_VERSION,
      type: 'response',
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id,
      error: {
        code,
        message,
        data: err.message,
      },
    };

    try {
      await this.transport.send(errorResponse);
    } catch (sendError) {
      // Best-effort: if the transport itself is broken we can't tell the
      // peer anyway. Log and continue — do not surface a user-visible
      // ERROR notification.
      this.logger.exception(
        sendError,
        'Failed to send parse-failure response back to peer'
      );
    }
  }

  /**
   * Invariant: parsing failures for incoming events (notifications or
   * server-initiated requests) must NEVER surface as user-visible ERROR
   * notifications. Version skew, unknown inner enum values, missing
   * fields, or malformed shapes all degrade to a log-and-drop so the
   * session continues quietly instead of flashing a synthetic error on
   * every
   */
  private logDroppedEventParseError(error: unknown, event: unknown): void {
    const { protocolVersionMismatch } = inspectJsonRpcEnvelope(event);
    const method = DroidClient.getNestedString(event, ['method']);
    const notificationType = DroidClient.getNestedString(event, [
      'params',
      'notification',
      'type',
    ]);
    const sessionId =
      this.currentSessionId ??
      DroidClient.getNestedString(event, ['params', 'sessionId']);

    const meta = {
      value: {
        method: method ?? undefined,
        notificationType: notificationType ?? undefined,
        protocolVersionMismatch: protocolVersionMismatch ?? undefined,
        sessionId: sessionId ?? undefined,
      },
    };

    // Version skew (the peer advertises a newer protocol) is expected;
    // log at info level. Everything else is a real schema violation and
    // is still logged but at a higher severity for observability.
    if (protocolVersionMismatch) {
      this.logger.info(
        '[DroidClient] Dropping unsupported event from newer peer',
        meta
      );
    } else {
      this.logger.warn('[DroidClient] Dropping malformed event', {
        ...meta,
        cause: error,
      });
    }
  }

  private async handlePermissionRequest(
    event: RequestPermissionEvent
  ): Promise<void> {
    if (this.pendingPermissionRequests.has(event.id)) {
      this.logger.info(
        '[DroidClient] Ignoring duplicate pending permission request',
        {
          requestId: event.id,
        }
      );
      return;
    }

    this.logger.info('[DroidClient] Handling permission request', {
      requestId: event.id,
      count: event.params.toolUses.length,
    });

    this.emit(DroidClientEvent.REQUEST_PERMISSION, event);

    let result: z.infer<typeof RequestPermissionResultSchema> = {
      selectedOption: ToolConfirmationOutcome.Cancel,
    };
    const handler = this.permissionHandlers.get('default');
    if (handler) {
      try {
        this.logger.info(
          '[DroidClient] Waiting for permission handler to resolve',
          {
            requestId: event.id,
          }
        );

        // Wrap handler call to track and allow cancellation on close
        const handlerPromise = new Promise<PermissionHandlerResult>(
          (resolve, reject) => {
            this.pendingPermissionRequests.set(event.id, { reject });
            handler(event)
              .then(resolve)
              .catch(reject)
              .finally(() => {
                this.pendingPermissionRequests.delete(event.id);
              });
          }
        );

        const handlerResult = await handlerPromise;
        if (
          typeof handlerResult === 'string' &&
          handlerResult === ToolConfirmationOutcome.ProceedEdit
        ) {
          throw new DroidClientError(
            'Permission handler returned proceed_edit without editedSpecContent'
          );
        }

        const parsedHandlerResult = RequestPermissionResultSchema.safeParse(
          typeof handlerResult === 'string'
            ? { selectedOption: handlerResult }
            : handlerResult
        );

        if (parsedHandlerResult.success) {
          result = parsedHandlerResult.data;
        } else {
          throw new DroidClientError(
            'Permission handler returned invalid result',
            {
              cause: parsedHandlerResult.error,
            }
          );
        }

        if (
          !event.params.options.some(
            (option) => option.value === result.selectedOption
          )
        ) {
          throw new DroidClientError(
            `Permission handler selected unavailable option: ${result.selectedOption}`
          );
        }

        this.logger.info('[DroidClient] Permission handler resolved', {
          requestId: event.id,
          result: result.selectedOption,
        });
      } catch (error) {
        this.logger.exception(
          error,
          'Failed to handle permission request (processing)'
        );
        const err = error instanceof Error ? error : new Error(String(error));
        this.emit(
          DroidClientEvent.SESSION_NOTIFICATION,
          DroidClient.createNotificationEvent(
            DroidClient.createErrorNotification(err)
          )
        );

        // Delete in case the top level promise was rejected before the finally bloc runs
        this.pendingPermissionRequests.delete(event.id);

        const cancelResponse: RequestPermissionResponse = {
          type: 'response',
          jsonrpc: JSONRPC_VERSION,
          factoryApiVersion: LEGACY_FACTORY_API_VERSION,
          factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          id: event.id,
          result: {
            selectedOption: ToolConfirmationOutcome.Cancel,
          },
        };

        try {
          await this.transport.send(cancelResponse);
        } catch (sendError) {
          this.logger.exception(
            sendError,
            'Failed to handle permission request (send cancellation)'
          );
          const sendErr =
            sendError instanceof Error
              ? sendError
              : new Error(String(sendError));
          this.emit(
            DroidClientEvent.SESSION_NOTIFICATION,
            DroidClient.createNotificationEvent(
              DroidClient.createErrorNotification(sendErr)
            )
          );
        }
        return;
      }
    }

    const response: RequestPermissionResponse = {
      type: 'response' as const,
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: event.id,
      result,
    };

    this.logger.info('[DroidClient] Sending permission response back to CLI', {
      requestId: event.id,
      result: String(result.selectedOption),
    });
    await this.transport.send(response);
  }

  private async handleAskUserRequest(event: AskUserEvent): Promise<void> {
    this.logger.info('[DroidClient] Handling ask-user request', {
      requestId: event.id,
      toolCallId: event.params.toolCallId,
      count: event.params.questions.length,
    });

    this.emit(DroidClientEvent.ASK_USER, event);
    let result: AskUserResult = { cancelled: true, answers: [] };
    const handler = this.askUserHandlers.get('default');
    if (handler) {
      try {
        this.logger.info(
          '[DroidClient] Waiting for ask-user handler to resolve',
          {
            requestId: event.id,
          }
        );

        const handlerPromise = new Promise<AskUserResult>((resolve, reject) => {
          this.pendingAskUserRequests.set(event.id, { reject });
          handler(event)
            .then(resolve)
            .catch(reject)
            .finally(() => {
              this.pendingAskUserRequests.delete(event.id);
            });
        });

        const parsedResult = AskUserResultSchema.safeParse(
          await handlerPromise
        );
        if (!parsedResult.success) {
          throw new DroidClientError(
            'AskUser handler returned invalid result',
            {
              cause: parsedResult.error,
            }
          );
        }
        result = parsedResult.data;

        this.logger.info('[DroidClient] Ask-user handler resolved', {
          requestId: event.id,
          cancelled: result.cancelled ?? false,
          count: result.answers.length,
        });
      } catch (error) {
        this.logger.exception(error, 'Failed to handle ask-user request');
        const err = error instanceof Error ? error : new Error(String(error));
        this.emit(
          DroidClientEvent.SESSION_NOTIFICATION,
          DroidClient.createNotificationEvent(
            DroidClient.createErrorNotification(err)
          )
        );

        // Delete in case the top level promise was rejected before the finally block runs
        this.pendingAskUserRequests.delete(event.id);

        const cancelResponse: AskUserResponse = {
          jsonrpc: JSONRPC_VERSION,
          factoryApiVersion: LEGACY_FACTORY_API_VERSION,
          factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          type: 'response',
          id: event.id,
          result: {
            cancelled: true,
            answers: [],
          },
        };

        try {
          await this.transport.send(cancelResponse);
        } catch (sendError) {
          this.logger.exception(
            sendError,
            'Failed to send ask-user cancellation'
          );
        }
        return;
      }
    }

    const response: AskUserResponse = {
      type: 'response' as const,
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: event.id,
      result,
    };

    this.logger.info('[DroidClient] Sending ask-user response back to CLI', {
      requestId: event.id,
      cancelled: result.cancelled ?? false,
    });

    await this.transport.send(response);
  }

  /**
   * Same shape as the ask-user round trip: the handler (a UI) resolves with
   * the user's selection, and any failure or missing handler answers the CLI
   * with a cancellation so its tool call never hangs. A handler that rejects
   * with {@link PickOptionsUnavailableError} is relayed as that JSON-RPC
   * error instead, which the CLI does not read as the user's cancel.
   */
  private async handlePickOptionsRequest(
    event: PickOptionsEvent
  ): Promise<void> {
    this.logger.info('[DroidClient] Handling pick-options request', {
      requestId: event.id,
      toolCallId: event.params.toolCallId,
      count: event.params.rows.length,
    });

    this.emit(DroidClientEvent.PICK_OPTIONS, event);
    let result: PickOptionsResult = { cancelled: true, selectedIds: [] };
    const handler = this.pickOptionsHandlers.get('default');
    if (handler) {
      try {
        const handlerPromise = new Promise<PickOptionsResult>(
          (resolve, reject) => {
            this.pendingPickOptionsRequests.set(event.id, { reject });
            handler(event)
              .then(resolve)
              .catch(reject)
              .finally(() => {
                this.pendingPickOptionsRequests.delete(event.id);
              });
          }
        );

        const parsedResult = PickOptionsResultSchema.safeParse(
          await handlerPromise
        );
        if (!parsedResult.success) {
          throw new DroidClientError(
            'PickOptions handler returned invalid result',
            { cause: parsedResult.error }
          );
        }
        result = parsedResult.data;
      } catch (error) {
        this.pendingPickOptionsRequests.delete(event.id);
        if (error instanceof PickOptionsUnavailableError) {
          this.logger.info('[DroidClient] Pick-options request unavailable', {
            requestId: event.id,
            code: error.rpcError.code,
          });
          const failure: JsonRpcBaseResponseFailure = {
            jsonrpc: JSONRPC_VERSION,
            factoryApiVersion: LEGACY_FACTORY_API_VERSION,
            factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
            type: 'response',
            id: event.id,
            error: error.rpcError,
          };
          try {
            await this.transport.send(failure);
          } catch (sendError) {
            this.logger.exception(
              sendError,
              'Failed to send pick-options failure'
            );
          }
          return;
        }
        this.logger.exception(error, 'Failed to handle pick-options request');
        const err = error instanceof Error ? error : new Error(String(error));
        this.emit(
          DroidClientEvent.SESSION_NOTIFICATION,
          DroidClient.createNotificationEvent(
            DroidClient.createErrorNotification(err)
          )
        );

        const cancelResponse: PickOptionsResponse = {
          jsonrpc: JSONRPC_VERSION,
          factoryApiVersion: LEGACY_FACTORY_API_VERSION,
          factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          type: 'response',
          id: event.id,
          result: { cancelled: true, selectedIds: [] },
        };
        try {
          await this.transport.send(cancelResponse);
        } catch (sendError) {
          this.logger.exception(
            sendError,
            'Failed to send pick-options cancellation'
          );
        }
        return;
      }
    }

    const response: PickOptionsResponse = {
      type: 'response' as const,
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: event.id,
      result,
    };
    await this.transport.send(response);
  }

  private static getErrorType(error: Error): DroidErrorType {
    switch (error.constructor) {
      case ConnectionError:
        return DroidErrorType.CONNECTION_ERROR;
      case ProtocolError:
        return DroidErrorType.PROTOCOL_ERROR;
      case SessionError:
        return DroidErrorType.SESSION_ERROR;
      case TimeoutError:
        return DroidErrorType.TIMEOUT_ERROR;
      case ProcessExitError:
        return DroidErrorType.PROCESS_EXIT_ERROR;
      case DroidClientError:
        return DroidErrorType.DROID_CLIENT_ERROR;
      default:
        return DroidErrorType.ERROR;
    }
  }

  private static createErrorNotification(error: Error): SessionNotification {
    return {
      type: SessionNotificationType.ERROR,
      message: error.message,
      errorType: DroidClient.getErrorType(error),
      timestamp: new Date().toISOString(),
      ...(error instanceof ProcessExitError && error.exitCode !== undefined
        ? { exitCode: error.exitCode }
        : {}),
      error: {
        name: error.name,
        message: error.message,
      },
    };
  }

  private static getNestedString(
    value: unknown,
    path: string[]
  ): string | null {
    let current: unknown = value;

    for (const key of path) {
      if (!DroidClient.isRecord(current)) {
        return null;
      }

      current = current[key];
    }

    return typeof current === 'string' ? current : null;
  }

  private static isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
  }

  /**
   * Create a full SessionNotificationEvent for locally-generated notifications.
   * Used when the SDK needs to emit error notifications that weren't received from the CLI.
   */
  private static createNotificationEvent(
    notification: SessionNotification
  ): SessionNotificationEvent {
    return {
      jsonrpc: JSONRPC_VERSION,
      type: 'notification' as const,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      method: DroidClientMethod.SESSION_NOTIFICATION,
      params: { notification },
    };
  }
}
