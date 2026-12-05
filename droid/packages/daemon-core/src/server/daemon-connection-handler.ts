import { randomUUID } from 'crypto';

import { errors as joseErrors } from 'jose';
import { z } from 'zod';

import { ClientType, Platform } from '@factory/common/shared';
import {
  type DaemonBroadcastMessage,
  DaemonAuthenticateRequest,
  DaemonAuthenticateRequestSchema,
  DaemonAuthenticateResult,
  DaemonConnectionMethod,
  DaemonConnectionEvent,
  DaemonConnectionStatusNotificationParams,
  DaemonLogoutRequestSchema,
  MachineType,
  DAEMON_AUTHENTICATE_PIPELINE_METHODS,
  DEFLATE_RAW_ENCODING,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  FACTORY_PROTOCOL_VERSION,
  LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION,
} from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import {
  ClientRequestAttributionSchema,
  DIRECT_DAEMON_REQUEST_SURFACE,
  JsonRpcBaseResponseSuccess,
  JsonRpcBaseResponseFailure,
  JsonRpcErrorCode,
  JsonRpcProtocolVersionMismatchErrorData,
  BaseResponseSuccess,
  BaseResponseFailure,
  type ClientRequestAttribution,
  type JsonRpcMessage,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  logException,
  logInfo,
  logWarn,
  runWithAttribution,
} from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { OtelTracing, SpanName, SpanAttribute } from '@factory/logging/tracing';
import {
  getCustomerPremOrigin,
  getFreshCredentialSnapshot,
  TokenSourceType,
} from '@factory/runtime/auth';
import {
  FeatureFlagsRefreshState,
  fetchFeatureFlags,
  getFeatureFlagsRefreshState,
  retryFailedFeatureFlagsRefresh,
  waitForFeatureFlagsRefresh,
} from '@factory/runtime/feature-flags';
import { releaseTripleOf } from '@factory/utils/daemon';
import { inspectJsonRpcEnvelope } from '@factory/utils/protocol';

import { isRemoteDesktopSupported } from '../desktop/remote-desktop';
import {
  DaemonAuthVerificationUnavailableError,
  DaemonIdentityMismatchError,
} from './auth/errors';
import {
  getSharedSessionScope,
  isBroadcastVisibleToConnection,
  isSharedSessionViewer,
} from './auth/shared-session';
import {
  authenticateUser,
  resolveSharedSessionScope,
  verifyActAsGrantOrUnavailable,
} from './auth/utils';
import { parseEnvelope } from './envelope-helpers';

import type { DroidRegistry } from '../droid/droid-registry';
import type { AuthedDaemonConnection } from './authed-daemon-connection';
import type { DroidRequestHandler } from './handlers/droid-request-handler';
import type { RequestDispatcher } from './request-dispatcher';
import type {
  AuthGateConnection,
  AuthGateError,
  BroadcastRecipientFilter,
  ConnectionCleanupHook,
  CreateAuthedDaemonConnectionParams,
  DaemonActAsReverifyFn,
  DaemonConnectionHandlerConfig,
  DaemonUser,
  IAuthedDaemonConnection,
  UnauthedDaemonConnection,
} from './types';
import type { DroidClient } from '@factory/droid-sdk';
import type { RuntimeAuthConfig } from '@factory/runtime/auth';

const AuthenticateRequestContextSchema = z
  .object({
    id: z.string().nullable().optional().catch(undefined),
    _meta: z
      .object({
        traceparent: z.string().optional(),
        tracestate: z.string().optional(),
      })
      .optional()
      .catch(undefined),
    params: z
      .object({
        connectionId: z.string().optional(),
        metadata: z
          .object({
            tracing: z
              .object({
                connectAttemptId: z.string().optional(),
                connectAttemptTrigger: z.string().optional(),
              })
              .optional(),
          })
          .optional(),
      })
      .optional()
      .catch(undefined),
  })
  .passthrough();

/**
 * Replaces a feature-flag fallback with a fresh answer once a client has
 * authenticated, which is when a stored credential that was unusable (and so
 * could not fetch flags) has typically been renewed by a new sign-in. The
 * fallback would otherwise stay in force until the retry cooldown passes. The
 * fallback keeps serving while the retry runs: clearing it first would hand
 * synchronous readers (such as Task admission limits) defaults meanwhile.
 * Flags that came from the server are left alone: every connection
 * authenticates, and an unconditional refetch per connection is wasted work.
 */
async function refreshFallbackFeatureFlags(): Promise<void> {
  await waitForFeatureFlagsRefresh();
  if (getFeatureFlagsRefreshState() !== FeatureFlagsRefreshState.Failed) {
    return;
  }
  retryFailedFeatureFlagsRefresh();
  await fetchFeatureFlags();
  await waitForFeatureFlagsRefresh();
}

/** What daemon-initiated work the daemon's own identity is asked for. */
type HeadlessDispatchSubject =
  | { type: 'automation'; automationId: string }
  | { type: 'cron'; sessionId: string }
  | { type: 'disk_reclaim' };

export class DaemonConnectionHandler {
  private readonly authenticatedConnections = new WeakMap<
    AuthGateConnection,
    AuthedDaemonConnection
  >();

  private readonly pendingAuthentications = new WeakMap<
    AuthGateConnection,
    Promise<{
      response: JsonRpcMessage | null;
      authenticatedConnection: AuthedDaemonConnection | null;
      compressPayloads?: boolean;
      pipeline?: DaemonAuthenticateRequest['params']['pipeline'];
    }>
  >();

  /**
   * Tracks all authenticated connections connected to this daemon.
   * A connection is added here ONLY after successful authentication and user verification.
   * Used for broadcasting droid working state notifications to all connections.
   */
  private readonly authenticatedConnectionsSet: Set<AuthedDaemonConnection> =
    new Set();

  private readonly droidRegistry: DroidRegistry;

  private readonly requestDispatcher: RequestDispatcher;

  private readonly droidHandler: DroidRequestHandler;

  private readonly cliVersion: string;

  private readonly droidCommand: string;

  private readonly homeDir: string;

  private readonly machineType: MachineType;

  private readonly runtimeAuthConfig: RuntimeAuthConfig;

  private readonly connectionLabel: string;

  private readonly onAuthenticatedConnection?: DaemonConnectionHandlerConfig['onAuthenticatedConnection'];

  private connectionCleanup?: ConnectionCleanupHook;

  private readonly actAsReverifyIntervalMs: number;

  private readonly verifyActAsGrant: DaemonActAsReverifyFn;

  /**
   * Per-act-as-connection re-verification timers. Decoupled from the SA/machine
   * heartbeat: each entry re-checks only whether the operator may still drive
   * this SA (revoked / SA-active / operator-role), dropping just that
   * connection on failure. Keyed by the transport connection so cleanup hooks
   * into {@link handleClose}.
   */
  private readonly actAsReverifyTimers = new Map<
    UnauthedDaemonConnection,
    {
      timer: ReturnType<typeof setInterval>;
      /** Runs the check now, outside the timer. */
      reverifyNow: () => void;
    }
  >();

  /** Guards against overlapping re-verify ticks on a slow backend. */
  private readonly actAsReverifyInFlight = new Set<UnauthedDaemonConnection>();

  /**
   * How many times {@link reverifySharedSession} ran, so an authentication
   * can tell that one ran while it was verifying.
   */
  private sharedSessionReverifyCount = 0;

  private static readonly DEFAULT_ACT_AS_REVERIFY_INTERVAL_MS = 60 * 1000; // 1 minute

  /**
   * Consecutive unreachable-backend re-verifies a member connection survives.
   * Membership is the only way to revoke a member, so an outage must not keep
   * a removed member connected indefinitely.
   */
  private static readonly MEMBER_REVERIFY_MAX_UNAVAILABLE = 3;

  constructor(config: DaemonConnectionHandlerConfig) {
    this.droidRegistry = config.droidRegistry;
    this.cliVersion = config.cliVersion;
    this.droidCommand = config.droidCommand;
    this.homeDir = config.homeDir;
    this.machineType = config.machineType ?? MachineType.Local;
    this.runtimeAuthConfig = config.runtimeAuthConfig;
    this.connectionLabel = config.connectionLabel ?? 'Daemon';
    this.onAuthenticatedConnection = config.onAuthenticatedConnection;
    this.actAsReverifyIntervalMs =
      config.actAsReverifyIntervalMs ??
      DaemonConnectionHandler.DEFAULT_ACT_AS_REVERIFY_INTERVAL_MS;
    this.verifyActAsGrant =
      config.verifyActAsGrant ?? verifyActAsGrantOrUnavailable;

    this.droidHandler = config.droidHandler;
    this.requestDispatcher = config.requestDispatcher;
  }

  /**
   */
  setConnectionCleanup(hook: ConnectionCleanupHook): void {
    if (this.connectionCleanup) {
      throw new MetaError(
        'setConnectionCleanup called twice: only one capability may own per-connection cleanup'
      );
    }
    this.connectionCleanup = hook;
  }

  shutdown(): Promise<void> {
    for (const { timer } of this.actAsReverifyTimers.values()) {
      clearInterval(timer);
    }
    this.actAsReverifyTimers.clear();
    this.actAsReverifyInFlight.clear();
    return Promise.resolve();
  }

  getAuthenticatedConnection(
    connection: AuthGateConnection
  ): AuthedDaemonConnection | undefined {
    return this.authenticatedConnections.get(connection);
  }

  getAuthenticatedConnections(): Set<AuthedDaemonConnection> {
    return this.authenticatedConnectionsSet;
  }

  /**
   * A live connection whose identity may start daemon-initiated work
   * (automations, disk reclaim). Shared-session member
   * connections never qualify: their authority is one session, and work
   * started on their behalf would be attributed to them.
   */
  private getDispatchConnection(): AuthedDaemonConnection | undefined {
    for (const connection of this.authenticatedConnectionsSet) {
      if (!getSharedSessionScope(connection.user)) return connection;
    }
    return undefined;
  }

  authenticateTrustedConnection(
    connection: AuthGateConnection,
    params: CreateAuthedDaemonConnectionParams,
    { sendConnectionStatus = true }: { sendConnectionStatus?: boolean } = {}
  ): AuthedDaemonConnection {
    const authenticatedConnection =
      connection.createAuthenticatedConnection(params);
    const registeredConnection = this.registerAuthenticatedConnection(
      connection,
      authenticatedConnection
    );

    if (sendConnectionStatus) {
      void this.sendConnectionStatusNotification(registeredConnection);
    }

    return registeredConnection;
  }

  broadcastToAuthenticatedConnections(
    message: DaemonBroadcastMessage,
    isRecipient?: BroadcastRecipientFilter
  ): void {
    const authenticatedConnections = this.getAuthenticatedConnections();
    if (authenticatedConnections.size === 0) {
      return;
    }

    for (const connection of authenticatedConnections) {
      if (
        (isRecipient && !isRecipient(connection)) ||
        !isBroadcastVisibleToConnection(
          connection.user,
          message,
          (sessionId) => this.droidRegistry.getSessionState(sessionId)?.tags
        )
      ) {
        continue;
      }
      try {
        connection.sendMessage(message);
      } catch (error) {
        logException(error, '[Daemon] Failed to send to connection');
      }
    }
  }

  async dispatchAutomationRun(
    automationId: string,
    basePath: string
  ): Promise<{ sessionId: string } | null> {
    const context: IAuthedDaemonConnection | null =
      this.getDispatchConnection() ??
      (await this.buildHeadlessDispatchContext({
        type: 'automation',
        automationId,
      }));
    if (!context) {
      logWarn(
        '[Daemon] No usable authenticated identity, cannot dispatch automation run',
        {
          automationId,
        }
      );
      return null;
    }

    // This entrypoint is the daemon scheduler, even when it borrows a live
    // connection's credentials. The connection's UI is not the run's caller.
    return await runWithAttribution(
      { client: ClientType.Daemon, requestSurface: SessionOrigin.Automation },
      () =>
        this.droidHandler.dispatchAutomationRun({
          automationId,
          context,
          basePath,
        })
    );
  }

  /**
   * Start removing one idle ephemeral worktree from the filesystem `device`
   * names, under disk pressure, as a connected client's identity or else the
   * daemon's own, so an unattended computer reclaims too. Starts nothing
   * when neither is usable: the pass needs an organization to look up pinned
   * sessions in. Resolves once the identity is settled; the removal runs on
   * with nothing waiting for it.
   */
  async reclaimIdleWorktree(
    device: number,
    isPressured: () => boolean
  ): Promise<void> {
    const context: IAuthedDaemonConnection | null =
      this.getDispatchConnection() ??
      (await this.buildHeadlessDispatchContext({ type: 'disk_reclaim' }));
    if (!context) {
      logWarn('[Daemon] No usable identity to reclaim idle worktrees', {
        reason: 'no_usable_identity',
      });
      return;
    }
    void this.droidHandler.reclaimIdleWorktree(context, device, isPressured);
  }

  getCronWakeInMs(): number | null | undefined {
    return this.droidHandler.getCronWakeInMs();
  }

  startCheckInTimers(): void {
    this.droidHandler.startCheckInTimers();
  }

  /**
   * The target session's connected client, opened if it is not loaded, or
   * `null` when another host owns the session. Rejects when it cannot be
   * opened: with `SessionNotFoundError` when the session is gone.
   */
  async openCronSession(sessionId: string): Promise<DroidClient | null> {
    if (this.droidRegistry.isSessionHostedElsewhere(sessionId)) return null;
    const context = await this.buildHeadlessDispatchContext({
      type: 'cron',
      sessionId,
    });
    if (!context) {
      throw new MetaError(
        'No usable daemon identity to open the scheduled session; sign in on this machine',
        { sessionId }
      );
    }
    const client = await this.droidHandler.connectedTargetSessionClient(
      context,
      sessionId
    );
    // An ordinary load may succeed after another process won loop ownership.
    return this.droidRegistry.isSessionHostedElsewhere(sessionId)
      ? null
      : client;
  }

  /**
   * Builds a dispatch context from the daemon's own stored identity so
   * automations, cron sessions and disk reclaim run on headless machines with
   * no Factory app / relay client attached. Connecting clients are already
   * required to match the daemon identity (see {@link authenticateUser}), so
   * dispatching as the daemon's own user is the same principal a live
   * connection would have provided. Returns null when the machine has no
   * usable stored credentials, preserving the legacy skip behavior.
   */
  private async buildHeadlessDispatchContext(
    subject: HeadlessDispatchSubject
  ): Promise<IAuthedDaemonConnection | null> {
    const user = await this.resolveDaemonDispatchUser(subject);
    if (!user) {
      return null;
    }

    logInfo('[Daemon] Headless dispatch using daemon identity', subject);

    return {
      user,
      connectionId: `headless-scheduler-${randomUUID()}`,
      caller: ClientType.Daemon,
      interactive: false,
      peerOnThisMachine: true,
      sendMessage: () => {},
      isOpen: () => false,
      close: () => {},
    };
  }

  /**
   * The daemon's own stored identity behind every headless dispatch: a
   * resolved user with an organization plus a usable credential, all from
   * one credential snapshot so a sign-in landing mid-read cannot pair one
   * login's user with another's token.
   */
  private async resolveDaemonDispatchUser(
    subject: HeadlessDispatchSubject
  ): Promise<DaemonUser | null> {
    try {
      const snapshot = await getFreshCredentialSnapshot(this.runtimeAuthConfig);
      const user = snapshot?.user;
      const orgId = snapshot?.activeOrganizationId ?? user?.orgId;
      if (!snapshot || !user || !orgId) {
        return null;
      }

      const { token } = snapshot;
      return {
        userId: user.userId,
        orgId,
        ...(token.type === TokenSourceType.ApiKey &&
        !getCustomerPremOrigin(this.runtimeAuthConfig)
          ? { apiKey: token.token }
          : { token: token.token }),
      };
    } catch (error) {
      logWarn('[Daemon] Headless dispatch failed to resolve daemon identity', {
        ...subject,
        cause: error,
      });
      return null;
    }
  }

  async recordAutomationDispatchFailure(
    automationId: string,
    reason: Parameters<
      DroidRequestHandler['recordAutomationDispatchFailure']
    >[1],
    basePath: string,
    errorMessage?: string
  ): Promise<void> {
    return this.droidHandler.recordAutomationDispatchFailure(
      automationId,
      reason,
      basePath,
      errorMessage
    );
  }

  async recordAutomationEvent(
    automationId: string,
    event: Parameters<DroidRequestHandler['recordAutomationEvent']>[1],
    basePath: string
  ): Promise<void> {
    return this.droidHandler.recordAutomationEvent(
      automationId,
      event,
      basePath
    );
  }

  async recordAutomationCatchUpContext(
    automationId: string,
    context: Parameters<
      DroidRequestHandler['recordAutomationCatchUpContext']
    >[1],
    basePath: string
  ): Promise<void> {
    return this.droidHandler.recordAutomationCatchUpContext(
      automationId,
      context,
      basePath
    );
  }

  async handleMessage(
    connection: AuthGateConnection,
    data: string
  ): Promise<void> {
    const parsed = parseEnvelope(data);
    return await this.handleIncomingMessage(
      connection,
      () => JSON.parse(data),
      (authenticatedConnection) =>
        this.requestDispatcher.handleParsedMessage(
          authenticatedConnection,
          parsed
        ),
      parsed.kind === 'request' ? parsed.request.method : undefined
    );
  }

  /** Uses the same authentication and request validation for in-memory messages. */
  async handleProtocolMessage(
    connection: AuthGateConnection,
    message: JsonRpcMessage
  ): Promise<void> {
    return await this.handleIncomingMessage(
      connection,
      () => message,
      (authenticatedConnection) =>
        this.requestDispatcher.handleProtocolMessage(
          authenticatedConnection,
          message
        ),
      message.type === 'request' ? message.method : undefined
    );
  }

  private async handleIncomingMessage(
    connection: AuthGateConnection,
    readMessage: () => unknown,
    dispatch: (
      authenticated: IAuthedDaemonConnection
    ) => Promise<JsonRpcMessage | null>,
    requestMethod?: string
  ): Promise<void> {
    const authenticatedConnection =
      this.authenticatedConnections.get(connection);

    if (authenticatedConnection) {
      try {
        const messageObj = readMessage();
        if (messageObj === null || typeof messageObj !== 'object') {
          throw new MetaError('Invalid JSON-RPC message format');
        }
        const { envelope } = inspectJsonRpcEnvelope(messageObj);
        authenticatedConnection.peerFactoryProtocolVersion =
          envelope?.factoryProtocolVersion;
        if (envelope?.method === DaemonConnectionMethod.AUTHENTICATE) {
          logInfo(
            '[Daemon] Re-authentication attempt on already authenticated connection'
          );
          this.sendAuthenticatedIdentityResponse(
            authenticatedConnection,
            messageObj
          );
          return;
        }
        if (envelope?.method === DaemonConnectionMethod.LOGOUT) {
          this.handleLogoutRequest(
            connection,
            authenticatedConnection,
            messageObj
          );
          return;
        }
      } catch (err) {
        // Not a valid JSON message, continue to RPC handler.
        logWarn('[Daemon] Failed to parse JSON message', {
          cause: err,
        });
      }

      const response = await dispatch(authenticatedConnection);
      if (response) {
        authenticatedConnection.sendMessage(response, requestMethod);
      }
      return;
    }

    let protocolVersionMismatch: JsonRpcProtocolVersionMismatchErrorData | null =
      null;
    let messageObj: object;
    let envelope: ReturnType<typeof inspectJsonRpcEnvelope>['envelope'];

    try {
      const parsedMessage = readMessage();
      if (parsedMessage === null || typeof parsedMessage !== 'object') {
        throw new MetaError('Invalid JSON-RPC message format');
      }
      messageObj = parsedMessage;
      const inspectedEnvelope = inspectJsonRpcEnvelope(messageObj);
      envelope = inspectedEnvelope.envelope;
      protocolVersionMismatch = inspectedEnvelope.protocolVersionMismatch;
    } catch (error) {
      logException(
        error,
        '[Daemon] Failed to parse message in authentication check'
      );
      connection.sendAuthGateResponse({
        type: 'response',
        id: null,
        error: {
          code: JsonRpcErrorCode.PARSE_ERROR,
          message: 'Parse error',
          data: protocolVersionMismatch
            ? { protocolVersionMismatch }
            : undefined,
        },
      });
      return;
    }

    if (envelope?.method === DaemonConnectionMethod.AUTHENTICATE) {
      const pendingAuthentication = this.pendingAuthentications.get(connection);
      if (pendingAuthentication) {
        await pendingAuthentication.catch(() => undefined);
        const existingAuthenticatedConnection =
          this.authenticatedConnections.get(connection);
        if (existingAuthenticatedConnection) {
          this.sendAuthenticatedIdentityResponse(
            existingAuthenticatedConnection,
            messageObj
          );
          return;
        }
      }

      const authenticationPromise = this.handleAuthenticateRequest(
        connection,
        messageObj,
        protocolVersionMismatch
      );
      this.pendingAuthentications.set(connection, authenticationPromise);

      let newAuthedConnection: AuthedDaemonConnection | null = null;
      let pipeline: DaemonAuthenticateRequest['params']['pipeline'];
      try {
        const result = await authenticationPromise;
        newAuthedConnection = result.authenticatedConnection;
        if (newAuthedConnection) {
          newAuthedConnection.peerFactoryProtocolVersion =
            envelope?.factoryProtocolVersion;
        }

        if (result.response) {
          if (newAuthedConnection) {
            newAuthedConnection.sendMessage(result.response);
            if (result.compressPayloads) {
              newAuthedConnection.enablePayloadCompression();
            }
            pipeline = result.pipeline;
          } else {
            throw new MetaError(
              'Authenticate request returned response without authenticated connection'
            );
          }
        }
      } finally {
        if (
          this.pendingAuthentications.get(connection) === authenticationPromise
        ) {
          this.pendingAuthentications.delete(connection);
        }
      }

      if (newAuthedConnection) {
        // Sent before the pipeline so a pipelined load_session, which can
        // take as long as a worker spawn, does not hold back connection status.
        void this.sendConnectionStatusNotification(newAuthedConnection);
        const authedConnection = newAuthedConnection;
        await Promise.all(
          (pipeline ?? []).map(async (request) => {
            if (!authedConnection.isOpen()) return;
            if (DAEMON_AUTHENTICATE_PIPELINE_METHODS.has(request.method)) {
              await this.handleProtocolMessage(connection, request);
            } else {
              authedConnection.sendMessage(
                DaemonConnectionHandler.buildResponse({
                  type: 'response',
                  id: request.id,
                  error: {
                    code: JsonRpcErrorCode.INVALID_REQUEST,
                    message:
                      'Method is not allowed in the authentication pipeline',
                  },
                }),
                request.method
              );
            }
          })
        );
      }
      return;
    }

    if (protocolVersionMismatch && envelope?.method) {
      logInfo(
        '[Daemon] Received unsupported authentication method with protocol version mismatch',
        {
          method: envelope.method,
          requestId: envelope.id ?? undefined,
          data: protocolVersionMismatch,
        }
      );
      connection.sendAuthGateResponse({
        type: 'response',
        id: envelope.id ?? null,
        error: {
          code: JsonRpcErrorCode.METHOD_NOT_FOUND,
          message: `Method not found: ${envelope.method}`,
          data: { protocolVersionMismatch },
        },
      });
      return;
    }

    if (protocolVersionMismatch) {
      connection.sendAuthGateResponse({
        type: 'response',
        id: null,
        error: {
          code: JsonRpcErrorCode.PARSE_ERROR,
          message: 'Parse error',
          data: { protocolVersionMismatch },
        },
      });
      return;
    }

    const requestId =
      messageObj !== null && typeof messageObj === 'object'
        ? Reflect.get(messageObj, 'id')
        : null;
    connection.sendAuthGateResponse({
      type: 'response',
      id: typeof requestId === 'string' ? requestId : null,
      error: {
        code: JsonRpcErrorCode.AUTHENTICATION_ERROR,
        message:
          'Connection not authenticated. Must call daemon.authenticate first.',
      },
    });
  }

  private sendAuthenticatedIdentityResponse(
    authenticatedConnection: AuthedDaemonConnection,
    request: object
  ): void {
    const requestId = Reflect.get(request, 'id');
    if (typeof requestId !== 'string') {
      logWarn(
        '[Daemon] Cannot send authenticated identity response without request id'
      );
      return;
    }

    const response = DaemonConnectionHandler.buildResponse({
      type: 'response',
      id: requestId,
      result: {
        userId: authenticatedConnection.user.userId,
        orgId: authenticatedConnection.user.orgId,
        // A client resets size support on each authenticate reply.
        supportsWorkstreamMachineSizes: true,
      },
    });
    authenticatedConnection.sendMessage(response);
  }

  private handleLogoutRequest(
    connection: AuthGateConnection,
    authenticatedConnection: AuthedDaemonConnection,
    request: object
  ): void {
    const parsedRequest = DaemonLogoutRequestSchema.safeParse(request);

    if (!parsedRequest.success) {
      const requestId = Reflect.get(request, 'id');
      logException(
        parsedRequest.error,
        '[Daemon] JSON-RPC error handling logout request'
      );
      try {
        authenticatedConnection.sendMessage(
          DaemonConnectionHandler.buildResponse({
            type: 'response',
            id: typeof requestId === 'string' ? requestId : null,
            error: {
              code: JsonRpcErrorCode.PARSE_ERROR,
              message: 'Parse error',
            },
          })
        );
      } catch (error) {
        logException(
          error,
          '[Daemon] Failed to send logout parse error response'
        );
      }
      return;
    }

    logInfo('[Daemon] Daemon logout method called', {
      caller: authenticatedConnection.caller,
      connectionId: authenticatedConnection.connectionId,
    });

    try {
      authenticatedConnection.sendMessage(
        DaemonConnectionHandler.buildResponse({
          type: 'response',
          id: parsedRequest.data.id,
          result: { accepted: true },
        })
      );
    } catch (error) {
      logException(error, '[Daemon] Failed to send logout response');
    } finally {
      this.handleClose(connection);
    }
  }

  private async handleAuthenticateRequest(
    connection: AuthGateConnection,
    request: object,
    protocolVersionMismatch: JsonRpcProtocolVersionMismatchErrorData | null
  ): Promise<{
    response: JsonRpcMessage | null;
    authenticatedConnection: AuthedDaemonConnection | null;
    compressPayloads?: boolean;
    pipeline?: DaemonAuthenticateRequest['params']['pipeline'];
  }> {
    const requestContext = AuthenticateRequestContextSchema.parse(request);
    const traceContext = requestContext._meta?.traceparent
      ? OtelTracing.extractContext(requestContext._meta)
      : undefined;
    const requestId = requestContext.id;
    const connectionId = requestContext.params?.connectionId;
    const connectAttemptId =
      requestContext.params?.metadata?.tracing?.connectAttemptId;
    const connectAttemptTrigger =
      requestContext.params?.metadata?.tracing?.connectAttemptTrigger;

    try {
      return await OtelTracing.trace(
        SpanName.DAEMON_AUTHENTICATE,
        async () => {
          const validatedRequest =
            DaemonAuthenticateRequestSchema.parse(request);

          const { result, authenticatedConnection } =
            await this.handleAuthenticate(connection, validatedRequest);

          return {
            response: DaemonConnectionHandler.buildResponse({
              type: 'response',
              id: validatedRequest.id,
              result,
            }),
            authenticatedConnection,
            compressPayloads: result.encoding === DEFLATE_RAW_ENCODING,
            pipeline: validatedRequest.params.pipeline,
          };
        },
        {
          attributes: {
            [SpanAttribute.RPC_METHOD]: DaemonConnectionMethod.AUTHENTICATE,
            ...(typeof requestId === 'string' && {
              [SpanAttribute.RPC_REQUEST_ID]: requestId,
            }),
            ...(typeof connectionId === 'string' && {
              // TODO(FAC-19618 follow-up): rename this transport-agnostic daemon
              // connection ID attribute once monitors have been updated.
              [SpanAttribute.WEBSOCKET_CONNECTION_ID]: connectionId,
            }),
            ...(typeof connectAttemptId === 'string' && {
              [SpanAttribute.FACTORY_COMPUTER_CONNECT_ATTEMPT_ID]:
                connectAttemptId,
            }),
            ...(typeof connectAttemptTrigger === 'string' && {
              [SpanAttribute.FACTORY_COMPUTER_CONNECT_ATTEMPT_TRIGGER]:
                connectAttemptTrigger,
            }),
          },
          parentContext: traceContext,
        }
      );
    } catch (error) {
      if (error instanceof z.ZodError) {
        logException(
          error,
          '[Daemon] JSON-RPC error handling authenticate request'
        );
        connection.sendAuthGateResponse({
          type: 'response',
          id: typeof requestId === 'string' ? requestId : null,
          error: {
            code: JsonRpcErrorCode.PARSE_ERROR,
            message: 'Parse error',
            data: protocolVersionMismatch
              ? { protocolVersionMismatch }
              : undefined,
          },
        });
        return {
          response: null,
          authenticatedConnection: null,
        };
      }

      logException(
        error,
        error instanceof joseErrors.JOSEError
          ? '[Daemon] JWT verification failed'
          : '[Daemon] JSON-RPC error handling authenticate request'
      );
      connection.sendAuthGateResponse({
        type: 'response',
        id: typeof requestId === 'string' ? requestId : null,
        error: DaemonConnectionHandler.toAuthGateError(
          error,
          protocolVersionMismatch
        ),
      });
      return {
        response: null,
        authenticatedConnection: null,
      };
    }
  }

  /**
   * Translate an authentication failure into the JSON-RPC error sent to the
   * client. Only errors whose messages were written for end users are
   * forwarded verbatim; anything else collapses to a generic message so
   * internal details never leak to an unauthenticated peer.
   */
  private static toAuthGateError(
    error: unknown,
    protocolVersionMismatch: JsonRpcProtocolVersionMismatchErrorData | null
  ): AuthGateError {
    const code = JsonRpcErrorCode.AUTHENTICATION_ERROR;
    const baseData = protocolVersionMismatch
      ? { protocolVersionMismatch }
      : undefined;

    if (error instanceof joseErrors.JOSEError) {
      return {
        code,
        message:
          'Websocket authentication verification failed. Please log out and try again.',
        data: baseData,
      };
    }
    if (
      error instanceof DaemonIdentityMismatchError ||
      error instanceof DaemonAuthVerificationUnavailableError
    ) {
      return {
        code,
        message: error.message,
        data: { ...baseData, reason: error.reason },
      };
    }
    return { code, message: 'Internal error', data: baseData };
  }

  private async handleAuthenticate(
    connection: AuthGateConnection,
    request: DaemonAuthenticateRequest
  ): Promise<{
    result: DaemonAuthenticateResult;
    authenticatedConnection: AuthedDaemonConnection;
  }> {
    const {
      token,
      apiKey,
      actAsGrant,
      sharedSessionGrant,
      attribution,
      activeOrganizationId,
      connectionId: requestedConnectionId,
      caller,
      metadata,
      stampsRequestAttribution,
    } = request.params;
    const connectionId = requestedConnectionId ?? randomUUID();
    const reverifyCountBefore = this.sharedSessionReverifyCount;

    logInfo('[Daemon] Daemon authenticate method called', {
      caller: caller ?? 'unknown',
      connectionId,
      type: this.connectionLabel,
      actAs: Boolean(actAsGrant),
    });

    const user = await authenticateUser({
      runtimeAuthConfig: this.runtimeAuthConfig,
      apiKey,
      token,
      actAsGrant,
      sharedSessionGrant,
      attribution,
      activeOrganizationId,
    });

    if (!connection.isOpen())
      throw new MetaError('Authentication connection closed');

    logInfo('[Daemon] User authenticated successfully', {
      userId: user.userId,
      orgId: user.orgId,
      operatorUserId: user.operator?.userId,
      sessionId:
        getSharedSessionScope(user)?.sessionId ?? user.attributedTo?.sessionId,
    });

    const interactive = caller !== ClientType.Backend;

    const parsedRequestAttribution = ClientRequestAttributionSchema.safeParse(
      caller === ClientType.SDK
        ? { client: caller, sdk: metadata?.sdk }
        : { client: caller }
    );
    // A stamping client names the caller on each request; its connection has
    // no caller of its own. The direct-daemon marker is minted by network/relay
    // RPC gates, not by the caller: missing fine-grained metadata on a
    // recognized legacy product is NOT evidence of an unclassified client.
    const requestAttribution: ClientRequestAttribution | undefined =
      stampsRequestAttribution
        ? undefined
        : parsedRequestAttribution.success
          ? parsedRequestAttribution.data
          : connection.isExternalClientConnection && caller !== ClientType.SDK
            ? {
                client: ClientType.Daemon,
                requestSurface: DIRECT_DAEMON_REQUEST_SURFACE,
              }
            : undefined;
    const authenticatedConnection = connection.createAuthenticatedConnection({
      user,
      connectionId,
      tracingMetadata: metadata?.tracing,
      ...(requestAttribution && { requestAttribution }),
      caller,
      interactive,
    });
    const registeredConnection = this.registerAuthenticatedConnection(
      connection,
      authenticatedConnection
    );

    logInfo('[Daemon] Connection authenticated and cached', {
      userId: user.userId,
      orgId: user.orgId,
      operatorUserId: user.operator?.userId,
    });

    // Act-as connections carry an operator; re-verify their standing on the
    // per-connection path (NOT the SA/machine heartbeat) so revocation, SA
    // deactivation, or operator demotion drop just this connection.
    const grant = actAsGrant ?? sharedSessionGrant;
    if (registeredConnection.user.operator && grant) {
      this.startActAsReverify(connection, registeredConnection, grant);
      // A change pushed while this member was verifying found no connection
      // to check, and may be newer than the role the verification read.
      if (
        getSharedSessionScope(registeredConnection.user) &&
        this.sharedSessionReverifyCount !== reverifyCountBefore
      ) {
        this.actAsReverifyTimers.get(connection)?.reverifyNow();
      }
    }

    void refreshFallbackFeatureFlags().catch((cause: unknown) => {
      logWarn('[Daemon] Failed to refresh feature flags after authenticate', {
        cause,
      });
    });

    return {
      result: {
        userId: user.userId,
        orgId: user.orgId,
        ...(request.params.acceptEncodings?.includes(DEFLATE_RAW_ENCODING) &&
        registeredConnection.supportsPayloadCompression()
          ? { encoding: DEFLATE_RAW_ENCODING }
          : {}),
        ...(request.params.pipeline ? { pipelined: true } : {}),
        supportsWorkstreamMachineSizes: true,
      },
      authenticatedConnection: registeredConnection,
    };
  }

  /**
   * Start periodic re-verification for an act-as connection. The grant is held
   * only in memory for the connection's lifetime and is re-checked as the SA
   * (the daemon's own credential); the operator's token never leaves connect.
   * A verification the backend rejected tears the connection down so the
   * operator must re-authenticate; a check that never reached the backend
   * proves nothing about the grant and is simply retried on the next tick,
   * except that a member connection is dropped after
   * {@link MEMBER_REVERIFY_MAX_UNAVAILABLE} such checks in a row.
   */
  private startActAsReverify(
    connection: UnauthedDaemonConnection,
    authenticatedConnection: AuthedDaemonConnection,
    grant: string
  ): void {
    if (this.actAsReverifyTimers.has(connection)) {
      return;
    }

    const sharedSession = getSharedSessionScope(authenticatedConnection.user);
    let consecutiveUnavailable = 0;
    let isInFlightRequested = false;
    /** Whether the check to run after the one in flight was requested; undefined for none. */
    let isFollowUpRequested: boolean | undefined;
    // A logout leaves the transport open for another login, which registers
    // anew: a check that ends after that must leave the later login alone.
    // The timer names this registration and is assigned once it exists.
    let timer: ReturnType<typeof setInterval> | undefined;
    const isRegistered = (): boolean =>
      this.actAsReverifyTimers.get(connection)?.timer === timer;
    const reverify = (isRequested: boolean): void => {
      if (this.actAsReverifyInFlight.has(connection)) {
        if (isRequested) {
          // The check in flight may have read the backend before the change
          // this request follows, so the request gets a check of its own.
          isFollowUpRequested ??= true;
        } else if (isInFlightRequested) {
          // A requested check counts for nothing when it cannot reach the
          // backend, so the timer's own check runs after it, as the timer's.
          isFollowUpRequested = false;
        }
        return;
      }
      this.actAsReverifyInFlight.add(connection);
      isInFlightRequested = isRequested;

      // A member grant re-checks session membership on every tick; the scope
      // it returns must still be the one the connection was opened with.
      void this.verifyActAsGrant({
        grant,
        runtimeAuthConfig: this.runtimeAuthConfig,
        reverify: true,
        ...(sharedSession && { sharedSessionScope: true }),
      })
        .then((result) => {
          if (!isRegistered()) return;
          const scope = resolveSharedSessionScope(
            result,
            sharedSession !== undefined
          );
          if (scope?.sessionId !== sharedSession?.sessionId) {
            throw new MetaError('Re-verified grant scope changed');
          }
          // Ownership and role are decided at every verify; the connection's
          // scope is shared by reference with its user, so update it in place.
          if (sharedSession && scope) {
            if (scope.isOwner === undefined) delete sharedSession.isOwner;
            else sharedSession.isOwner = scope.isOwner;
            if (scope.role === undefined) delete sharedSession.role;
            else sharedSession.role = scope.role;
            // A viewer may hold nothing a member opened to write with, such
            // as a terminal. Released on every viewer verdict, not only the
            // one that demotes, so a release that failed is tried again.
            if (isSharedSessionViewer(sharedSession)) {
              try {
                this.connectionCleanup?.(authenticatedConnection);
              } catch (error) {
                logException(
                  error,
                  '[Daemon] Connection cleanup hook failed for a viewer'
                );
              }
            }
          }
          consecutiveUnavailable = 0;
        })
        .catch((error: unknown) => {
          if (!isRegistered()) return;
          if (error instanceof DaemonAuthVerificationUnavailableError) {
            // Only the timer's checks count toward the outage a member
            // connection survives: a requested one adds no time to it.
            if (!isRequested) consecutiveUnavailable += 1;
            logWarn(
              '[Daemon] Act-as grant re-verification could not reach backend',
              {
                connectionId: authenticatedConnection.connectionId,
                operatorUserId: authenticatedConnection.user.operator?.userId,
                count: consecutiveUnavailable,
                cause: error,
              }
            );
            if (
              !sharedSession ||
              consecutiveUnavailable <
                DaemonConnectionHandler.MEMBER_REVERIFY_MAX_UNAVAILABLE
            ) {
              return;
            }
          }
          logWarn(
            '[Daemon] Act-as grant re-verification failed, dropping connection',
            {
              connectionId: authenticatedConnection.connectionId,
              operatorUserId: authenticatedConnection.user.operator?.userId,
              cause: error instanceof Error ? error.message : String(error),
            }
          );
          // Full teardown (transport-agnostic) then drop the transport itself.
          this.handleClose(connection);
          try {
            authenticatedConnection.close();
          } catch (closeError) {
            logException(
              closeError,
              '[Daemon] Failed to close re-verified connection'
            );
          }
        })
        .finally(() => {
          // Not for a connection the check above just dropped.
          if (!isRegistered()) return;
          this.actAsReverifyInFlight.delete(connection);
          const isNextRequested = isFollowUpRequested;
          isFollowUpRequested = undefined;
          if (isNextRequested !== undefined) reverify(isNextRequested);
        });
    };

    timer = setInterval(() => reverify(false), this.actAsReverifyIntervalMs);
    this.actAsReverifyTimers.set(connection, {
      timer,
      reverifyNow: () => reverify(true),
    });
  }

  /**
   * Re-verifies every member connection of a shared session now, so a role
   * change or removal the backend just committed applies without waiting for
   * each connection's timer, which stays as the fallback. Returns how many
   * connections it asked about; their verdicts apply as they arrive.
   */
  reverifySharedSession(sessionId: string): number {
    this.sharedSessionReverifyCount += 1;
    // The backend reads a session id in any letter case.
    const requestedSessionId = sessionId.toLowerCase();
    let connections = 0;
    for (const [connection, { reverifyNow }] of this.actAsReverifyTimers) {
      const user = this.authenticatedConnections.get(connection)?.user;
      const scope = user && getSharedSessionScope(user);
      if (scope?.sessionId.toLowerCase() !== requestedSessionId) continue;
      reverifyNow();
      connections += 1;
    }
    return connections;
  }

  private stopActAsReverify(connection: UnauthedDaemonConnection): void {
    const entry = this.actAsReverifyTimers.get(connection);
    if (entry) {
      clearInterval(entry.timer);
      this.actAsReverifyTimers.delete(connection);
    }
    this.actAsReverifyInFlight.delete(connection);
  }

  private registerAuthenticatedConnection(
    connection: AuthGateConnection,
    authenticatedConnection: AuthedDaemonConnection
  ): AuthedDaemonConnection {
    const existingConnection = this.authenticatedConnections.get(connection);
    if (existingConnection) {
      return existingConnection;
    }

    const restoresDispatch = this.authenticatedConnectionsSet.size === 0;
    this.authenticatedConnections.set(connection, authenticatedConnection);
    this.authenticatedConnectionsSet.add(authenticatedConnection);
    this.onAuthenticatedConnection?.({ restoresDispatch });
    return authenticatedConnection;
  }

  /**
   * This daemon's stable host identity (host.json), surfaced to clients so
   * they can recognize automation docs that record this machine as the file
   * owner. Best-effort: identity resolution failures degrade to an absent
   * field, never a failed notification.
   */
  private async resolveHostIdForConnectionStatus(): Promise<{
    hostId?: string;
  }> {
    try {
      const { getHostIdentityService } = await import('@factory/runtime/host');
      const identity = await getHostIdentityService().getHostIdentity();
      return { hostId: identity.hostId };
    } catch (error) {
      logWarn(
        '[Daemon] Failed to resolve host identity for connection status',
        {
          cause: error,
        }
      );
      return {};
    }
  }

  private async sendConnectionStatusNotification(
    authenticatedConnection: AuthedDaemonConnection
  ): Promise<void> {
    try {
      const platformResult = z.nativeEnum(Platform).safeParse(process.platform);
      if (!platformResult.success) {
        throw new MetaError('Unsupported platform', {
          platform: process.platform,
        });
      }
      const platform = platformResult.data;

      const [hostId, supportsRemoteDesktop] = await Promise.all([
        this.resolveHostIdForConnectionStatus(),
        isRemoteDesktopSupported(this.machineType),
      ]);
      const params: DaemonConnectionStatusNotificationParams = {
        supportsRequestCwd: true,
        supportsMissionMachineEdits: true,
        supportsPullRequestRecords: true,
        supportsRemoteDesktop,
        // Droid hosts run from this daemon's own binary, which enforces
        // read-only side chats.
        supportsReadOnlySideChats: true,
        supportsSharedSessionSideChats: true,
        supportsSessionPresence: true,
        supportsMessageReactions: true,
        supportsSharedSessionRename: true,
        supportsThreadReplies: true,
        supportsListeningPorts: !authenticatedConnection.user.operator,
        isDroidCLIInPath: true,
        droidCLIVersion: releaseTripleOf(this.cliVersion),
        droidCommand: this.droidCommand,
        homedir: this.homeDir,
        platform,
        ...hostId,
      };

      const notification = {
        jsonrpc: JSONRPC_VERSION,
        factoryApiVersion: LEGACY_FACTORY_API_VERSION,
        factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
        type: 'notification' as const,
        method: DaemonConnectionEvent.CONNECTION_STATUS,
        params,
      };

      authenticatedConnection.sendMessage(notification);
      // After the status, so a reconnecting client knows the daemon before
      // it learns how its session copies went.
      this.droidHandler.replaySessionTransferProgress(authenticatedConnection);

      logInfo('[Daemon] Connection status notification sent');
    } catch (error) {
      logException(
        error,
        '[Daemon] Failed to send connection status notification'
      );
    }
  }

  handleClose(connection: AuthGateConnection): void {
    this.pendingAuthentications.delete(connection);
    this.stopActAsReverify(connection);
    const authenticatedConnection =
      this.authenticatedConnections.get(connection);
    if (!authenticatedConnection) {
      this.authenticatedConnections.delete(connection);
      return;
    }

    authenticatedConnection.revokeAuthentication();
    try {
      this.connectionCleanup?.(authenticatedConnection);
    } catch (error) {
      logException(error, '[Daemon] Connection-close cleanup hook failed');
    }

    this.droidRegistry.scheduleCleanupForConnection(authenticatedConnection);
    this.authenticatedConnectionsSet.delete(authenticatedConnection);
    this.authenticatedConnections.delete(connection);
  }

  private static buildResponse(
    params: BaseResponseSuccess | BaseResponseFailure
  ): JsonRpcBaseResponseSuccess | JsonRpcBaseResponseFailure {
    const response: JsonRpcBaseResponseSuccess | JsonRpcBaseResponseFailure = {
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      ...params,
    };
    return response;
  }
}
