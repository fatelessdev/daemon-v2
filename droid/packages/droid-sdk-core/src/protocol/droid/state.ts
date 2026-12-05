import { MESSAGE_SENDER_KIND_PROTOCOL_VERSION } from '../sessionV2/constants';
import { withMessageSenderHeaderInContent } from '../sessionV2/serializeConversation';
import { isProtocolVersionAtLeast } from '../shared/schemas';
import { AMBIENT_HELD_NOTICE_ID_PREFIX } from '../tools/constants';
import { AgentTurnCompletionReason, SessionNotificationType } from './enums';
import {
  createMessageIdProjectionSchema,
  createMessageProjectionSchema,
  messageIdProjectionSchema,
  messageListProjectionSchema,
  notificationMessageListProjectionSchema,
  senderMessageProjectionSchema,
  sessionHistoryProjectionSchema,
  sessionNotificationProjectionSchema,
} from './schemas/projection';

import type { JsonRpcMessage } from '../shared/types';

const HOST_RESOURCE_PROTOCOL_VERSION = '1.328.0';

// Peers at or above this version skip projection entirely, so it is the
// highest cutoff of every rule below.
const PROJECTION_FREE_PROTOCOL_VERSION = [
  ...Object.values(MESSAGE_SENDER_KIND_PROTOCOL_VERSION),
].reduce(
  (highest, version) =>
    isProtocolVersionAtLeast(highest, version) ? highest : version,
  HOST_RESOURCE_PROTOCOL_VERSION
);

// The first version whose clients hide the held notice and draw the "Droid
// stayed quiet" row instead; an older client shows the notice as a message
// from Droid.
const AMBIENT_HELD_ROW_PROTOCOL_VERSION = '1.320.0';

function isAmbientHeldNoticeId(id: string): boolean {
  return (
    id.length > AMBIENT_HELD_NOTICE_ID_PREFIX.length &&
    id.startsWith(AMBIENT_HELD_NOTICE_ID_PREFIX)
  );
}

function isAmbientHeldNotice(message: unknown): boolean {
  const parsed = messageIdProjectionSchema.safeParse(message);
  return parsed.success && isAmbientHeldNoticeId(parsed.data.id);
}

function withoutAmbientHeldNotices(messages: unknown[]): unknown[] | undefined {
  if (!messages.some(isAmbientHeldNotice)) return undefined;
  return messages.filter((message) => !isAmbientHeldNotice(message));
}

// History arrives as `session.messages` (load_session, initialize_session) or
// `messages` (get_session_messages); matched by shape so both RPC hops, which
// do not all know the request method, filter the same way.
function projectHistoryResult(result: unknown): unknown {
  const session = sessionHistoryProjectionSchema.safeParse(result);
  if (session.success) {
    const messages = withoutAmbientHeldNotices(session.data.session.messages);
    if (!messages) return result;
    return {
      ...session.data,
      session: { ...session.data.session, messages },
    };
  }
  const page = messageListProjectionSchema.safeParse(result);
  if (page.success) {
    const messages = withoutAmbientHeldNotices(page.data.messages);
    if (!messages) return result;
    return { ...page.data, messages };
  }
  return result;
}

/**
 * A message whose sender kind the peer predates, with the sender's header
 * written into its text and no sender, as a daemon that predates the kind
 * stores it. A reader that rejects the sender would drop the message.
 */
function withSenderForPeer(
  message: unknown,
  peerVersion: string | undefined
): unknown {
  const parsed = senderMessageProjectionSchema.safeParse(message);
  if (!parsed.success) return message;
  const { sender, content, ...rest } = parsed.data;
  if (!sender) return message;
  const introduced = MESSAGE_SENDER_KIND_PROTOCOL_VERSION[sender.kind];
  if (!introduced || isProtocolVersionAtLeast(peerVersion, introduced)) {
    return message;
  }
  return {
    ...rest,
    content: withMessageSenderHeaderInContent(sender, content),
  };
}

/** The list projected, or undefined when no message in it changed. */
function withSendersForPeer(
  messages: unknown[],
  peerVersion: string | undefined
): unknown[] | undefined {
  const projected = messages.map((message) =>
    withSenderForPeer(message, peerVersion)
  );
  return projected.some((message, index) => message !== messages[index])
    ? projected
    : undefined;
}

function projectHistorySenders(
  result: unknown,
  peerVersion: string | undefined
): unknown {
  const session = sessionHistoryProjectionSchema.safeParse(result);
  if (session.success) {
    const messages = withSendersForPeer(
      session.data.session.messages,
      peerVersion
    );
    if (!messages) return result;
    return { ...session.data, session: { ...session.data.session, messages } };
  }
  const page = messageListProjectionSchema.safeParse(result);
  if (page.success) {
    const messages = withSendersForPeer(page.data.messages, peerVersion);
    if (!messages) return result;
    return { ...page.data, messages };
  }
  return result;
}

/**
 * Message senders as the peer can read them, in loaded history, a created
 * message, and a daemon's optimistic messages.
 */
function projectSendersForPeer(
  message: JsonRpcMessage,
  peerVersion: string | undefined
): JsonRpcMessage {
  if (message.type === 'request') return message;
  if (message.type === 'response') {
    if (message.result === undefined) return message;
    const result = projectHistorySenders(message.result, peerVersion);
    return result === message.result ? message : { ...message, result };
  }
  const session = sessionNotificationProjectionSchema.safeParse(message.params);
  if (session.success) {
    const created = createMessageProjectionSchema.safeParse(
      session.data.notification
    );
    if (!created.success) return message;
    const projected = withSenderForPeer(created.data.message, peerVersion);
    if (projected === created.data.message) return message;
    return {
      ...message,
      params: {
        ...session.data,
        notification: { ...created.data, message: projected },
      },
    };
  }
  const list = notificationMessageListProjectionSchema.safeParse(
    message.params
  );
  if (!list.success) return message;
  const messages = withSendersForPeer(list.data.messages, peerVersion);
  return messages
    ? { ...message, params: { ...list.data, messages } }
    : message;
}

function projectHostResourceRulesForPeer(
  message: JsonRpcMessage,
  peerVersion: string | undefined
): JsonRpcMessage | undefined {
  if (isProtocolVersionAtLeast(peerVersion, HOST_RESOURCE_PROTOCOL_VERSION)) {
    return message;
  }
  const showsHeldNoticeAsMessage = !isProtocolVersionAtLeast(
    peerVersion,
    AMBIENT_HELD_ROW_PROTOCOL_VERSION
  );
  if (message.type === 'response') {
    if (!showsHeldNoticeAsMessage || message.result === undefined) {
      return message;
    }
    const result = projectHistoryResult(message.result);
    return result === message.result ? message : { ...message, result };
  }
  const parsed = sessionNotificationProjectionSchema.safeParse(message.params);
  if (!parsed.success) return message;
  const { notification } = parsed.data;
  if (showsHeldNoticeAsMessage) {
    const created = createMessageIdProjectionSchema.safeParse(notification);
    if (created.success && isAmbientHeldNoticeId(created.data.message.id)) {
      return undefined;
    }
  }
  if (
    notification.type === SessionNotificationType.AGENT_TURN_COMPLETED &&
    notification.reason === AgentTurnCompletionReason.HostResourcesExhausted
  ) {
    return {
      ...message,
      params: {
        ...parsed.data,
        notification: {
          ...notification,
          reason: AgentTurnCompletionReason.Error,
        },
      },
    };
  }
  return message;
}

/**
 * Project at both RPC send boundaries: the daemon and external peer can
 * differ. Returns undefined for a message the peer should not receive.
 */
export function projectDroidMessageForPeer(
  message: JsonRpcMessage,
  peerVersion: string | undefined
): JsonRpcMessage | undefined {
  if (
    message.type === 'request' ||
    isProtocolVersionAtLeast(peerVersion, PROJECTION_FREE_PROTOCOL_VERSION)
  ) {
    return message;
  }
  const projected = projectHostResourceRulesForPeer(message, peerVersion);
  return projected && projectSendersForPeer(projected, peerVersion);
}
