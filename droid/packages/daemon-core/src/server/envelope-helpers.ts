import {
  DaemonDroidEvent,
  DaemonDroidMethod,
  DaemonListListeningPortsRequestSchema,
  DaemonReportSessionPresenceNotificationSchema,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  type JsonRpcMessage,
  JsonRpcBaseNotificationSchema,
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseSchema,
  JsonRpcErrorCode,
  type JsonRpcBaseNotification,
  type JsonRpcBaseRequest,
  type JsonRpcBaseResponse,
  type JsonRpcProtocolVersionMismatchErrorData,
} from '@factory/droid-sdk-core/protocol/shared';
import { logWarn, logWarnOnce } from '@factory/logging';
import { countJsonArrayElements } from '@factory/utils/json';
import { getClientMessageWindow } from '@factory/utils/messages';
import { inspectJsonRpcEnvelope } from '@factory/utils/protocol';

import { CLIENT_FRAME_TARGET_BYTES } from './constants/constants';

import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

const JSON_ARRAY_WARNING_THRESHOLD = 10_000;

function hasMessageList(
  value: object
): value is { messages: FactoryDroidMessage[] } {
  return 'messages' in value && Array.isArray(value.messages);
}

function describeMessageWindow(
  method: string | undefined,
  result: unknown,
  frame: (windowed: object) => JsonRpcMessage
) {
  if (typeof result !== 'object' || result === null) return undefined;
  if (
    method === DaemonDroidMethod.LOAD_SESSION ||
    method === DaemonDroidMethod.INITIALIZE_SESSION
  ) {
    if (
      !('session' in result) ||
      typeof result.session !== 'object' ||
      result.session === null ||
      !hasMessageList(result.session)
    )
      return undefined;
    const { session } = result;
    return {
      messages: session.messages,
      withMessages: (window: FactoryDroidMessage[]) =>
        frame({
          ...result,
          session: { ...session, messages: window },
          hasOlderMessages: true,
        }),
    };
  }
  if (
    method === DaemonDroidMethod.GET_SESSION_MESSAGES &&
    hasMessageList(result)
  ) {
    return {
      messages: result.messages.toReversed(),
      withMessages: (window: FactoryDroidMessage[]) => {
        const page = window.toReversed();
        return frame({
          ...result,
          messages: page,
          hasMore: true,
          nextCursor: page.at(-1)?.id,
        });
      },
    };
  }
  return undefined;
}

/** The message window of a frame that carries one: a reply's result, or a page. */
function describeFrameWindow(message: JsonRpcMessage, method?: string) {
  if ('result' in message) {
    return describeMessageWindow(method, message.result, (result) => ({
      ...message,
      result,
    }));
  }
  if (
    !('method' in message) ||
    message.method !== DaemonDroidEvent.SESSION_PAGE ||
    typeof message.params !== 'object' ||
    message.params === null ||
    !('page' in message.params)
  )
    return undefined;
  // A page is a load's result sent as a notification.
  const { params } = message;
  return describeMessageWindow(
    DaemonDroidMethod.LOAD_SESSION,
    params.page,
    (page) => ({ ...message, params: { ...params, page } })
  );
}

/** External frame codec, including the existing bounded history-window policy. */
export function serializeDaemonMessage(
  message: JsonRpcMessage,
  method?: string
): string {
  const serialized = JSON.stringify(message);
  if (Buffer.byteLength(serialized, 'utf8') <= CLIENT_FRAME_TARGET_BYTES)
    return serialized;
  const windowed = describeFrameWindow(message, method);
  if (!windowed || windowed.messages.length <= 1) return serialized;
  const serializeWithCount = (count: number): string =>
    JSON.stringify(
      windowed.withMessages(
        getClientMessageWindow(windowed.messages, count).messages
      )
    );
  let lo = 1;
  let hi = windowed.messages.length - 1;
  let fitted: string | undefined;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = serializeWithCount(mid);
    if (Buffer.byteLength(candidate, 'utf8') <= CLIENT_FRAME_TARGET_BYTES) {
      fitted = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  logWarn('[Daemon] Shrunk oversized response to fit client frame target', {
    method: method ?? ('method' in message ? message.method : undefined),
    requestId: ('id' in message ? message.id : undefined) ?? undefined,
    totalCount: windowed.messages.length,
    count: fitted ? lo - 1 : 1,
    limit: CLIENT_FRAME_TARGET_BYTES,
  });
  return fitted ?? serializeWithCount(1);
}

type ParsedEnvelope =
  | {
      kind: 'request';
      request: JsonRpcBaseRequest;
      protocolVersionMismatch: JsonRpcProtocolVersionMismatchErrorData | null;
    }
  | {
      kind: 'response';
      response: JsonRpcBaseResponse;
      protocolVersionMismatch: JsonRpcProtocolVersionMismatchErrorData | null;
    }
  | {
      kind: 'notification';
      notification: JsonRpcBaseNotification;
      protocolVersionMismatch: JsonRpcProtocolVersionMismatchErrorData | null;
    }
  | {
      kind: 'parse_error';
      response: {
        type: 'response';
        id: string | null;
        error: {
          code: JsonRpcErrorCode;
          message: string;
          data?: {
            protocolVersionMismatch?: JsonRpcProtocolVersionMismatchErrorData;
          };
        };
      };
    };

function createParseErrorResponse(
  protocolVersionMismatch?: JsonRpcProtocolVersionMismatchErrorData | null
) {
  return {
    type: 'response' as const,
    id: null,
    error: {
      code: JsonRpcErrorCode.PARSE_ERROR,
      message: 'Parse error' as const,
      data: protocolVersionMismatch ? { protocolVersionMismatch } : undefined,
    },
  };
}

/** Validates an already decoded message with the same defaults as wire frames. */
export function parseEnvelopeValue(messageObj: unknown): ParsedEnvelope {
  const { protocolVersionMismatch } = inspectJsonRpcEnvelope(messageObj);
  const aggregateArrayElements = countJsonArrayElements(messageObj);
  if (aggregateArrayElements >= JSON_ARRAY_WARNING_THRESHOLD) {
    logWarn('[Daemon] Large inbound JSON-RPC array payload', {
      count: aggregateArrayElements,
      limit: JSON_ARRAY_WARNING_THRESHOLD,
    });
  }
  const responseResult = JsonRpcBaseResponseSchema.safeParse(messageObj);
  if (responseResult.success) {
    return {
      kind: 'response',
      response: responseResult.data,
      protocolVersionMismatch,
    };
  }

  const requestResult = JsonRpcBaseRequestSchema.safeParse(messageObj);
  if (requestResult.success) {
    return {
      kind: 'request',
      request: requestResult.data,
      protocolVersionMismatch,
    };
  }

  const notificationResult =
    JsonRpcBaseNotificationSchema.safeParse(messageObj);
  if (notificationResult.success) {
    return {
      kind: 'notification',
      notification: notificationResult.data,
      protocolVersionMismatch,
    };
  }

  return {
    kind: 'parse_error',
    response: createParseErrorResponse(protocolVersionMismatch),
  };
}

export function parseEnvelope(message: string): ParsedEnvelope {
  let messageObj: unknown;

  try {
    messageObj = JSON.parse(message);
  } catch (parseError) {
    logWarn('[Daemon] Failed to parse JSON-RPC envelope', {
      cause: parseError,
    });
    return {
      kind: 'parse_error',
      response: createParseErrorResponse(),
    };
  }

  return parseEnvelopeValue(messageObj);
}

export function createMethodNotFoundResponse(
  id: string,
  method: string,
  protocolVersionMismatch?: JsonRpcProtocolVersionMismatchErrorData | null
) {
  return {
    type: 'response' as const,
    id,
    error: {
      code: JsonRpcErrorCode.METHOD_NOT_FOUND,
      message: `Method not found: ${method}`,
      data: protocolVersionMismatch ? { protocolVersionMismatch } : undefined,
    },
  };
}

export function createInternalErrorResponse(id: string) {
  return {
    type: 'response' as const,
    id,
    error: {
      code: JsonRpcErrorCode.INTERNAL_ERROR,
      message: 'Internal error',
    },
  };
}

/** What an open client sends on a timer, whether or not anyone is there. */
const ACTIVITY_NEUTRAL_MESSAGE_SCHEMAS = [
  DaemonReportSessionPresenceNotificationSchema,
  DaemonListListeningPortsRequestSchema,
];

/**
 * Whether a decoded client message should not count as activity that keeps
 * the daemon or its computer awake. A focused tab reports viewing every few
 * seconds for as long as it stays open, and an open session asks what is
 * listening as often, so neither may renew the idle clock the heartbeat
 * reports to the backend; everything else does.
 */
export function isActivityNeutralClientMessage(message: string): boolean {
  const named = ACTIVITY_NEUTRAL_MESSAGE_SCHEMAS.filter((schema) =>
    message.includes(schema.shape.method.value)
  );
  if (named.length === 0) return false;
  try {
    const parsed: unknown = JSON.parse(message);
    return named.some((schema) => schema.safeParse(parsed).success);
  } catch (error) {
    // Once only: this runs before authentication, and parseEnvelope reports
    // each malformed message anyway.
    logWarnOnce(
      'activity-neutral-malformed-message',
      '[Daemon] Malformed activity-neutral client message',
      { cause: error }
    );
    return false;
  }
}
