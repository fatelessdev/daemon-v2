import {
  DaemonClientNotificationMethod,
  DaemonConnectionEvent,
  DaemonConnectionMethod,
  DaemonCronEvent,
  DaemonDesktopMethod,
  DaemonDroidEvent,
  DaemonDroidMethod,
  DaemonManagementMethod,
  DaemonRelayEvent,
  DaemonRelayMethod,
  DaemonSessionEvent,
  DaemonSessionPresenceEvent,
  DaemonSessionTransferEvent,
  DaemonSettingsMethod,
  DaemonTerminalEvent,
  DaemonTerminalMethod,
  DaemonWorktreeEvent,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidClientMethod,
  DroidServerMethod,
} from '@factory/droid-sdk-core/protocol/droid';

import { serializeDaemonMessage } from './envelope-helpers';

import type { ServerChannel } from '../transport-protocol/ServerChannel';
import type { ServerTransport } from './types';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

const RECOGNIZED_RPC_TELEMETRY_METHODS: ReadonlySet<string> = new Set([
  ...Object.values(DaemonConnectionMethod),
  ...Object.values(DaemonConnectionEvent),
  ...Object.values(DaemonTerminalMethod),
  ...Object.values(DaemonTerminalEvent),
  ...Object.values(DaemonDroidMethod),
  ...Object.values(DaemonDroidEvent),
  ...Object.values(DaemonSettingsMethod),
  ...Object.values(DaemonManagementMethod),
  ...Object.values(DaemonDesktopMethod),
  ...Object.values(DaemonRelayMethod),
  ...Object.values(DaemonRelayEvent),
  ...Object.values(DaemonCronEvent),
  ...Object.values(DaemonSessionTransferEvent),
  ...Object.values(DaemonSessionEvent),
  ...Object.values(DaemonClientNotificationMethod),
  ...Object.values(DaemonSessionPresenceEvent),
  ...Object.values(DaemonWorktreeEvent),
  ...Object.values(DroidServerMethod),
  ...Object.values(DroidClientMethod),
]);

const UNKNOWN_RPC_TELEMETRY_METHOD = 'unknown';

/**
 * Normalizes a JSON-RPC method to the bounded protocol-method vocabulary for
 * telemetry labels so untrusted peers cannot inject arbitrary metric series.
 */
export function getJsonRpcTelemetryMethod(
  message: JsonRpcMessage,
  requestMethod?: string
): string | undefined {
  const rawMethod =
    message.type === 'response' ? requestMethod : message.method;
  if (rawMethod === undefined) return undefined;
  return RECOGNIZED_RPC_TELEMETRY_METHODS.has(rawMethod)
    ? rawMethod
    : UNKNOWN_RPC_TELEMETRY_METHOD;
}

/** Adapts application JSON-RPC strings to a transport-independent byte channel. */
export class ChannelServerTransport implements ServerTransport {
  private readonly channel: ServerChannel;

  readonly peerOnThisMachine: boolean;

  constructor(channel: ServerChannel, peerOnThisMachine: boolean) {
    this.channel = channel;
    this.peerOnThisMachine = peerOnThisMachine;
  }

  send(message: JsonRpcMessage, requestMethod?: string): void {
    this.sendSerialized(
      serializeDaemonMessage(message, requestMethod),
      getJsonRpcTelemetryMethod(message, requestMethod)
    );
  }

  protected sendSerialized(message: string, method?: string): void {
    this.channel.send(Buffer.from(message, 'utf8'), { method });
  }

  enablePayloadCompression(): void {
    this.channel.enablePayloadCompression();
  }

  isOpen(): boolean {
    return this.channel.isOpen();
  }

  close(): void {
    this.channel.close();
  }
}
