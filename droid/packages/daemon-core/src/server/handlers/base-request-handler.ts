import { trace } from '@opentelemetry/api';

import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import {
  ClientType,
  JsonRpcBaseRequest,
} from '@factory/droid-sdk-core/protocol/shared';
import { runWithAttribution } from '@factory/logging';
import {
  OtelTracing,
  SpanAttribute,
  SpanName,
  SpanStatusCode,
} from '@factory/logging/tracing';

import type { IAuthedDaemonConnection } from '../types';
import type { BaseResponse } from './types';
import type { ClientRequestAttribution } from '@factory/droid-sdk-core/protocol/shared';
import type { Span } from '@opentelemetry/api';

/**
 * What a connection declared itself as when it authenticated, for the
 * callers taken at their word about what only the backend sends: a message's
 * explicit source, a PR auto-fix message id, the automation surface.
 */
export const TRUSTED_EXPLICIT_USER_MESSAGE_SOURCE_CALLERS = new Set<string>([
  ClientType.Backend,
]);

export abstract class BaseRequestHandler {
  protected abstract dispatch(
    context: IAuthedDaemonConnection,
    request: JsonRpcBaseRequest,
    envelopeSpan?: Span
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
          [SpanAttribute.FACTORY_COMPUTER_PROVIDER]: tracing.machineProvider,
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
        // The frame names its caller or the connection's default applies; a
        // stamping connection has none, so an unnamed request is unknown.
        const res = await runWithAttribution(
          BaseRequestHandler.namedCaller(context, request) ??
            context.requestAttribution,
          async () => await this.dispatch(context, request, envelopeSpan)
        );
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

  /**
   * The caller a frame names. The backend names the automation surface only
   * on a connection it opened to run an automation, so that pair is kept only
   * from a connection that declared itself the backend when it authenticated;
   * from any other the surface is dropped and the rest of the named caller
   * kept. The declaration is not verified, so this narrows who can name the
   * pair and is not proof of who did.
   */
  private static namedCaller(
    context: IAuthedDaemonConnection,
    request: JsonRpcBaseRequest
  ): ClientRequestAttribution | undefined {
    const named = request._meta?.requestAttribution;
    if (
      named?.client !== ClientType.Backend ||
      named.requestSurface !== SessionOrigin.Automation ||
      TRUSTED_EXPLICIT_USER_MESSAGE_SOURCE_CALLERS.has(context.caller)
    ) {
      return named;
    }
    const { requestSurface: _requestSurface, ...unsurfaced } = named;
    return unsurfaced;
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
