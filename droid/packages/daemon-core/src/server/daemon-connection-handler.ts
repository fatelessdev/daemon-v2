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
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  FACTORY_PROTOCOL_VERSION,
  LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  ClientRequestAttributionSchema,
  JsonRpcBaseResponseSuccess,
  JsonRpcBaseResponseFailure,
  JsonRpcErrorCode,
  JsonRpcProtocolVersionMismatchErrorData,
  BaseResponseSuccess,
  BaseResponseFailure,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException, logInfo, logWarn } from '@factory/logging';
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

import {
  DaemonAuthVerificationUnavailableError,
  DaemonIdentityMismatchError,
} from './auth/errors';
import {
  getSharedSessionScope,
  isBroadcastVisibleToConnection,
} from './auth/shared-session';
import {
  authenticateUser,
  resolveSharedSessionScope,
  verifyActAsGrantOrUnavailable,
} from './auth/utils';
import { parseEnvelope } from './envelope-helpers';
import { isRemoteDesktopSupported } from '../desktop/remote-desktop';

import type { AuthedDaemonConnection } from './authed-daemon-connection';
import type { DroidRequestHandler } from './handlers/droid-request-handler';
import type { RequestDispatcher } from './request-dispatcher';
import type {
  AuthGateConnection,
  AuthGateError,
  ConnectionCleanupHook,
  CreateAuthedDaemonConnectionParams,
  DaemonActAsReverifyFn,
  DaemonConnectionHandlerConfig,
  DaemonUser,
  IAuthedDaemonConnection,
  UnauthedDaemonConnection,
} from './types';
import type { DroidRegistry } from '../droid/droid-registry';
import type { SfWorkerRunParams } from '../software-factory/types';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';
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
    ReturnType<typeof setInterval>
  >();

  /** Guards against overlapping re-verify ticks on a slow backend. */
  private readonly actAsReverifyInFlight = new Set<UnauthedDaemonConnection>();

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
    for (const timer of this.actAsReverifyTimers.values()) {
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
   * (automations, Software Factory workers). Shared-session member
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

  broadcastToAuthenticatedConnections(message: DaemonBroadcastMessage): void {
    const authenticatedConnections = this.getAuthenticatedConnections();
    if (authenticatedConnections.size === 0) {
      return;
    }

    for (const connection of authenticatedConnections) {
      if (!isBroadcastVisibleToConnection(connection.user, message)) {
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
    basePath: string,
    /** `manual` for a run request the poller took (run-request.ts). */
    triggerSource: 'scheduled' | 'manual' = 'scheduled'
  ): Promise<{ sessionId: string } | null> {
    const context: IAuthedDaemonConnection | null =
      this.getDispatchConnection() ??
      (await this.buildHeadlessDispatchContext({ automationId }));
    if (!context) {
      logWarn(
        '[Daemon] No usable authenticated identity, cannot dispatch automation run',
        {
          automationId,
        }
      );
      return null;
    }

    return this.droidHandler.dispatchAutomationRun({
      automationId,
      context,
      basePath,
      triggerSource,
    });
  }

  /**
   * Builds a dispatch context from the daemon's own stored identity so
   * automations and Software Factory workers run on headless machines with no
   * Factory app / relay client attached. Connecting clients are already
   * required to match the daemon identity (see {@link authenticateUser}), so
   * dispatching as the daemon's own user is the same principal a live
   * connection would have provided. Returns null when the machine has no
   * usable stored credentials, preserving the legacy skip behavior.
   */
  private async buildHeadlessDispatchContext(
    subject:
      | { automationId: string }
      | { workstreamId: string; changeId?: string }
  ): Promise<IAuthedDaemonConnection | null> {
    const user = await this.resolveDaemonDispatchUser(subject);
    if (!user) {
      return null;
    }

    logInfo('[Daemon] Headless dispatch using daemon identity', {
      ...subject,
      type: 'automationId' in subject ? 'automation' : 'sf-worker',
    });

    return {
      user,
      connectionId: `headless-scheduler-${randomUUID()}`,
      caller: ClientType.Daemon,
      interactive: false,
      sendMessage: () => {},
      isOpen: () => false,
      close: () => {},
    };
  }

  /**
   * The daemon's own stored identity behind every headless dispatch: a
   * resolved user with an organization plus a usable credential, all from
   * one credential snapshot so a sign-in landing mid-read cannot pair one
   * login's user with another's token. Shared by the dispatch paths and the
   * availability probe so both ask the same question
   * (`hasUsableDispatchIdentity`). Quiet by design when no subject is given:
   * the probe runs every worker-pool cycle, and its failures report through
   * the pool's own outage metric and log rather than a per-cycle dispatch
   * log.
   */
  private async resolveDaemonDispatchUser(
    subject?: { automationId: string } | { workstreamId: string }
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
      if (subject) {
        logWarn(
          '[Daemon] Headless dispatch failed to resolve daemon identity',
          {
            ...subject,
            type: 'automationId' in subject ? 'automation' : 'sf-worker',
            cause: error,
          }
        );
      }
      return null;
    }
  }

  /**
   * Whether a Software Factory worker dispatch could start right now: a
   * live authenticated connection to borrow, or the daemon's own stored
   * identity. The worker pool asks before claiming, so a claim is never made
   * that dispatch would only release again. This deliberately mirrors
   * `dispatchSoftwareFactoryWorkerRun`'s context resolution instead of
   * approximating it: `getAuthedUser` still resolves a user from a stored
   * token that can no longer be refreshed, and dispatch cannot start a
   * worker from that.
   */
  async hasUsableDispatchIdentity(): Promise<boolean> {
    if (this.getDispatchConnection()) {
      return true;
    }
    return (await this.resolveDaemonDispatchUser()) !== null;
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

  async dispatchSoftwareFactoryWorkerRun(
    params: SfWorkerRunParams
  ): Promise<{ sessionId: string } | null> {
    const context =
      this.getDispatchConnection() ??
      (await this.buildHeadlessDispatchContext({
        workstreamId: params.workstreamId,
        ...(params.kind === 'change' ? { changeId: params.changeId } : {}),
      }));
    if (!context) {
      logWarn(
        '[Daemon] No usable authenticated identity, cannot dispatch Software Factory worker run',
        {
          value:
            params.kind === 'change' ? params.changeId : params.workstreamId,
        }
      );
      return null;
    }

    return this.droidHandler.dispatchSoftwareFactoryWorkerRun(params, context);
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
      try {
        const result = await authenticationPromise;
        newAuthedConnection = result.authenticatedConnection;

        if (result.response) {
          if (newAuthedConnection) {
            newAuthedConnection.sendMessage(result.response);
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
        void this.sendConnectionStatusNotification(newAuthedConnection);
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
    } = request.params;
    const connectionId = requestedConnectionId ?? randomUUID();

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
    const authenticatedConnection = connection.createAuthenticatedConnection({
      user,
      connectionId,
      tracingMetadata: metadata?.tracing,
      ...(parsedRequestAttribution.success && {
        requestAttribution: parsedRequestAttribution.data,
      }),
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
    const timer = setInterval(() => {
      if (this.actAsReverifyInFlight.has(connection)) {
        return;
      }
      this.actAsReverifyInFlight.add(connection);

      // A member grant re-checks session membership on every tick; the scope
      // it returns must still be the one the connection was opened with.
      void this.verifyActAsGrant({
        grant,
        runtimeAuthConfig: this.runtimeAuthConfig,
        reverify: true,
        ...(sharedSession && { sharedSessionScope: true }),
      })
        .then((result) => {
          const scope = resolveSharedSessionScope(
            result,
            sharedSession !== undefined
          );
          if (scope?.sessionId !== sharedSession?.sessionId) {
            throw new MetaError('Re-verified grant scope changed');
          }
          consecutiveUnavailable = 0;
        })
        .catch((error: unknown) => {
          if (error instanceof DaemonAuthVerificationUnavailableError) {
            consecutiveUnavailable += 1;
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
          this.actAsReverifyInFlight.delete(connection);
        });
    }, this.actAsReverifyIntervalMs);

    this.actAsReverifyTimers.set(connection, timer);
  }

  private stopActAsReverify(connection: UnauthedDaemonConnection): void {
    const timer = this.actAsReverifyTimers.get(connection);
    if (timer) {
      clearInterval(timer);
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
        supportsPullRequestRecords: true,
        supportsRemoteDesktop,
        isDroidCLIInPath: true,
        droidCLIVersion: releaseTripleOf(this.cliVersion),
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
