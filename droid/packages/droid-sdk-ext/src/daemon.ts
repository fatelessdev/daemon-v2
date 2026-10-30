import { v4 as uuidv4 } from 'uuid';

import {
  DaemonSessionController,
  DroidEvent,
  MultiSessionStateManager,
  toError,
} from '@factory/daemon-sdk';
import {
  DEFAULT_CONNECTION_CONFIG,
  MACHINE_TYPE_CONFIG,
} from '@factory/daemon-sdk/session';
import {
  LOCAL_MACHINE_ID,
  MachineType,
  type DaemonListAvailableSessionsRequestParams,
  type DaemonListAvailableSessionsResult,
  type DaemonExecuteRewindRequest,
  type DaemonForkSessionRequestParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  SessionNotificationType,
  ToolConfirmationOutcome,
  type CompactSessionResult,
  type ExecuteRewindResult,
  type ForkSessionResult,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  SessionOrigin,
  SessionPlatform,
} from '@factory/droid-sdk-core/protocol/session/sources/enums';
import { ClientType } from '@factory/droid-sdk-core/protocol/shared';

import { SDK_CLIENT_METADATA } from './constants.js';
import {
  createDaemonResources,
  createSessionOperationsResource,
  toSessionSummary,
} from './daemon-resource-adapters.js';
import {
  type DaemonResources,
  type GetSessionMessagesOptions,
  type SessionMessage,
  type SessionOperationsResource,
} from './daemon-resources.js';
import {
  resolveAskUserHandler,
  resolvePermissionHandler,
  type ClientAskUserHandler,
  type ClientPermissionHandler,
  type HandlerOptions,
} from './handlers.js';
import {
  SessionNotificationPayloadSchema,
  InitializeSessionRequestParamsSchema,
  LoadSessionRequestParamsSchema,
  type SessionNotificationPayload,
  type SessionSettings,
} from './schemas/sdk-local.js';
import { mergeSessionSettings, withSdkTag } from './utils.js';
import {
  streamFromClient,
  type DroidStreamEvent,
  type DroidStreamMessage,
  type MessageBridge,
  type MessageOptions,
  type StreamableClient,
} from './stream.js';

import type { SessionSummary } from './schemas/session-metadata.js';
import type {
  FactoryDroidEvents,
  PendingAskUserRequest,
  PendingPermission,
} from '@factory/daemon-sdk';
import type { z } from 'zod';
import { ConcurrentStreamError, ConnectionError } from './exec-core/errors.js';

export interface DaemonAuth {
  apiKey: string;
}

export interface ConnectToDaemonOptions extends HandlerOptions {
  url: string;
  auth: DaemonAuth;
  onAuthenticationError?: (error: Error) => void;
  onError?: (error: Error) => void;
}

const PublicCreateSessionParamsSchema =
  InitializeSessionRequestParamsSchema.pick({
    autoRejectPermissionRequests: true,
    autonomyLevel: true,
    blockOnMcpLoad: true,
    cwd: true,
    disableBuiltinSkills: true,
    disabledToolIds: true,
    interactionMode: true,
    mcpServers: true,
    modelId: true,
    privacyLevel: true,
    reasoningEffort: true,
    specModeModelId: true,
    specModeReasoningEffort: true,
    structuredOutputFormat: true,
    systemPrompt: true,
    tags: true,
    title: true,
    worktree: true,
    worktreeDir: true,
  });

type PublicCreateSessionParams = z.infer<
  typeof PublicCreateSessionParamsSchema
>;

export type CreateDaemonSessionOptions = PublicCreateSessionParams & {
  sessionId?: string;
  permissionHandler?: ClientPermissionHandler;
  askUserHandler?: ClientAskUserHandler;
};

const PublicResumeSessionParamsSchema = LoadSessionRequestParamsSchema.pick({
  autoRejectPermissionRequests: true,
  disableBuiltinSkills: true,
  disabledToolIds: true,
  mcpServers: true,
  messageLimit: true,
  structuredOutputFormat: true,
});

type PublicResumeSessionParams = z.infer<
  typeof PublicResumeSessionParamsSchema
>;

export type ResumeDaemonSessionOptions = PublicResumeSessionParams & {
  permissionHandler?: ClientPermissionHandler;
  askUserHandler?: ClientAskUserHandler;
};

type AvailableSession = DaemonListAvailableSessionsResult['sessions'][number];

export interface DaemonSessionSummary extends SessionSummary {
  hostId?: AvailableSession['hostId'];
  repoRoot?: string;
  archivedTime?: Date;
  parentSessionId?: string;
  parentToolUseId?: string;
  tags?: AvailableSession['tags'];
  mission?: AvailableSession['mission'];
  /** Artifacts the session created through integrations (PRs, issues, pages). */
  artifacts?: AvailableSession['artifacts'];
  getMessages(options?: GetSessionMessagesOptions): Promise<SessionMessage[]>;
}

export type ListDaemonSessionsOptions = Omit<
  DaemonListAvailableSessionsRequestParams,
  'limit'
> & {
  limit?: number;
};

export interface SessionsResource extends SessionOperationsResource {
  list(options?: ListDaemonSessionsOptions): Promise<DaemonSessionSummary[]>;
  create(options: CreateDaemonSessionOptions): Promise<ConnectedDroidSession>;
  resume(
    sessionId: string,
    options?: ResumeDaemonSessionOptions
  ): Promise<ConnectedDroidSession>;
}

export interface ConnectedDroid extends DaemonResources {
  readonly sessions: SessionsResource;
  disconnect(): void;
}

interface SessionHandlers {
  permissionHandler?: ClientPermissionHandler;
  askUserHandler?: ClientAskUserHandler;
  onError?: (error: Error) => void;
}

function createSdkSessionAttribution(sessionId: string) {
  return {
    sessionOriginHint: SessionOrigin.Sdk,
    sessionSource: {
      platform: SessionPlatform.Api,
      delegationSessionId: sessionId,
    },
  } as const;
}

export type ForkSessionOptions = Omit<
  DaemonForkSessionRequestParams,
  'sessionId'
>;
export type RewindSessionParams = Omit<
  DaemonExecuteRewindRequest['params'],
  'sessionId'
>;
export type RewindSessionResult = ExecuteRewindResult;

export interface ConnectedDroidSession {
  readonly id: string;
  readonly settings: Readonly<SessionSettings>;
  readonly cwd: string | undefined;
  stream(
    prompt: string,
    options?: MessageOptions & { includePartialMessages?: false }
  ): AsyncGenerator<DroidStreamMessage, void, undefined>;
  stream(
    prompt: string,
    options: MessageOptions & { includePartialMessages: true }
  ): AsyncGenerator<DroidStreamEvent, void, undefined>;
  interrupt(): Promise<void>;
  rename(title: string): Promise<void>;
  compact(customInstructions?: string): Promise<CompactSessionResult>;
  handoff(customInstructions?: string): Promise<CompactSessionResult>;
  fork(options?: ForkSessionOptions): Promise<ForkSessionResult>;
  rewind(params: RewindSessionParams): Promise<RewindSessionResult>;
  /** Stop receiving events. The session keeps running in the daemon. */
  detach(): Promise<void>;
  /** End the session in the daemon, then detach. */
  close(): Promise<void>;
}

async function cancelPermissionRequest(
  controller: DaemonSessionController,
  sessionId: string,
  requestId: string,
  onError?: (error: Error) => void
): Promise<void> {
  try {
    await controller.respondToPermission({
      permissionId: requestId,
      sessionId,
      selectedOption: ToolConfirmationOutcome.Cancel,
    });
  } catch (error) {
    onError?.(toError(error));
  }
}

async function cancelAskUserRequest(
  controller: DaemonSessionController,
  sessionId: string,
  requestId: string,
  onError?: (error: Error) => void
): Promise<void> {
  try {
    await controller.respondToAskUser({
      requestId,
      sessionId,
      result: { cancelled: true, answers: [] },
    });
  } catch (error) {
    onError?.(toError(error));
  }
}

type DaemonHandleStatus = 'attached' | 'replacing' | 'detached';

class ConnectedDroidSessionImpl implements ConnectedDroidSession {
  private readonly activeBridges = new Set<MessageBridge>();
  private status: DaemonHandleStatus = 'attached';
  private settingsSnapshot: SessionSettings | undefined;
  private cwdSnapshot: string | undefined;
  private pendingSettingsPatch: Record<string, unknown> | undefined;
  private pendingCwd: string | undefined;

  /** @internal */
  constructor(
    private readonly controller: DaemonSessionController,
    readonly id: string,
    private readonly handlers: SessionHandlers,
    private readonly onDetach: (sessionId: string) => void
  ) {}

  get settings(): Readonly<SessionSettings> {
    if (!this.settingsSnapshot) {
      throw new ConnectionError('Session metadata is not initialized.');
    }
    return this.settingsSnapshot;
  }

  get cwd(): string | undefined {
    return this.cwdSnapshot;
  }

  stream(
    prompt: string,
    options?: MessageOptions & { includePartialMessages?: false }
  ): AsyncGenerator<DroidStreamMessage, void, undefined>;

  stream(
    prompt: string,
    options: MessageOptions & { includePartialMessages: true }
  ): AsyncGenerator<DroidStreamEvent, void, undefined>;

  async *stream(
    prompt: string,
    options?: MessageOptions
  ): AsyncGenerator<DroidStreamEvent, void, undefined> {
    this.ensureAttached();
    yield* streamFromClient(
      this.createStreamableClient(),
      this.id,
      this.activeBridges,
      prompt,
      options
    );
  }

  async interrupt(): Promise<void> {
    this.ensureAttached();
    await this.controller.interruptSession(this.id);
  }

  async rename(title: string): Promise<void> {
    this.ensureAttached();
    await this.controller.renameSession(this.id, title);
  }

  async compact(customInstructions?: string): Promise<CompactSessionResult> {
    this.ensureAttached();
    return this.controller.compactSession(this.id, customInstructions);
  }

  async handoff(customInstructions?: string): Promise<CompactSessionResult> {
    return this.runReplacement(() =>
      this.controller.compactSession(this.id, customInstructions, 'handoff')
    );
  }

  async fork(options?: ForkSessionOptions): Promise<ForkSessionResult> {
    return this.runReplacement(() =>
      this.controller.forkSession(this.id, options)
    );
  }

  async rewind(params: RewindSessionParams): Promise<RewindSessionResult> {
    return this.runReplacement(() =>
      this.controller.executeRewind(this.id, params)
    );
  }

  async detach(): Promise<void> {
    if (this.status === 'detached') return;
    this.status = 'detached';
    this.releaseHandleResources();
    this.onDetach(this.id);
  }

  /** @internal */
  setMetadata(settings: SessionSettings, cwd: string | undefined): void {
    this.settingsSnapshot = this.pendingSettingsPatch
      ? mergeSessionSettings(settings, this.pendingSettingsPatch)
      : settings;
    this.cwdSnapshot = this.pendingCwd ?? cwd;
    this.pendingSettingsPatch = undefined;
    this.pendingCwd = undefined;
  }

  /** @internal */
  handleMetadataNotification(notification: unknown): void {
    const parsed = SessionNotificationPayloadSchema.safeParse(notification);
    if (!parsed.success) return;
    if (!this.settingsSnapshot) {
      this.bufferMetadataNotification(parsed.data);
      return;
    }
    this.applyMetadataNotification(parsed.data);
  }
  private releaseBridges(): void {
    for (const bridge of this.activeBridges) {
      bridge.signalDone();
      bridge.release();
    }
  }

  private releaseHandleResources(): void {
    this.pendingSettingsPatch = undefined;
    this.pendingCwd = undefined;
    this.releaseBridges();
  }

  private bufferMetadataNotification(
    notification: SessionNotificationPayload
  ): void {
    if (notification.type === SessionNotificationType.SETTINGS_UPDATED) {
      const patch = { ...this.pendingSettingsPatch };
      for (const [key, value] of Object.entries(notification.settings)) {
        if (value !== undefined) patch[key] = value;
      }
      this.pendingSettingsPatch = patch;
    } else if (
      notification.type ===
      SessionNotificationType.SESSION_WORKING_DIRECTORY_CHANGED
    ) {
      this.pendingCwd = notification.cwd;
    }
  }

  private applyMetadataNotification(
    notification: SessionNotificationPayload
  ): void {
    if (notification.type === SessionNotificationType.SETTINGS_UPDATED) {
      if (!this.settingsSnapshot) return;
      this.settingsSnapshot = mergeSessionSettings(
        this.settingsSnapshot,
        notification.settings
      );
    } else if (
      notification.type ===
      SessionNotificationType.SESSION_WORKING_DIRECTORY_CHANGED
    ) {
      this.cwdSnapshot = notification.cwd;
    }
  }

  async close(): Promise<void> {
    this.ensureAttached();
    await this.controller.closeSession(this.id);
    await this.detach();
  }

  /** @internal */
  disconnect(): void {
    if (this.status === 'detached') return;
    this.signalError(new Error('Droid connection disconnected'));
    void this.detach();
  }

  // The daemon exempts permission and ask-user requests from its pending-request
  // timeouts, on the assumption that a client always answers eventually. So
  // every path out of these two methods has to send something back, including
  // the one where the caller configured no handler at all.
  private async cancelPermission(requestId: string): Promise<void> {
    await cancelPermissionRequest(
      this.controller,
      this.id,
      requestId,
      (error) => this.reportError(error)
    );
  }

  private async cancelAskUser(requestId: string): Promise<void> {
    await cancelAskUserRequest(this.controller, this.id, requestId, (error) =>
      this.reportError(error)
    );
  }

  /** @internal */
  async respondToPermission(permission: PendingPermission): Promise<void> {
    const response = await resolvePermissionHandler(
      this.handlers.permissionHandler,
      {
        toolUses: permission.toolUses,
        options: permission.options,
        associatedSessionIds: permission.associatedSessionIds,
      },
      (error) => this.handlers.onError?.(toError(error))
    );
    if (!response) {
      await this.cancelPermission(permission.requestId);
      return;
    }

    try {
      await this.controller.respondToPermission({
        permissionId: permission.requestId,
        sessionId: this.id,
        ...response,
      });
    } catch (error) {
      this.handlers.onError?.(toError(error));
      await this.cancelPermission(permission.requestId);
    }
  }

  /** @internal */
  async respondToAskUser(request: PendingAskUserRequest): Promise<void> {
    const result = await resolveAskUserHandler(
      this.handlers.askUserHandler,
      {
        toolCallId: request.toolCallId,
        questions: request.questions,
      },
      (error) => this.handlers.onError?.(toError(error))
    );
    if (!result) {
      await this.cancelAskUser(request.requestId);
      return;
    }

    try {
      await this.controller.respondToAskUser({
        requestId: request.requestId,
        sessionId: this.id,
        result,
      });
    } catch (error) {
      this.handlers.onError?.(toError(error));
      await this.cancelAskUser(request.requestId);
    }
  }

  private createStreamableClient(): StreamableClient {
    return {
      onNotification: (handler) => {
        const listener: FactoryDroidEvents['sessionNotification'] = ({
          sessionId,
          notification,
        }) => {
          if (sessionId !== this.id) return;
          const parsed =
            SessionNotificationPayloadSchema.safeParse(notification);
          if (parsed.success) handler(parsed.data);
        };
        this.controller.on(DroidEvent.SessionNotification, listener);
        return () =>
          this.controller.off(DroidEvent.SessionNotification, listener);
      },
      onError: (handler) => {
        this.controller.on('error', handler);
        return () => this.controller.off('error', handler);
      },
      addUserMessage: (params) =>
        this.controller.addUserMessage(this.id, {
          ...params,
          userMessageSource: SessionOrigin.Sdk,
        }),
      interruptSession: () => this.controller.interruptSession(this.id),
    };
  }

  private signalError(error: Error): void {
    for (const bridge of this.activeBridges) bridge.signalError(error);
  }

  private reportError(error: Error): void {
    this.signalError(error);
    this.handlers.onError?.(error);
  }

  private async runReplacement<T>(operation: () => Promise<T>): Promise<T> {
    this.ensureAttached();
    if (this.activeBridges.size > 0) {
      throw new ConcurrentStreamError(this.id);
    }
    this.status = 'replacing';

    try {
      return await operation();
    } finally {
      if (this.status === 'replacing') this.status = 'attached';
    }
  }

  private ensureAttached(): void {
    if (this.status !== 'attached') {
      throw new ConnectionError(
        this.status === 'replacing'
          ? 'Session replacement is already in progress.'
          : 'Session handle is detached.'
      );
    }
  }
}

interface SessionsResourceImpl extends SessionOperationsResource {}

function bindSessionMessages(
  getMessages: SessionOperationsResource['getMessages'],
  sessionId: string
): DaemonSessionSummary['getMessages'] {
  return (options) => getMessages(sessionId, options);
}

function toDaemonSessionSummary(
  session: AvailableSession,
  getMessages: DaemonSessionSummary['getMessages']
): DaemonSessionSummary {
  const { archivedAt, ...summary } = session;
  const result: DaemonSessionSummary = {
    ...toSessionSummary(summary),
    archivedTime: archivedAt === undefined ? undefined : new Date(archivedAt),
    getMessages,
  };
  Object.defineProperty(result, 'getMessages', {
    enumerable: false,
  });
  return result;
}

class SessionsResourceImpl implements SessionsResource {
  constructor(
    private readonly controller: DaemonSessionController,
    private readonly apiKey: string,
    private readonly defaultHandlers: SessionHandlers,
    private readonly registerSession: (
      session: ConnectedDroidSessionImpl
    ) => ConnectedDroidSessionImpl,
    private readonly unregisterSession: (sessionId: string) => void,
    private readonly ensureConnected: () => void
  ) {
    Object.assign(
      this,
      createSessionOperationsResource(controller, ensureConnected)
    );
  }

  async list(
    options: ListDaemonSessionsOptions = {}
  ): Promise<DaemonSessionSummary[]> {
    this.ensureConnected();
    const result = await this.controller.listAvailableSessions({
      ...options,
      limit: options.limit ?? 20,
    });
    return result.sessions.map((session) =>
      toDaemonSessionSummary(
        session,
        bindSessionMessages(this.getMessages, session.sessionId)
      )
    );
  }

  async create(
    options: CreateDaemonSessionOptions
  ): Promise<ConnectedDroidSession> {
    this.ensureConnected();
    const {
      permissionHandler,
      askUserHandler,
      sessionId = uuidv4(),
      tags,
      ...sessionOptions
    } = options;
    const publicSessionOptions =
      PublicCreateSessionParamsSchema.parse(sessionOptions);
    if (!this.apiKey) throw new Error('No API key available');

    const session = this.createHandle(sessionId, {
      permissionHandler,
      askUserHandler,
    });
    const sessionStateManager = this.controller.getSessionStateManager();
    const hadSessionState =
      sessionStateManager.getSessionManager(sessionId) !== null;
    let registeredSessionState = false;
    try {
      sessionStateManager.markSessionLoading(sessionId, LOCAL_MACHINE_ID);
      registeredSessionState = true;
      const result = await this.controller.initializeSession({
        ...publicSessionOptions,
        sessionId,
        machineId: LOCAL_MACHINE_ID,
        token: this.apiKey,
        tags: withSdkTag(tags),
        ...createSdkSessionAttribution(sessionId),
      });
      session.setMetadata(
        result.settings,
        result.worktree?.path ?? publicSessionOptions.cwd
      );
      return session;
    } catch (error) {
      try {
        if (registeredSessionState && !hadSessionState) {
          sessionStateManager.removeSession(sessionId);
        }
      } finally {
        await session.detach();
      }
      throw error;
    }
  }

  async resume(
    sessionId: string,
    options: ResumeDaemonSessionOptions = {}
  ): Promise<ConnectedDroidSession> {
    this.ensureConnected();
    const { permissionHandler, askUserHandler, ...loadOptions } = options;
    const publicLoadOptions =
      PublicResumeSessionParamsSchema.parse(loadOptions);
    const session = this.createHandle(sessionId, {
      permissionHandler,
      askUserHandler,
    });
    try {
      const result = await this.controller.loadSession({
        ...publicLoadOptions,
        sessionId,
        ...createSdkSessionAttribution(sessionId),
      });
      session.setMetadata(result.settings, result.cwd);
      return session;
    } catch (error) {
      await session.detach();
      throw error;
    }
  }

  private createHandle(
    sessionId: string,
    handlers: SessionHandlers
  ): ConnectedDroidSessionImpl {
    const session = new ConnectedDroidSessionImpl(
      this.controller,
      sessionId,
      {
        permissionHandler:
          handlers.permissionHandler ?? this.defaultHandlers.permissionHandler,
        askUserHandler:
          handlers.askUserHandler ?? this.defaultHandlers.askUserHandler,
        onError: this.defaultHandlers.onError,
      },
      this.unregisterSession
    );
    return this.registerSession(session);
  }
}

interface ConnectedDroidImpl extends DaemonResources {}
class ConnectedDroidImpl implements ConnectedDroid {
  readonly sessions: SessionsResource;

  private readonly sessionHandles = new Map<
    string,
    ConnectedDroidSessionImpl
  >();

  private disconnected = false;

  private readonly errorHandler: ((error: Error) => void) | undefined;

  private readonly permissionHandler = (permission: PendingPermission) => {
    const session = this.getPermissionSession(permission);
    if (session) {
      void session.respondToPermission(permission);
      return;
    }
    void cancelPermissionRequest(
      this.controller,
      permission.sessionId,
      permission.requestId,
      this.errorHandler
    );
  };

  private readonly askUserHandler = (request: PendingAskUserRequest) => {
    const session = this.sessionHandles.get(request.sessionId);
    if (session) {
      void session.respondToAskUser(request);
      return;
    }
    void cancelAskUserRequest(
      this.controller,
      request.sessionId,
      request.requestId,
      this.errorHandler
    );
  };

  private readonly sessionNotificationHandler: FactoryDroidEvents['sessionNotification'] =
    ({ sessionId, notification }) => {
      this.sessionHandles
        .get(sessionId)
        ?.handleMetadataNotification(notification);
    };

  constructor(
    private readonly controller: DaemonSessionController,
    apiKey: string,
    handlers: SessionHandlers
  ) {
    this.sessions = new SessionsResourceImpl(
      controller,
      apiKey,
      handlers,
      (session) => {
        if (this.sessionHandles.has(session.id)) {
          throw new Error(
            `Session ${session.id} already has an attached handle`
          );
        }
        this.sessionHandles.set(session.id, session);
        return session;
      },
      (sessionId) => this.sessionHandles.delete(sessionId),
      () => this.ensureConnected()
    );
    Object.assign(
      this,
      createDaemonResources(controller, () => this.ensureConnected())
    );
    this.errorHandler = handlers.onError;
    controller.on(DroidEvent.PermissionRequested, this.permissionHandler);
    controller.on(DroidEvent.AskUserRequested, this.askUserHandler);
    controller.on(
      DroidEvent.SessionNotification,
      this.sessionNotificationHandler
    );
    if (this.errorHandler) controller.on('error', this.errorHandler);
  }

  disconnect(): void {
    if (this.disconnected) return;
    this.disconnected = true;
    this.controller.off(DroidEvent.PermissionRequested, this.permissionHandler);
    this.controller.off(DroidEvent.AskUserRequested, this.askUserHandler);
    this.controller.off(
      DroidEvent.SessionNotification,
      this.sessionNotificationHandler
    );
    if (this.errorHandler) this.controller.off('error', this.errorHandler);
    for (const session of this.sessionHandles.values()) session.disconnect();
    this.sessionHandles.clear();
    const sessionStateManager = this.controller.getSessionStateManager();
    this.controller.destroy();
    sessionStateManager.clear();
  }

  private ensureConnected(): void {
    if (this.disconnected) {
      throw new Error('Droid connection is disconnected');
    }
  }

  private getPermissionSession(
    permission: PendingPermission
  ): ConnectedDroidSessionImpl | undefined {
    const owner = this.sessionHandles.get(permission.sessionId);
    if (owner) return owner;
    for (const sessionId of permission.associatedSessionIds) {
      const associated = this.sessionHandles.get(sessionId);
      if (associated) return associated;
    }
    return undefined;
  }
}

/** @internal */
function createConnectedDroid(
  controller: DaemonSessionController,
  apiKey: string,
  handlers: SessionHandlers = {}
): ConnectedDroid {
  return new ConnectedDroidImpl(controller, apiKey, handlers);
}

export async function connectToDaemon(
  options: ConnectToDaemonOptions
): Promise<ConnectedDroid> {
  const getCredential = () => Promise.resolve({ apiKey: options.auth.apiKey });
  const connectionConfig = {
    ...DEFAULT_CONNECTION_CONFIG,
    ...MACHINE_TYPE_CONFIG[MachineType.Local],
  };
  const controller = new DaemonSessionController({
    sessionStateManager: new MultiSessionStateManager(),
    config: {
      machineId: LOCAL_MACHINE_ID,
      machineType: MachineType.Local,
      url: options.url,
      clientType: ClientType.SDK,
      sdk: SDK_CLIENT_METADATA,
      getCredential,
      onAuthenticationError: options.onAuthenticationError,
      connectionTimeoutMs: connectionConfig.connectionTimeoutMs,
      requestTimeout: connectionConfig.requestTimeoutMs,
      maxPollAttempts: connectionConfig.maxPollAttempts,
      maxReconnectAttempts: connectionConfig.maxReconnectAttempts,
      reconnectInterval: connectionConfig.reconnectInitialDelayMs,
      maxReconnectDelay: connectionConfig.reconnectMaxDelayMs,
      reconnectBackoffFactor: connectionConfig.reconnectBackoffFactor,
      supportsTerminalRestoreOnLoad: false,
    },
  });

  try {
    await controller.attemptInitialConnection();
    return createConnectedDroid(controller, options.auth.apiKey, options);
  } catch (error) {
    controller.destroy();
    throw error;
  }
}
