import { z } from 'zod';

import { RelayCloseCode } from '../../shared';
import {
  RelayAuthErrorCode,
  RelayAuthResponseType,
  RelayFailureDisposition,
} from '../enums';

export const RelayAuthenticateResponseSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal(RelayAuthResponseType.AuthOk),
    /** Routing context for client/tunnel channels; absent on agent admission. */
    clientId: z.string().uuid().optional(),
  }),
  z.object({
    type: z.literal(RelayAuthResponseType.AuthError),
    message: z.string(),
    code: z.nativeEnum(RelayAuthErrorCode).optional().catch(undefined),
    retryable: z.boolean().optional(),
    retryAfterMs: z.number().int().positive().optional(),
  }),
]);

/**
 * Classifies a failed relay handshake, for every peer that dials the relay.
 *
 * An `auth_error` frame is read first: the relay's `retryable` verdict when it
 * sent one, its code otherwise. Relays that predate frame codes sent a frame
 * with neither only when whoami rejected the credential, so that shape is
 * terminal. A close without a frame is read from its close code, and a failure
 * with neither is a transport failure, which is transient.
 */
export function relayFailureDisposition({
  authError,
  closeCode,
}: {
  /** The relay's `auth_error` frame, when it sent one before closing. */
  authError?: { code?: RelayAuthErrorCode; retryable?: boolean };
  /** The close code, when the relay closed without an `auth_error` frame. */
  closeCode?: number;
}): RelayFailureDisposition {
  if (authError) {
    if (authError.code === RelayAuthErrorCode.ComputerAlreadyConnected) {
      return RelayFailureDisposition.BoundedRetry;
    }
    if (authError.retryable !== undefined) {
      return authError.retryable
        ? RelayFailureDisposition.Retry
        : RelayFailureDisposition.Terminal;
    }
    switch (authError.code) {
      case RelayAuthErrorCode.ServiceUnavailable:
      case RelayAuthErrorCode.RateLimited:
        return RelayFailureDisposition.Retry;
      case RelayAuthErrorCode.Unauthorized:
      case RelayAuthErrorCode.WrongRegion:
      case undefined:
        return RelayFailureDisposition.Terminal;
      default: {
        const exhaustiveCheck: never = authError.code;
        return exhaustiveCheck;
      }
    }
  }
  switch (closeCode) {
    case RelayCloseCode.Unauthorized:
    case RelayCloseCode.WrongRegion:
    case RelayCloseCode.TamperDetected:
      return RelayFailureDisposition.Terminal;
    case RelayCloseCode.DuplicateComputerConflict:
      return RelayFailureDisposition.BoundedRetry;
    default:
      return RelayFailureDisposition.Retry;
  }
}
