import z from 'zod';

import { FactoryDroidMessageSchema } from '../../sessionV2/messages/schemas';
import { wireRole } from '../../shared/wire-role';
import { SessionNotificationType } from '../enums';
import { SessionNotificationSchema } from './cli';

// Shapes projectDroidMessageForPeer reads from outgoing messages; passthrough
// keeps the fields it does not read when it rebuilds a message.

export const sessionNotificationProjectionSchema = wireRole(
  SessionNotificationSchema.shape.params
    .extend({ notification: z.record(z.unknown()) })
    .passthrough(),
  'read'
);

export const messageIdProjectionSchema = z.object({ id: z.string() });

export const createMessageIdProjectionSchema = wireRole(
  z.object({
    type: z.literal(SessionNotificationType.CREATE_MESSAGE),
    message: messageIdProjectionSchema,
  }),
  'read'
);

export const senderMessageProjectionSchema = wireRole(
  z
    .object({
      sender: FactoryDroidMessageSchema.shape.sender,
      content: z.array(z.object({ type: z.string() }).passthrough()),
    })
    .passthrough(),
  'read'
);

export const createMessageProjectionSchema = wireRole(
  z
    .object({
      type: z.literal(SessionNotificationType.CREATE_MESSAGE),
      message: z.unknown(),
    })
    .passthrough(),
  'read'
);

export const notificationMessageListProjectionSchema = wireRole(
  z.object({ messages: z.array(z.unknown()) }).passthrough(),
  'read'
);

export const messageListProjectionSchema = z
  .object({ messages: z.array(z.unknown()) })
  .passthrough();

export const sessionHistoryProjectionSchema = wireRole(
  z.object({ session: messageListProjectionSchema }).passthrough(),
  'read'
);
