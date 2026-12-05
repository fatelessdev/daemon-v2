import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { ClientType } from '@factory/common/shared';
import { SessionTransferPeerError } from '@factory/daemon-core';
import {
  connectWithRetry,
  createWebSocketDaemonClient,
  DaemonMethodUnsupportedError,
  JsonRpcRequestError,
  MANAGED_COMPUTER_MAX_RETRIES,
  resolveTrustedIdentityFromComputerResponse,
} from '@factory/daemon-sdk';
import {
  DaemonSessionTransferRefusalReason,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import { MetaError } from '@factory/logging/errors';
import { ClientUiSurface } from '@factory/logging/tracing';
import {
  getFreshCredentialSnapshot,
  TokenSourceType,
} from '@factory/runtime/auth';
import { getFlag } from '@factory/runtime/feature-flags';

import { getComputerById } from '@/api/computer';
import { getRuntimeAuthConfig } from '@/environment';

import type {
  ConnectSharedSessionPeer,
  SharedSessionPeer,
} from '@factory/daemon-core';
import type { DaemonAuthenticationCredential } from '@factory/daemon-sdk';

/**
 * This daemon's own credential: the CLI login on a laptop, the API key a
 * Droid Computer runs with.
 */
async function daemonCredential(): Promise<DaemonAuthenticationCredential> {
  const snapshot = await getFreshCredentialSnapshot(getRuntimeAuthConfig());
  if (!snapshot) {
    throw new MetaError('This Droid is not signed in');
  }
  if (snapshot.token.type === TokenSourceType.ApiKey) {
    return { apiKey: snapshot.token.token };
  }
  const activeOrganizationId =
    snapshot.activeOrganizationId ?? snapshot.user?.orgId;
  return {
    token: snapshot.token.token,
    ...(activeOrganizationId && { activeOrganizationId }),
  };
}

/**
 * An answer from the peer that refused a request or lacked its method, as
 * the error the session sender reads its failure from. Anything else, such
 * as a timeout or lost connection, is passed through, since the peer may
 * still be serving the request. The peer's own text stays on `cause`, where
 * the logger omits it.
 */
function toPeerError(error: unknown): unknown {
  if (error instanceof DaemonMethodUnsupportedError) {
    return new SessionTransferPeerError({ unsupported: true, cause: error });
  }
  if (error instanceof JsonRpcRequestError) {
    const data = error.error.data;
    const reason =
      data && typeof data === 'object' && 'reason' in data
        ? data.reason
        : undefined;
    const refusalReason = Object.values(
      DaemonSessionTransferRefusalReason
    ).find((value) => value === reason);
    return new SessionTransferPeerError({
      ...(refusalReason && { refusalReason }),
      cause: error,
    });
  }
  return error;
}

/**
 * Dials the agent profile Computer a session copy was reserved on, through
 * the relay URL its create grant came with, as this daemon's own user with
 * the grant, and pinned to the Computer's published identity.
 */
export async function connectSharedSessionPeer({
  grant,
  sessionId,
  computerId,
  relayClientUrl,
  providerType,
  computerIdentity,
}: Parameters<ConnectSharedSessionPeer>[0]): Promise<SharedSessionPeer> {
  if (!providerType) {
    throw new MetaError('Session copy reservation names no provider', {
      computerId,
    });
  }
  const credential = await daemonCredential();
  const resolvedIdentity = resolveTrustedIdentityFromComputerResponse(
    { computerIdentity },
    () => getComputerById(computerId, { sharedSessionId: sessionId }),
    {
      encryptedRelayTransportEnabled: getFlag(
        FactoryFeatureFlags.EncryptedRelayTransport
      ),
    }
  );
  const client = createWebSocketDaemonClient({
    clientSurface: ClientUiSurface.Daemon,
    machineType: MachineType.Computer,
    computerId,
    providerType,
    sharedSessionId: sessionId,
    getCredential: async () => credential,
    trustedIdentity: resolvedIdentity.trustedIdentity ?? undefined,
    plaintextTransportReason: resolvedIdentity.plaintextTransportReason,
  });
  await connectWithRetry({
    client,
    url: relayClientUrl,
    authParams: {
      ...credential,
      sharedSessionGrant: grant.value,
      caller: ClientType.CLI,
    },
    providerType,
    // The reservation woke the Computer, which can take this long to answer.
    maxRetries: MANAGED_COMPUTER_MAX_RETRIES,
  });
  const peer: SharedSessionPeer = {
    importSession: (params) =>
      client.importSession(params).catch((error: unknown) => {
        throw toPeerError(error);
      }),
    addUserMessage: (params) =>
      client.addUserMessage(params).catch((error: unknown) => {
        throw toPeerError(error);
      }),
    close: () => client.disconnect(),
  };
  return peer;
}
