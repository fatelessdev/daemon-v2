import { z } from 'zod';

import {
  DESKTOP_AUTH_RELAY_AUTHORIZE_URL_MAX_LENGTH,
  DESKTOP_AUTH_RELAY_CODE_PATTERN,
  DESKTOP_AUTH_RELAY_NONCE_PATTERN,
  DESKTOP_AUTH_RELAY_STATE_PATTERN,
} from './constants';
import { DesktopAuthRelayDesktopState, DesktopAuthRelayStatus } from './enums';

const NonceSchema = z.string().regex(DESKTOP_AUTH_RELAY_NONCE_PATTERN);

/**
 * Sent by a reader when a response carries a variant it does not know. Every
 * client treats it as a failed step, never as success or as signed out.
 */
const UNKNOWN_VARIANT = 'unknown';

/** Body of every endpoint that only names the relay. */
export const DesktopAuthRelayNonceRequestSchema = z.object({
  nonce: NonceSchema,
});

/** Body of `POST /api/desktop/auth-handoff` (web, authenticated). */
export const DesktopAuthRelayCreateRequestSchema = z.object({});

/**
 * 201 from `POST /api/desktop/auth-handoff` (web, authenticated). The nonce
 * shape is enforced where it is read back: request schemas and the desktop.
 */
export const DesktopAuthRelayCreateResponseSchema = z.object({
  nonce: z.string(),
  expiresAt: z.string().datetime(),
  pollIntervalMs: z.number().int().positive(),
  ackTimeoutMs: z.number().int().positive(),
});

/** 200 from `POST /api/desktop/auth-handoff/receive` (desktop). */
export const DesktopAuthRelayReceiveResponseSchema = z
  .discriminatedUnion('desktopState', [
    z.object({
      desktopState: z.literal(DesktopAuthRelayDesktopState.SignedOut),
      ownerEmail: z.string(),
      ownerUserId: z.string(),
      expiresAt: z.string().datetime(),
    }),
    z.object({
      desktopState: z.literal(DesktopAuthRelayDesktopState.SignedInSameUser),
    }),
    z.object({
      desktopState: z.literal(DesktopAuthRelayDesktopState.SignedInOtherUser),
      ownerEmail: z.string(),
    }),
    // Any state a newer backend adds, or a malformed known one: the desktop
    // must not confirm or start a sign-in for it.
    z.object({ desktopState: z.literal(UNKNOWN_VARIANT) }),
  ])
  .catch({ desktopState: UNKNOWN_VARIANT });

/** Body of `POST /api/desktop/auth-handoff/authorize-url` (desktop). */
export const DesktopAuthRelayAuthorizeUrlRequestSchema = z.object({
  nonce: NonceSchema,
  authorizeUrl: z.string().max(DESKTOP_AUTH_RELAY_AUTHORIZE_URL_MAX_LENGTH),
});

/** 200 from `POST /api/desktop/auth-handoff/status` (web, owner only). */
export const DesktopAuthRelayStatusResponseSchema = z.object({
  // An unknown status reads as `pending`: not ready, keep polling until
  // `expiresAt`. An unknown desktop state reads as absent, which never ends
  // the poll as signed in.
  status: z
    .nativeEnum(DesktopAuthRelayStatus)
    .catch(DesktopAuthRelayStatus.Pending),
  desktopState: z
    .nativeEnum(DesktopAuthRelayDesktopState)
    .optional()
    .catch(undefined),
  /** Present exactly once: on the read that moves `ready` to `consumed`. */
  authorizeUrl: z.string().optional(),
  expiresAt: z.string().datetime(),
});

/** Body of `POST /api/desktop/auth-handoff/callback` (web callback page, owner only). */
export const DesktopAuthRelayCallbackRequestSchema = z.object({
  nonce: NonceSchema,
  state: z.string().regex(DESKTOP_AUTH_RELAY_STATE_PATTERN),
  code: z.string().regex(DESKTOP_AUTH_RELAY_CODE_PATTERN),
});

/** 200 from `POST /api/desktop/auth-handoff/result` (desktop polling after Continue). */
export const DesktopAuthRelayResultResponseSchema = z
  .discriminatedUnion('status', [
    z.object({
      status: z.literal('waiting'),
      expiresAt: z.string().datetime(),
    }),
    /** Returned exactly once; the record moves to `delivered`. */
    z.object({
      status: z.literal('code_ready'),
      code: z.string(),
      state: z.string(),
    }),
    z.object({ status: z.literal('declined') }),
    // Any status a newer backend adds, or a malformed known one: the desktop
    // ends the sign-in as failed.
    z.object({ status: z.literal(UNKNOWN_VARIANT) }),
  ])
  .catch({ status: UNKNOWN_VARIANT });
