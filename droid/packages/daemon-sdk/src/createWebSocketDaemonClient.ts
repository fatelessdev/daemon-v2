import { MachineType } from '@factory/droid-sdk-core/protocol/daemon';

import { DaemonClient } from './DaemonClient';
import { ClientUiSurface, MetaError } from './deps';
import { WebSocketDaemonTransport } from './transports';
import { getWebSocketConfigForMachine } from './utils';

import type {
  DaemonAuthenticationCredential,
  FactoryDaemonConfig,
} from './session/types';
import type { WebSocketDaemonTransportConfig } from './transports';

async function getLegacyDaemonAuthenticationCredential(
  getAccessToken: () => Promise<string | null>
): Promise<DaemonAuthenticationCredential | null> {
  const token = await getAccessToken();
  return token ? { token } : null;
}

async function withActiveOrganization(
  pendingCredential: Promise<DaemonAuthenticationCredential | null>,
  getActiveOrganizationId: () => Promise<string | null>
): Promise<DaemonAuthenticationCredential | null> {
  const credential = await pendingCredential;
  if (!credential || credential.apiKey !== undefined) {
    return credential;
  }
  const activeOrganizationId = await getActiveOrganizationId();
  return activeOrganizationId
    ? { ...credential, activeOrganizationId }
    : credential;
}

/**
 * Resolve the credential the daemon should be authenticated with. Token
 * credentials also carry the client's selected organization, since the
 * daemon cannot derive a sub-organization from the token itself.
 */
export function getDaemonAuthenticationCredential(
  config: FactoryDaemonConfig
): Promise<DaemonAuthenticationCredential | null> {
  const credential = config.getCredential
    ? config.getCredential()
    : getLegacyDaemonAuthenticationCredential(config.getAccessToken);
  const { getActiveOrganizationId } = config;
  if (!getActiveOrganizationId) {
    return credential;
  }
  return withActiveOrganization(credential, getActiveOrganizationId);
}

export function getDaemonClientSurface(
  clientType: NonNullable<FactoryDaemonConfig['clientType']>
): ClientUiSurface {
  switch (clientType) {
    case 'cli':
      return ClientUiSurface.CliTui;
    case 'desktop':
      return ClientUiSurface.Desktop;
    case 'web':
      return ClientUiSurface.Web;
    case 'sdk':
      return ClientUiSurface.Sdk;
    default: {
      const exhaustiveCheck: never = clientType;
      throw new MetaError('Unhandled daemon client type', {
        clientType: exhaustiveCheck,
      });
    }
  }
}

/**
 * Creates a daemon client over direct or relay WebSocket transport.
 * Pass a trusted computer identity to require authenticated encryption for
 * either a direct or relayed WebSocket connection.
 */
export function createWebSocketDaemonClient(config: {
  machineType: MachineType;
  computerId?: string;
  providerType?: string;
  getCredential?: WebSocketDaemonTransportConfig['getCredential'];
  getAccessToken?: () => Promise<string | null>;
  getActiveOrganizationId?: () => Promise<string | null>;
  sharedSessionId?: string;
  requestTimeout?: number;
  transportConfig?: Partial<WebSocketDaemonTransportConfig>;
  clientSurface?: ClientUiSurface;
  /** Trusted pin and rotation source forwarded unchanged to the transport. */
  trustedIdentity?: WebSocketDaemonTransportConfig['trustedIdentity'];
}): DaemonClient {
  const transport = new WebSocketDaemonTransport({
    ...getWebSocketConfigForMachine(config.machineType),
    ...config.transportConfig,
    isRelayConnection: config.machineType === MachineType.Computer,
    computerId: config.computerId,
    getCredential: config.getCredential,
    getAccessToken: config.getAccessToken,
    getActiveOrganizationId: config.getActiveOrganizationId,
    sharedSessionId: config.sharedSessionId,
    trustedIdentity: config.trustedIdentity,
  });

  switch (config.machineType) {
    case MachineType.Local:
      return new DaemonClient({
        machineType: MachineType.Local,
        requestTimeout: config.requestTimeout,
        clientSurface: config.clientSurface,
        transport,
      });
    case MachineType.Ephemeral:
      return new DaemonClient({
        machineType: MachineType.Ephemeral,
        requestTimeout: config.requestTimeout,
        clientSurface: config.clientSurface,
        transport,
      });
    case MachineType.Computer:
      if (!config.providerType) {
        throw new MetaError(
          'providerType is required when creating a computer daemon client'
        );
      }
      return new DaemonClient({
        machineType: MachineType.Computer,
        providerType: config.providerType,
        requestTimeout: config.requestTimeout,
        clientSurface: config.clientSurface,
        transport,
      });
    default: {
      const exhaustiveCheck: never = config.machineType;
      throw new MetaError('Unsupported type', {
        machineType: exhaustiveCheck,
      });
    }
  }
}

/** Create the default WebSocket client for a session-controller config. */
export function createWebSocketDaemonClientFromConfig(
  config: FactoryDaemonConfig
): DaemonClient {
  return createWebSocketDaemonClient({
    machineType: config.machineType,
    computerId: config.machineId,
    ...(config.machineType === MachineType.Computer
      ? { providerType: config.providerType }
      : {}),
    getCredential: () => getDaemonAuthenticationCredential(config),
    sharedSessionId: config.sharedSessionId,
    trustedIdentity:
      config.machineType === MachineType.Computer
        ? (config.trustedIdentity ?? undefined)
        : undefined,
    requestTimeout: config.requestTimeout,
    clientSurface: getDaemonClientSurface(config.clientType ?? 'web'),
    transportConfig: {
      maxConnectRetries: 0,
      initialRetryDelayMs: 0,
      maxRetryDelayMs: 0,
      connectionTimeoutMs: config.connectionTimeoutMs,
    },
  });
}
