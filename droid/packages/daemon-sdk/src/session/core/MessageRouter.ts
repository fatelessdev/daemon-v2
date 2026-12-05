import { EventEmitter } from 'eventemitter3';
import { z } from 'zod';

import {
  DaemonDroidEvent,
  DaemonConnectionEvent,
  DaemonCronEvent,
  DaemonRelayEvent,
  DaemonSessionEvent,
  DaemonSessionNotificationSchema,
  DaemonSessionPageNotificationSchema,
  DaemonSessionTransferEvent,
  DaemonSessionTransferProgressNotificationSchema,
  DaemonRequestPermissionSchema,
  DaemonAskUserSchema,
  DaemonPickOptionsSchema,
  DaemonConnectionStatusNotificationSchema,
  DaemonCronStateChangedNotificationSchema,
  DaemonSessionArchiveStateChangedNotificationSchema,
  DaemonOptimisticMessageNotificationSchema,
  DaemonRelayStatusChangedNotificationSchema,
  DaemonWorktreeBranchChangedNotificationSchema,
  DaemonWorktreeRemovedNotificationSchema,
  DaemonWorktreeEvent,
  DaemonSessionPresenceEvent,
  DaemonSessionPresenceNotificationSchema,
  RelayAuthResponseType,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  JsonRpcMessageSchema,
  JsonRpcBaseResponseSchema,
  JsonRpcErrorCode,
  JsonRpcMessageType,
  type JsonRpcProtocolVersionMismatchErrorData,
} from '@factory/droid-sdk-core/protocol/shared';

import {
  logInfo,
  logWarn,
  OtelTracing,
  inspectJsonRpcEnvelope,
} from '../../deps';
import { SpanName, SpanAttribute } from '../../enums';
import { MetaError } from '../../errors';
import { normalizeZodIssuePath } from '../../RequestEngine';
import { JsonRpcRequestError } from '../errors';

import type { MessageRouterEvents } from './types';

interface MessageRouterOptions {
  emitReceiveSpans?: boolean;
}

export class MessageRouter extends EventEmitter<MessageRouterEvents> {
  private readonly emitReceiveSpans: boolean;

  constructor(options: MessageRouterOptions = {}) {
    super();
    this.emitReceiveSpans = options.emitReceiveSpans ?? true;
  }

  private traceReceive(
    spanName:
      | typeof SpanName.WEB_RECEIVE_NOTIFICATION
      | typeof SpanName.WEB_RECEIVE_PERMISSION_REQUEST
      | typeof SpanName.WEB_RECEIVE_ASK_USER_REQUEST
      | typeof SpanName.WEB_RECEIVE_PICK_OPTIONS_REQUEST,
    callback: () => void,
    options: {
      attributes: Record<string, string>;
      parentContext: ReturnType<typeof OtelTracing.extractContext>;
    }
  ): void {
    if (!this.emitReceiveSpans) {
      callback();
      return;
    }

    OtelTracing.trace(spanName, callback, options);
  }

  route(message: Record<string, unknown>): void {
    try {
      this.routeMessage(message);
    } catch (error) {
      logWarn('[Daemon] Message router failed to route message', {
        cause: error,
      });
      const routedError =
        error instanceof JsonRpcRequestError
          ? error
          : new MetaError('Failed to route message', { cause: error });

      this.emit('error', routedError, message);
    }
  }

  private routeMessage(message: Record<string, unknown>): void {
    // Relay handshake frames share the socket with JSON-RPC traffic and are
    // settled by the relay-auth listener, but the transport's ongoing message
    // handler is already installed when they arrive, so they reach the router
    // too. They are not JSON-RPC, so parsing them would fail the envelope's
    // discriminator and report a routing error on every relay-backed connect.
    if (MessageRouter.isRelayHandshakeFrame(message)) {
      return;
    }

    const { protocolVersionMismatch } = inspectJsonRpcEnvelope(message);

    // First, parse with the base JSON-RPC schema to get the message type
    const baseMsg = JsonRpcMessageSchema.parse(message);

    // Route based on message type, then parse with specific schemas
    if (baseMsg.type === JsonRpcMessageType.Response) {
      // Use base response schema to avoid union matching issues with result types
      // The specific result schema is not validated here - RequestManager handles type casting
      const msg = JsonRpcBaseResponseSchema.parse(message);

      // check if error is undefined, then we always have a requestId
      // otherwise, we need to handle missing requestId
      if (msg.error === undefined) {
        this.emit('response', { response: msg, requestId: msg.id });
      } else {
        this.emit('response', { response: msg, requestId: msg.id ?? null });
      }
    } else if (baseMsg.type === JsonRpcMessageType.Request) {
      // Handle different request types based on method
      if (baseMsg.method === DaemonDroidEvent.REQUEST_PERMISSION) {
        const msg = DaemonRequestPermissionSchema.parse(message);

        // Create span for receiving permission request, linked to daemon's trace context
        const traceContext = OtelTracing.extractContext(msg._meta);
        this.traceReceive(
          SpanName.WEB_RECEIVE_PERMISSION_REQUEST,
          () => {
            logInfo('[Daemon] Message router received permission request', {
              requestId: msg.id,
              sessionId: msg.params.sessionId,
              method: msg.method,
              count: msg.params.toolUses.length,
            });
            this.emit('permissionRequest', {
              request: msg,
              requestId: msg.id,
              sessionId: msg.params.sessionId,
            });
          },
          {
            attributes: {
              [SpanAttribute.RPC_METHOD]: msg.method,
              [SpanAttribute.RPC_REQUEST_ID]: msg.id,
              [SpanAttribute.SESSION_ID]: msg.params.sessionId,
            },
            parentContext: traceContext,
          }
        );
      } else if (baseMsg.method === DaemonDroidEvent.ASK_USER) {
        const msg = DaemonAskUserSchema.parse(message);

        const traceContext = OtelTracing.extractContext(msg._meta);
        this.traceReceive(
          SpanName.WEB_RECEIVE_ASK_USER_REQUEST,
          () => {
            logInfo('[Daemon] Message router received ask-user request', {
              requestId: msg.id,
              sessionId: msg.params.sessionId,
              method: msg.method,
              count: msg.params.questions.length,
              toolCallId: msg.params.toolCallId,
            });

            this.emit('askUserRequest', {
              request: msg,
              requestId: msg.id,
              sessionId: msg.params.sessionId,
            });
          },
          {
            attributes: {
              [SpanAttribute.RPC_METHOD]: msg.method,
              [SpanAttribute.RPC_REQUEST_ID]: msg.id,
              [SpanAttribute.SESSION_ID]: msg.params.sessionId,
            },
            parentContext: traceContext,
          }
        );
      } else if (baseMsg.method === DaemonDroidEvent.PICK_OPTIONS) {
        const msg = DaemonPickOptionsSchema.parse(message);

        const traceContext = OtelTracing.extractContext(msg._meta);
        this.traceReceive(
          SpanName.WEB_RECEIVE_PICK_OPTIONS_REQUEST,
          () => {
            logInfo('[Daemon] Message router received pick-options request', {
              requestId: msg.id,
              sessionId: msg.params.sessionId,
              method: msg.method,
              count: msg.params.rows.length,
              toolCallId: msg.params.toolCallId,
            });

            this.emit('pickOptionsRequest', {
              request: msg,
              requestId: msg.id,
              sessionId: msg.params.sessionId,
            });
          },
          {
            attributes: {
              [SpanAttribute.RPC_METHOD]: msg.method,
              [SpanAttribute.RPC_REQUEST_ID]: msg.id,
              [SpanAttribute.SESSION_ID]: msg.params.sessionId,
            },
            parentContext: traceContext,
          }
        );
      } else {
        const rpcError = {
          code: JsonRpcErrorCode.METHOD_NOT_FOUND,
          message: `Method not found: ${baseMsg.method}`,
          data: protocolVersionMismatch
            ? { protocolVersionMismatch }
            : undefined,
        };

        throw new JsonRpcRequestError(rpcError.message, rpcError, baseMsg.id);
      }
    } else if (baseMsg.type === JsonRpcMessageType.Notification) {
      // Handle different notification types based on method
      if (baseMsg.method === DaemonConnectionEvent.CONNECTION_STATUS) {
        const msg = DaemonConnectionStatusNotificationSchema.parse(message);
        this.emit('connectionStatus', msg.params);
      } else if (baseMsg.method === DaemonRelayEvent.STATUS_CHANGED) {
        const msg = DaemonRelayStatusChangedNotificationSchema.parse(message);
        this.emit('relayStatusChanged', msg.params);
      } else if (baseMsg.method === DaemonCronEvent.STATE_CHANGED) {
        const msg = DaemonCronStateChangedNotificationSchema.parse(message);
        this.emit('cronStateChanged', msg.params);
      } else if (baseMsg.method === DaemonSessionTransferEvent.PROGRESS) {
        const msg =
          DaemonSessionTransferProgressNotificationSchema.parse(message);
        this.emit('sessionTransferProgress', msg.params);
      } else if (baseMsg.method === DaemonSessionEvent.ARCHIVE_STATE_CHANGED) {
        const msg =
          DaemonSessionArchiveStateChangedNotificationSchema.parse(message);
        this.emit('sessionArchiveStateChanged', msg.params);
      } else if (baseMsg.method === DaemonSessionEvent.OPTIMISTIC_MESSAGE) {
        const msg = DaemonOptimisticMessageNotificationSchema.parse(message);
        this.emit('optimisticMessage', msg.params);
      } else if (baseMsg.method === DaemonWorktreeEvent.BRANCH_CHANGED) {
        const msg =
          DaemonWorktreeBranchChangedNotificationSchema.parse(message);
        this.emit('worktreeBranchChanged', msg.params);
      } else if (baseMsg.method === DaemonWorktreeEvent.REMOVED) {
        const msg = DaemonWorktreeRemovedNotificationSchema.parse(message);
        this.emit('worktreeRemoved', msg.params);
      } else if (baseMsg.method === DaemonSessionPresenceEvent.PRESENCE) {
        // Presence is advisory and refreshed every few seconds, so one this
        // client cannot read (an activity a newer daemon added) is skipped
        // rather than reported as a routing error.
        const parsed =
          DaemonSessionPresenceNotificationSchema.safeParse(message);
        const params = parsed.success ? parsed.data.params : undefined;
        if (params?.activity !== undefined) {
          this.emit('sessionPresence', {
            ...params,
            activity: params.activity,
          });
        }
      } else if (baseMsg.method === DaemonDroidEvent.SESSION_NOTIFICATION) {
        try {
          const msg = DaemonSessionNotificationSchema.parse(message);

          // Create span for receiving notification, linked to daemon's trace context
          const traceContext = OtelTracing.extractContext(msg._meta);
          this.traceReceive(
            SpanName.WEB_RECEIVE_NOTIFICATION,
            () => {
              // Session notification - extract notification data from the params
              this.emit('notification', {
                notification: msg.params.notification,
                sessionId: msg.params.sessionId,
                ...(msg.params.observed && { observed: true }),
              });
            },
            {
              attributes: {
                [SpanAttribute.RPC_METHOD]: msg.method,
                [SpanAttribute.SESSION_ID]: msg.params.sessionId,
                [SpanAttribute.NOTIFICATION_TYPE]: msg.params.notification.type,
              },
              parentContext: traceContext,
            }
          );
        } catch (error) {
          if (
            this.swallowUnsupportedSessionNotificationIfNeeded(
              message,
              error,
              protocolVersionMismatch
            )
          ) {
            return;
          }

          throw error;
        }
      } else if (baseMsg.method === DaemonDroidEvent.SESSION_PAGE) {
        // A load's result, handed on in this step like the notifications
        // around it. What is reported of one this client cannot read names
        // where it failed to parse, never what it held.
        const parsed = DaemonSessionPageNotificationSchema.safeParse(message);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          throw new MetaError('Unreadable session page', {
            requestId: DaemonSessionPageNotificationSchema.shape.params
              .pick({ requestId: true })
              .safeParse(baseMsg.params).data?.requestId,
            code: issue?.code,
            reason: issue && normalizeZodIssuePath(issue.path),
          });
        }
        const msg = parsed.data;
        this.traceReceive(
          SpanName.WEB_RECEIVE_NOTIFICATION,
          () => {
            this.emit('sessionPage', msg.params);
          },
          {
            attributes: { [SpanAttribute.RPC_METHOD]: msg.method },
            parentContext: OtelTracing.extractContext(msg._meta),
          }
        );
      } else {
        if (protocolVersionMismatch) {
          logInfo(
            '[Daemon] Message router ignoring unsupported notification due to protocol version mismatch',
            {
              data: protocolVersionMismatch,
              method: protocolVersionMismatch.method,
              requestId: protocolVersionMismatch.requestId ?? undefined,
              type: protocolVersionMismatch.messageType,
            }
          );
          return;
        }

        throw new MetaError('Unknown notification type');
      }
    } else {
      // This should never happen if our schemas are correct
      throw new MetaError('Unexpected message type after validation');
    }
  }

  private swallowUnsupportedSessionNotificationIfNeeded(
    message: Record<string, unknown>,
    error: unknown,
    protocolVersionMismatch: JsonRpcProtocolVersionMismatchErrorData | null
  ): boolean {
    if (!MessageRouter.isUnsupportedSessionNotificationParseError(error)) {
      return false;
    }

    const sessionId = MessageRouter.getNestedString(message, [
      'params',
      'sessionId',
    ]);
    const notificationType = MessageRouter.getNestedString(message, [
      'params',
      'notification',
      'type',
    ]);

    logInfo(
      '[Daemon] Message router received unsupported session notification',
      {
        type: notificationType ?? undefined,
        isError: !!protocolVersionMismatch,
        version: protocolVersionMismatch?.localFactoryProtocolVersion,
        sessionId: sessionId ?? undefined,
      }
    );

    return true;
  }

  private static isRelayHandshakeFrame(
    message: Record<string, unknown>
  ): boolean {
    const type = message.type;
    return (
      type === RelayAuthResponseType.AuthOk ||
      type === RelayAuthResponseType.AuthError
    );
  }

  private static isUnsupportedSessionNotificationParseError(
    error: unknown
  ): error is z.ZodError {
    return (
      error instanceof z.ZodError &&
      error.issues.some((issue) =>
        MessageRouter.isUnsupportedNotificationTypeIssue(issue)
      )
    );
  }

  private static isUnsupportedNotificationTypeIssue(
    issue: z.ZodIssue
  ): boolean {
    if (
      issue.code === z.ZodIssueCode.invalid_union_discriminator &&
      MessageRouter.isNotificationTypePath(issue.path)
    ) {
      return true;
    }

    if (
      issue.code !== z.ZodIssueCode.invalid_union ||
      !MessageRouter.isNotificationPath(issue.path)
    ) {
      return false;
    }

    return issue.unionErrors.every((unionError) =>
      unionError.issues.some(
        (unionIssue) =>
          (unionIssue.code === z.ZodIssueCode.invalid_literal ||
            unionIssue.code === z.ZodIssueCode.invalid_enum_value) &&
          MessageRouter.isNotificationTypePath(unionIssue.path)
      )
    );
  }

  private static isNotificationPath(path: (string | number)[]): boolean {
    return (
      path.length === 2 && path[0] === 'params' && path[1] === 'notification'
    );
  }

  private static isNotificationTypePath(path: (string | number)[]): boolean {
    return (
      path.length === 3 &&
      path[0] === 'params' &&
      path[1] === 'notification' &&
      path[2] === 'type'
    );
  }

  private static getNestedString(
    value: Record<string, unknown>,
    path: string[]
  ): string | null {
    let current: unknown = value;

    for (const segment of path) {
      if (current === null || typeof current !== 'object') {
        return null;
      }

      current = Reflect.get(current, segment);
    }

    return typeof current === 'string' ? current : null;
  }
}
