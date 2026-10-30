import { trace } from '@opentelemetry/api';

import { JsonRpcBaseRequest } from '@factory/droid-sdk-core/protocol/shared';
import {
  getRequestAttributionLogContext,
  getRequestStore,
  runRequestStore,
  type RequestLocalContext,
} from '@factory/logging';
import {
  OtelTracing,
  SpanAttribute,
  SpanName,
  SpanStatusCode,
} from '@factory/logging/tracing';

import type { BaseResponse } from './types';
import type { IAuthedDaemonConnection } from '../types';
import type { Span } from '@opentelemetry/api';

function clearRequestAttribution(
  context: RequestLocalContext
): RequestLocalContext {
  const {
    clientType: _clientType,
    sdkLanguage: _sdkLanguage,
    sdkVersion: _sdkVersion,
    requestAttribution: _requestAttribution,
    ...rest
  } = context;
  return rest;
}

export abstract class BaseRequestHandler {
  protected abstract dispatch(
    context: IAuthedDaemonConnection,
    request: JsonRpcBaseRequest
  ): BaseResponse | Promise<BaseResponse>;

  /**
   * Synchronous teardown for resources the handler owns, run by
   * `core.shutdown()`. Stateless handlers implement it as a no-op.
   */
  abstract shutdown(): void;

  /**
   * Dispatches a JSON-RPC request to the concrete handler implementation
   * and stamps RPC-level attributes on the active envelope span (the
   * `daemon.rpc_request` span owned by `RequestDispatcher`).
   *
   * MUST be called from within the envelope span's trace context — the
   * dispatcher invokes this handler synchronously inside its
   * `OtelTracing.trace(SpanName.DAEMON_RPC_REQUEST, ...)` callback. If
   * the active span is something else (or absent), attribute stamping
   * silently moves to the wrong span.
   */
  async handleRequest(
    context: IAuthedDaemonConnection,
    request: JsonRpcBaseRequest
  ): Promise<BaseResponse> {
    const sessionId = BaseRequestHandler.extractSessionId(request.params);
    const tracing = context.tracingMetadata;
    const envelopeSpan = trace.getActiveSpan();
    if (envelopeSpan) {
      envelopeSpan.setAttributes({
        [SpanAttribute.RPC_METHOD]: request.method,
        [SpanAttribute.RPC_REQUEST_ID]: request.id,
        [SpanAttribute.RPC_FACTORY_PROTOCOL_VERSION]:
          request.factoryProtocolVersion,
        ...(sessionId && { [SpanAttribute.SESSION_ID]: sessionId }),
        // Client-supplied context from the authenticate handshake.
        // Survives ad-blocker-killed OTLP exports because it travels on
        // the WebSocket frame, not via the browser's trace exporter.
        ...(tracing?.app && {
          [SpanAttribute.FACTORY_CLIENT_SURFACE]: tracing.app,
        }),
        ...(tracing?.machineType && {
          [SpanAttribute.FACTORY_MACHINE_TYPE]: tracing.machineType,
        }),
        ...(tracing?.machineProvider && {
          [SpanAttribute.FACTORY_MACHINE_PROVIDER]: tracing.machineProvider,
        }),
        ...(tracing?.daemonTransport && {
          [SpanAttribute.FACTORY_DAEMON_TRANSPORT]: tracing.daemonTransport,
        }),
        // The per-episode connectAttemptId/Trigger are high-cardinality and only
        // meaningful for the connect handshake, so they are stamped on the
        // authenticate span in daemon-connection-handler rather than propagated
        // onto every per-request envelope span for the connection lifetime.
      });
    }

    const result = await OtelTracing.trace(
      SpanName.DAEMON_RPC_DISPATCH,
      async (dispatchSpan) => {
        const requestAttribution = context.requestAttribution;
        const dispatch = async () => await this.dispatch(context, request);
        const ambientContext = clearRequestAttribution(getRequestStore() ?? {});
        const requestContext = requestAttribution
          ? {
              ...ambientContext,
              requestAttribution,
              ...getRequestAttributionLogContext(requestAttribution),
            }
          : ambientContext;
        const res = await runRequestStore(requestContext, dispatch);
        if (res.error) {
          BaseRequestHandler.markError(dispatchSpan, res.error.code);
        }
        return res;
      }
    );

    if (result.error && envelopeSpan) {
      BaseRequestHandler.markError(envelopeSpan, result.error.code);
    }

    return result;
  }

  private static extractSessionId(params: unknown): string | undefined {
    if (typeof params !== 'object' || params === null) return undefined;
    if (!('sessionId' in params)) return undefined;
    const sessionId: unknown = params.sessionId;
    return typeof sessionId === 'string' ? sessionId : undefined;
  }

  /** Apply JSON-RPC error status + code to a span. */
  private static markError(span: Span, code: number): void {
    span.setStatus({ code: SpanStatusCode.ERROR });
    span.setAttributes({
      [SpanAttribute.ERROR_TYPE]: String(code),
      [SpanAttribute.RPC_RESPONSE_STATUS_CODE]: String(code),
    });
  }
}
