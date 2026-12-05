import { projectDroidMessageForPeer } from '@factory/droid-sdk-core/protocol/droid';

import type {
  AuthedDaemonConnectionParams,
  DaemonConnectionTracingMetadata,
  DaemonUser,
  IAuthedDaemonConnection,
  ServerTransport,
} from './types';
import type {
  JsonRpcMessage,
  ClientRequestAttribution,
} from '@factory/droid-sdk-core/protocol/shared';

/**
 * Authenticated daemon connection. Holds identity/metadata and delegates all
 * I/O to the required injected {@link ServerTransport} (WS / IPC / same-process).
 */
export class AuthedDaemonConnection implements IAuthedDaemonConnection {
  public readonly user: DaemonUser;

  public readonly connectionId: string;

  public readonly interactive: boolean;

  public readonly caller: AuthedDaemonConnectionParams['caller'];

  public readonly tracingMetadata?: DaemonConnectionTracingMetadata;

  public readonly requestAttribution?: ClientRequestAttribution;

  public readonly sourceSessionId?: string;

  public readonly isTrustedSameProcessConnection?: boolean;

  private readonly transport: ServerTransport;

  private authenticated = true;

  public peerFactoryProtocolVersion: string | undefined;

  public constructor(
    params: AuthedDaemonConnectionParams & { transport: ServerTransport }
  ) {
    this.user = params.user;
    this.connectionId = params.connectionId;
    this.tracingMetadata = params.tracingMetadata;
    this.requestAttribution = params.requestAttribution;
    this.sourceSessionId = params.sourceSessionId;
    this.caller = params.caller;
    this.interactive = params.interactive ?? true;
    this.isTrustedSameProcessConnection = params.isTrustedSameProcessConnection;
    this.transport = params.transport;
  }

  get peerOnThisMachine(): boolean {
    return this.transport.peerOnThisMachine === true;
  }

  sendMessage(message: JsonRpcMessage, requestMethod?: string): void {
    // A logout leaves the transport open, and another login may hold it now.
    if (!this.authenticated) return;
    const projected = projectDroidMessageForPeer(
      message,
      this.peerFactoryProtocolVersion
    );
    if (projected) this.transport.send(projected, requestMethod);
  }

  supportsPayloadCompression(): boolean {
    return this.transport.enablePayloadCompression !== undefined;
  }

  enablePayloadCompression(): void {
    this.transport.enablePayloadCompression?.();
  }

  isOpen(): boolean {
    return this.authenticated && this.transport.isOpen();
  }

  /** End this principal's lifetime without closing a transport that can re-authenticate. */
  revokeAuthentication(): void {
    this.authenticated = false;
  }

  close(): void {
    this.revokeAuthentication();
    this.transport.close();
  }
}
