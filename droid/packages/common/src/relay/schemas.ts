import { z } from 'zod';

import {
  RelayCloseCode,
  TraceContextMetaSchema,
} from '@factory/droid-sdk-core/protocol/shared';

import {
  RelayAuthMethod,
  RelayControlType,
  RelayEnvelopeType,
  RelayFrameType,
  RelayLifecycleState,
} from './enums';
import { AuthCredentialSchema } from '../api/shared';

const withTraceMeta = <TShape extends z.ZodRawShape>(shape: TShape) =>
  z.object({
    ...shape,
    _meta: TraceContextMetaSchema.optional(),
  });

/**
 * Why the daemon dropped a client, forwarded onto the browser's close frame.
 * Optional: peers that predate it omit the field and the relay falls back to
 * a generic close.
 *
 * The code is the whole reason. No free-text field rides alongside it, so
 * there is nothing that can contradict it and no caller-supplied string
 * reaching `close()`, where an over-long reason would be a runtime hazard.
 */
const closeCodeShape = {
  closeCode: z.nativeEnum(RelayCloseCode).optional(),
};

export const RelayEnvelopeSchema = z.discriminatedUnion('type', [
  withTraceMeta({
    type: z.literal(RelayEnvelopeType.ClientConnected),
    clientId: z.string().uuid(),
  }),
  withTraceMeta({
    type: z.literal(RelayEnvelopeType.ClientDisconnected),
    clientId: z.string().uuid(),
    ...closeCodeShape,
  }),
  withTraceMeta({
    type: z.literal(RelayEnvelopeType.ClientFrame),
    clientId: z.string().uuid(),
    frameType: z.nativeEnum(RelayFrameType),
    data: z.string(),
  }),
  withTraceMeta({
    type: z.literal(RelayEnvelopeType.TunnelClientConnected),
    clientId: z.string().uuid(),
    /** Target TCP port on the daemon's localhost */
    port: z.number().int().min(1).max(65535),
  }),
  withTraceMeta({
    type: z.literal(RelayEnvelopeType.TunnelClientDisconnected),
    clientId: z.string().uuid(),
    ...closeCodeShape,
  }),
  withTraceMeta({
    type: z.literal(RelayEnvelopeType.TunnelClientFrame),
    clientId: z.string().uuid(),
    frameType: z.nativeEnum(RelayFrameType),
    data: z.string(),
  }),
]);

/** relay.authenticate = method + credential + optional connection-generation id */
export const RelayAuthenticateRequestSchema = AuthCredentialSchema.and(
  withTraceMeta({
    method: z.literal(RelayAuthMethod.AUTHENTICATE),
    connectionEpoch: z.string().min(1).max(64).optional(),
    /**
     * Shared session a client connection drives as a member. The relay
     * forwards it to the backend access check, which then also admits a
     * member of that session to the service-account computer running it.
     */
    sharedSessionId: z.string().uuid().optional(),
  })
);

const RelayControlSchema = z.object({
  type: z.nativeEnum(RelayControlType),
});

export const RelayPingSchema = RelayControlSchema.refine(
  (v) => v.type === RelayControlType.Ping
);

export const RelayPongSchema = RelayControlSchema.refine(
  (v) => v.type === RelayControlType.Pong
);

export const RelayHealthResponseSchema = z.object({
  githubSha: z.string().optional(),
  /**
   * Legacy clients probe /health and skip relay.authenticate entirely when
   * this field is absent or false, so the relay must keep emitting `true`
   * until pre-always-auth clients (old daemons, stale web bundles) have
   * rolled off. Removal is tracked separately; new clients never read it.
   */
  authRequired: z.boolean().optional(),
  lifecycle: z.nativeEnum(RelayLifecycleState).optional(),
  registryConfigured: z.boolean().optional(),
});

/**
 * Per-computer status reported by the relay's internal observability
 * endpoint. `lastFrameAt` is the ISO timestamp of the most recent inbound
 * frame from the daemon, or `null` when no session exists / the daemon
 * disconnected / no frame has arrived yet. Callers decide liveness by
 * comparing this against COMPUTER_STALE_MS; an absent or stale value
 * means the relay would refuse to forward to the daemon anyway.
 */
export const RelayComputerStatusSchema = z.object({
  lastFrameAt: z.string().datetime().nullable(),
  relayInstanceId: z.string(),
});
