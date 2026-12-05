/**
 * Daemon remote desktop schemas.
 * These cover the Computer-only VNC desktop: starting it on demand and
 * reporting where a relay tunnel can reach it on the computer's loopback.
 */
import z from 'zod';

import {
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseFailureSchema,
  JsonRpcBaseResponseSuccessSchema,
} from '../../shared';
import {
  DaemonDesktopMethod,
  DaemonDesktopState,
  DaemonDesktopUnavailableReason,
} from './enums';

const DaemonDesktopEndpointSchema = z.object({
  /** Raw RFB port of the VNC server on the computer's loopback. */
  vncPort: z.number().int(),
  /** websockify port that bridges WebSocket clients (noVNC) to the VNC server. */
  webSocketPort: z.number().int(),
  /** HTTP path websockify accepts WebSocket upgrades on. */
  webSocketPath: z.string(),
});

export const DaemonDesktopResultSchema = z.discriminatedUnion('state', [
  DaemonDesktopEndpointSchema.extend({
    state: z.literal(DaemonDesktopState.Running),
  }),
  DaemonDesktopEndpointSchema.extend({
    state: z.literal(DaemonDesktopState.Unavailable),
    reason: z.nativeEnum(DaemonDesktopUnavailableReason),
  }),
]);

// daemon.desktop.ensure
export const DaemonDesktopEnsureRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DaemonDesktopMethod.ENSURE),
    params: z.object({}),
  }
);

export const DaemonDesktopEnsureResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonDesktopResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// daemon.desktop.status
export const DaemonDesktopStatusRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DaemonDesktopMethod.STATUS),
    params: z.object({}),
  }
);

export const DaemonDesktopStatusResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonDesktopResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

/**
 * Reports real keyboard/pointer input, never frames or a periodic keepalive.
 * Receipt uses the daemon transport's existing activity clock. No input
 * content or client-supplied timestamps cross this boundary.
 */
export const DaemonDesktopInputRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDesktopMethod.INPUT),
  params: z.object({}),
});

export const DaemonDesktopInputResultSchema = z.object({});

export const DaemonDesktopInputResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonDesktopInputResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);
