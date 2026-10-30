import { z } from 'zod';

import {
  JsonRpcErrorSchema,
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseGenericSchema,
  JsonRpcBaseNotificationSchema,
} from '@factory/droid-sdk-core/protocol/shared';

/** Daemon wire envelopes, including application-defined numeric error codes. */
export const TransportMessageSchema = z.discriminatedUnion('type', [
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseGenericSchema.extend({
    error: JsonRpcErrorSchema.extend({ code: z.number() }).optional(),
  }),
  JsonRpcBaseNotificationSchema,
]);
