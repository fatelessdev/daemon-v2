import { RelayTransportSelection } from '../transports/enums';

import type {
  ResolvedTrustedComputerIdentity,
  TrustedComputerIdentity,
} from './types';
import type { ServerIdentityPin } from '@factory/droid-sdk-core/transport-protocol';

/** The identity fields of a computer returned by trusted backend discovery. */
interface ComputerIdentityResponse {
  computerIdentity?: { publicKey: string; keyId: string } | null;
}

function pinFromComputerResponse(
  computer: ComputerIdentityResponse
): ServerIdentityPin | null {
  const identity = computer.computerIdentity;
  return identity
    ? { publicKey: identity.publicKey, keyId: identity.keyId }
    : null;
}

/**
 * Pure resolution of the session-layer identity and, when plaintext is
 * selected, the bounded reason (`plaintext_flag_off` vs `plaintext_no_identity`).
 * Prefer this helper in flag-gated callers so `plaintextTransportReason` can
 * be forwarded explicitly into transport config without shared global state.
 */
export function resolveTrustedIdentityFromComputerResponse(
  computer: ComputerIdentityResponse,
  refetchComputer: () => Promise<ComputerIdentityResponse | null>,
  {
    encryptedRelayTransportEnabled = true,
  }: { encryptedRelayTransportEnabled?: boolean } = {}
): ResolvedTrustedComputerIdentity {
  if (!encryptedRelayTransportEnabled) {
    return {
      trustedIdentity: null,
      plaintextTransportReason: RelayTransportSelection.PlaintextFlagOff,
    };
  }
  const pin = pinFromComputerResponse(computer);
  if (!pin) {
    return {
      trustedIdentity: null,
      plaintextTransportReason: RelayTransportSelection.PlaintextNoIdentity,
    };
  }
  return {
    trustedIdentity: {
      pin,
      refresh: async () => {
        const refreshed = await refetchComputer();
        return refreshed ? pinFromComputerResponse(refreshed) : null;
      },
    },
  };
}

/**
 * Builds the session-layer identity from a trusted Computer response. Call
 * only after successful discovery; `refetchComputer` must re-read the same
 * trusted source and resolve null when the computer is gone. First-party
 * clients pass their rollout gate; explicit SDK pinning defaults to enabled.
 */
export function trustedIdentityFromComputerResponse(
  computer: ComputerIdentityResponse,
  refetchComputer: () => Promise<ComputerIdentityResponse | null>,
  options: { encryptedRelayTransportEnabled?: boolean } = {}
): TrustedComputerIdentity | null {
  return resolveTrustedIdentityFromComputerResponse(
    computer,
    refetchComputer,
    options
  ).trustedIdentity;
}

export function serverIdentityPinsEqual(
  left: ServerIdentityPin | undefined,
  right: ServerIdentityPin | undefined
): boolean {
  return left?.keyId === right?.keyId && left?.publicKey === right?.publicKey;
}
