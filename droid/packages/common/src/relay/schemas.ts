import { z } from 'zod';

import {
  RelayCloseCode,
  TraceContextMetaSchema,
} from '@factory/droid-sdk-core/protocol/shared';

import { AuthCredentialSchema } from '../api/shared';
import {
  RelayAuthMethod,
  RelayControlType,
  RelayEnvelopeType,
  RelayFrameType,
  RelayLifecycleState,
} from './enums';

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
 *
 * `catch(undefined)` keeps a code a reader's enum does not know from failing
 * the envelope: a newer writer's code would otherwise reject the whole
 * `TunnelClientDisconnected`, leaving the reader holding a tunnel it was never
 * told to end. Dropping just the field degrades it to an unexplained close,
 * which is the least destructive reading.
 */
const closeCodeShape = {
  closeCode: z.nativeEnum(RelayCloseCode).optional().catch(undefined),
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
    /**
     * Client connections only. How long the relay may hold the authorized
     * connection waiting for the computer's daemon to come online, instead of
     * closing it with ComputerOffline at once, capped at
     * RELAY_AUTH_MAX_AWAIT_COMPUTER_MS. Lets a client authenticate while the
     * computer wakes. Relays that predate it close at once.
     */
    awaitComputerMs: z.number().int().nonnegative().optional(),
  })
);

export const RelayPingSchema = z.object({
  type: z.literal(RelayControlType.Ping),
});

export const RelayPongSchema = z.object({
  type: z.literal(RelayControlType.Pong),
});

/**
 * Every frame on a computer's relay socket, in either direction: a control
 * frame or an envelope.
 */
export const RelayComputerFrameSchema = z.discriminatedUnion('type', [
  RelayPingSchema,
  RelayPongSchema,
  ...RelayEnvelopeSchema.options,
]);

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

/**
 * Optional query for the status endpoint. With `waitMs`, the relay holds the
 * request until the daemon has a fresh frame (newer than `lastFrameAfter`,
 * epoch ms, when given) or `waitMs` passes, capped at
 * RELAY_STATUS_MAX_WAIT_MS, and then answers with the current status. Relays
 * that predate the query ignore it and answer at once.
 */
export const RelayComputerStatusQuerySchema = z.object({
  waitMs: z.coerce.number().int().nonnegative().optional(),
  lastFrameAfter: z.coerce.number().int().nonnegative().optional(),
});
