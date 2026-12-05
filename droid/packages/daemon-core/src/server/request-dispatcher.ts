import { PeerProtocolTooOldError } from '@factory/droid-sdk';
import {
  DaemonClientNotificationMethod,
  DaemonDroidEvent,
  DaemonRelayMethod,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  FACTORY_PROTOCOL_VERSION,
  LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  JsonRpcBaseRequest,
  JsonRpcBaseResponse,
  JsonRpcErrorCode,
  JsonRpcProtocolVersionMismatchErrorData,
  TraceContextMeta,
} from '@factory/droid-sdk-core/protocol/shared';
import { logError, logException, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { OtelTracing, SpanName } from '@factory/logging/tracing';
import { assertNever } from '@factory/utils/errors';

import { debugLog } from '../utils/debug-log';
import {
  admitSharedSessionRequest,
  getConnectionResolver,
  getSharedSessionScope,
  getSharedSessionTarget,
  isPermissionAnswerAllowedForSharedSession,
  isSharedSessionViewer,
} from './auth/shared-session';
import { SharedSessionTarget } from './enums';
import {
  createInternalErrorResponse,
  createMethodNotFoundResponse,
  parseEnvelope,
  parseEnvelopeValue,
  serializeDaemonMessage,
} from './envelope-helpers';

import type { DaemonRequestMethod } from './core/types';
import type { BaseRequestHandler } from './handlers/base-request-handler';
import type { DroidRequestHandler } from './handlers/droid-request-handler';
import type { BaseResponse } from './handlers/types';
import type {
  DispatchResult,
  IAuthedDaemonConnection,
  SharedSessionAdmission,
} from './types';
import type {
  BaseResponseFailure,
  JsonRpcMessage,
} from '@factory/droid-sdk-core/protocol/shared';
import type { Context } from '@opentelemetry/api';

const DAEMON_RELAY_METHODS: ReadonlySet<string> = new Set(
  Object.values(DaemonRelayMethod)
);

type PendingResponseHandler = Pick<
  DroidRequestHandler,
  | 'admitsPendingRequestAnswer'
  | 'getPendingRequestMethod'
  | 'getPendingRequestSessionId'
  | 'getSessionTags'
  | 'handleAskUserResponse'
  | 'handlePermissionResponse'
  | 'handlePickOptionsResponse'
  | 'handleSessionPresenceReport'
  | 'isPendingRequestRoutedToSession'
>;

export class RequestDispatcher {
  private readonly byMethod = new Map<
    string,
    () => Promise<BaseRequestHandler>
  >();

  private readonly debug: boolean;

  private readonly pendingResponseHandler: PendingResponseHandler;

  constructor(debug: boolean, pendingResponseHandler: PendingResponseHandler) {
    this.debug = debug;
    this.pendingResponseHandler = pendingResponseHandler;
  }

  bind(
    methods: readonly DaemonRequestMethod[],
    load: () => Promise<BaseRequestHandler>
  ): void {
    let pending: Promise<BaseRequestHandler> | undefined;
    const getHandler = (): Promise<BaseRequestHandler> => {
      pending ??= load().catch((error: unknown) => {
        pending = undefined;
        throw error;
      });
      return pending;
    };
    for (const method of methods) {
      if (this.byMethod.has(method)) {
        throw new MetaError('Duplicate daemon capability method', { method });
      }
      this.byMethod.set(method, getHandler);
    }
  }

  has(method: string): boolean {
    return this.byMethod.has(method);
  }

  /** Legacy serialized entrypoint; internal callers use the object dispatch path. */
  async handleMessage(
    connection: IAuthedDaemonConnection,
    message: string
  ): Promise<string | null> {
    const parsed = parseEnvelope(message);
    const response = await this.handleParsedMessage(connection, parsed);
    return response
      ? serializeDaemonMessage(
          response,
          parsed.kind === 'request' ? parsed.request.method : undefined
        )
      : null;
  }

  /** Dispatches an owned object without imposing network frame size limits. */
  async handleProtocolMessage(
    connection: IAuthedDaemonConnection,
    message: JsonRpcMessage
  ): Promise<JsonRpcMessage | null> {
    return await this.handleParsedMessage(
      connection,
      parseEnvelopeValue(message)
    );
  }

  async handleParsedMessage(
    connection: IAuthedDaemonConnection,
    parsed: ReturnType<typeof parseEnvelopeValue>
  ): Promise<JsonRpcMessage | null> {
    const serve = async (): Promise<JsonRpcMessage | null> => {
      const result = await this.dispatchEnvelope(connection, parsed);
      return result
        ? RequestDispatcher.buildResponse(result.response, result.traceContext)
        : null;
    };
    if (parsed.kind !== 'request') return await serve();
    return await OtelTracing.trace(SpanName.DAEMON_RPC_REQUEST, serve, {
      parentContext: OtelTracing.extractContext(parsed.request._meta),
    });
  }

  private async dispatchEnvelope(
    connection: IAuthedDaemonConnection,
    parsed: ReturnType<typeof parseEnvelope>
  ): Promise<DispatchResult | null> {
    if (parsed.kind === 'parse_error') {
      logException(
        new MetaError('Invalid JSON-RPC message format'),
        '[Daemon] Error while parsing message'
      );
      return {
        response: parsed.response,
      };
    }

    if (parsed.kind === 'response') {
      this.handleResponse(connection, parsed.response);
      return null;
    }

    if (parsed.kind === 'notification') {
      // Notifications get no response, so an unknown one is dropped silently:
      // clients may send ones newer than this daemon.
      if (
        parsed.notification.method ===
        DaemonClientNotificationMethod.REPORT_SESSION_PRESENCE
      ) {
        this.pendingResponseHandler.handleSessionPresenceReport(
          connection,
          parsed.notification
        );
      }
      return null;
    }

    const { request, protocolVersionMismatch } = parsed;

    if (this.debug) {
      debugLog('JSON-RPC handling method:', { method: request.method });
    }

    const traceContext = OtelTracing.extractContext(request._meta);

    try {
      return await this.routeRequest(
        connection,
        request,
        traceContext,
        protocolVersionMismatch
      );
    } catch (error) {
      logException(error, '[Daemon] Error while handling JSON-RPC request', {
        method: request.method,
        requestId: request.id,
      });

      return {
        response: createInternalErrorResponse(request.id),
        traceContext,
        method: request.method,
      };
    }
  }

  private handleResponse(
    connection: IAuthedDaemonConnection,
    response: JsonRpcBaseResponse
  ): void {
    const requestId = response.id;
    if (requestId === null || requestId === undefined || requestId === '') {
      logError('[Daemon] JSON-RPC response missing request ID', {
        cause: 'error' in response ? response.error : undefined,
      });
      return;
    }

    const method =
      this.pendingResponseHandler.getPendingRequestMethod(requestId);

    // A member may answer only requests that belong to its own session or
    // one of its side chats, never another session's by guessing an id, and
    // only with one-time permission outcomes. A viewer may answer nothing.
    // A dropped answer leaves the request pending for a valid one.
    const sharedSession = getSharedSessionScope(connection.user);
    if (
      sharedSession &&
      (isSharedSessionViewer(sharedSession) ||
        !this.isAnswerInSharedSessionScope(connection, String(requestId)) ||
        (method === DaemonDroidEvent.REQUEST_PERMISSION &&
          !isPermissionAnswerAllowedForSharedSession(response)))
    ) {
      logWarn('[Daemon] Dropping response from a shared session connection', {
        requestId,
        sessionId: sharedSession.sessionId,
      });
      return;
    }

    // A caller the worker of a pending request is not known to serve answers
    // nothing, whatever its response says. A response has no reply to carry
    // the refusal: dropped like a shared session's, it leaves the request
    // pending for a caller that worker serves.
    const dropped =
      "[Daemon] Dropping response from a caller the request's worker cannot serve";
    try {
      if (
        method !== undefined &&
        !this.pendingResponseHandler.admitsPendingRequestAnswer(response)
      ) {
        logWarn(dropped, { requestId, reason: 'No worker known to serve it' });
        return;
      }
    } catch (error) {
      if (!(error instanceof PeerProtocolTooOldError)) throw error;
      logWarn(dropped, { requestId, reason: error.message });
      return;
    }

    const resolver = getConnectionResolver(connection, (sessionId) =>
      this.pendingResponseHandler.isPendingRequestRoutedToSession(
        String(requestId),
        sessionId
      )
    );

    switch (method) {
      case DaemonDroidEvent.REQUEST_PERMISSION:
        this.pendingResponseHandler.handlePermissionResponse(
          response,
          resolver
        );
        break;
      case DaemonDroidEvent.ASK_USER:
        this.pendingResponseHandler.handleAskUserResponse(response, resolver);
        break;
      case DaemonDroidEvent.PICK_OPTIONS:
        this.pendingResponseHandler.handlePickOptionsResponse(response);
        break;
      case DaemonDroidEvent.SESSION_NOTIFICATION:
      case DaemonDroidEvent.SESSION_PAGE:
        break;
      case undefined:
        logError('[Daemon] No pending request found for JSON-RPC response', {
          requestId,
        });
        break;
      default: {
        const exhaustiveCheck: never = method;
        logError('[Daemon] No handler for JSON-RPC response with method', {
          type: exhaustiveCheck,
          requestId,
        });
      }
    }
  }

  private isAnswerInSharedSessionScope(
    connection: IAuthedDaemonConnection,
    requestId: string
  ): boolean {
    const sharedSession = getSharedSessionScope(connection.user);
    if (!sharedSession) return true;
    if (
      this.pendingResponseHandler.isPendingRequestRoutedToSession(
        requestId,
        sharedSession.sessionId
      )
    ) {
      return true;
    }
    const sessionId =
      this.pendingResponseHandler.getPendingRequestSessionId(requestId);
    return (
      sessionId !== undefined &&
      getSharedSessionTarget(
        connection.user,
        sessionId,
        this.pendingResponseHandler.getSessionTags(sessionId)
      ) === SharedSessionTarget.SideChat
    );
  }

  /**
   * A member connection's request with only the fields it may set, or the
   * response refusing it. Every member request is admitted here, before any
   * handler runs; other connections pass through unchanged.
   */
  private admitRequest(
    connection: IAuthedDaemonConnection,
    request: JsonRpcBaseRequest
  ): { request: JsonRpcBaseRequest } | { response: BaseResponse } {
    const scope = getSharedSessionScope(connection.user);
    if (!scope) return { request };
    const admission = admitSharedSessionRequest({
      scope,
      user: connection.user,
      method: request.method,
      params: request.params,
      getSessionTags: (sessionId) =>
        this.pendingResponseHandler.getSessionTags(sessionId),
    });
    if (admission.admitted) {
      return { request: { ...request, params: admission.params } };
    }
    return {
      response: {
        type: 'response',
        id: request.id,
        error: RequestDispatcher.admissionRefusalError(
          admission.refusal,
          request.method
        ),
      },
    };
  }

  private static admissionRefusalError(
    refusal: Extract<SharedSessionAdmission, { admitted: false }>['refusal'],
    method: string
  ): BaseResponseFailure['error'] {
    switch (refusal) {
      case 'method':
        return {
          code: JsonRpcErrorCode.INVALID_REQUEST,
          message:
            'This method is not available on a shared session connection',
          data: { method },
        };
      case 'fields':
        return {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          message:
            'These settings are not available on a shared session connection',
          data: { method },
        };
      case 'viewer':
        // No `data.method`: clients read that as a method this daemon is too
        // old to offer a member.
        return {
          code: JsonRpcErrorCode.INVALID_REQUEST,
          message:
            'This method is not available to a viewer of a shared session',
        };
      case 'session':
        // Out-of-scope sessions are refused as if they did not exist.
        return {
          code: JsonRpcErrorCode.ENTITY_NOT_FOUND,
          message: 'Session not found',
        };
      default:
        return assertNever(refusal);
    }
  }

  private async routeRequest(
    connection: IAuthedDaemonConnection,
    request: JsonRpcBaseRequest,
    traceContext?: Context,
    protocolVersionMismatch?: JsonRpcProtocolVersionMismatchErrorData | null
  ): Promise<DispatchResult> {
    const method = request.method;
    // handleMessage has already started the daemon.rpc_request envelope span
    // with the extracted traceContext as parent, so every code path here
    // (including error fallbacks) runs inside that span's active context.

    let response: BaseResponse;

    const load = this.byMethod.get(method);
    const admitted = this.admitRequest(connection, request);

    if ('response' in admitted) {
      response = admitted.response;
    } else if (load) {
      const handler = await load();
      response = await handler.handleRequest(connection, admitted.request);
    } else if (DAEMON_RELAY_METHODS.has(method)) {
      response = {
        type: 'response',
        id: request.id,
        error: {
          code: JsonRpcErrorCode.INVALID_REQUEST,
          // Older SDKs match this exact message as proof of daemon liveness.
          // Keep the wire sentinel; newer clients present Remote Control guidance.
          message:
            'Relay is not available on this daemon instance. Start the daemon with --remote-access to enable relay capability.',
        },
      };
    } else {
      logError('[Daemon] No handler for JSON-RPC request method', {
        data: protocolVersionMismatch,
        method,
        requestId: request.id,
      });

      response = createMethodNotFoundResponse(
        request.id,
        method,
        protocolVersionMismatch
      );
    }

    return { response, traceContext, method };
  }

  private static buildResponse(
    response: BaseResponse,
    traceContext?: Context
  ): JsonRpcMessage {
    const _meta: TraceContextMeta = {};
    OtelTracing.injectContext(
      _meta,
      traceContext ?? OtelTracing.getCurrentContext()
    );
    return {
      ...response,
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      _meta: _meta.traceparent ? _meta : undefined,
    };
  }
}
