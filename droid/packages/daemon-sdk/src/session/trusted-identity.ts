import type { TrustedComputerIdentity } from './types';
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
 * Builds the session-layer identity from a trusted Computer response. Call
 * only after successful discovery; `refetchComputer` must re-read the same
 * trusted source and resolve null when the computer is gone. First-party
 * clients pass their rollout gate; explicit SDK pinning defaults to enabled.
 */
export function trustedIdentityFromComputerResponse(
  computer: ComputerIdentityResponse,
  refetchComputer: () => Promise<ComputerIdentityResponse | null>,
  {
    encryptedRelayTransportEnabled = true,
  }: { encryptedRelayTransportEnabled?: boolean } = {}
): TrustedComputerIdentity | null {
  if (!encryptedRelayTransportEnabled) return null;
  const pin = pinFromComputerResponse(computer);
  if (!pin) return null;
  return {
    pin,
    refresh: async () => {
      const refreshed = await refetchComputer();
      return refreshed ? pinFromComputerResponse(refreshed) : null;
    },
  };
}

export function serverIdentityPinsEqual(
  left: ServerIdentityPin | undefined,
  right: ServerIdentityPin | undefined
): boolean {
  return left?.keyId === right?.keyId && left?.publicKey === right?.publicKey;
}
