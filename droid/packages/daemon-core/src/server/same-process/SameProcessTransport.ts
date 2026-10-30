import { randomUUID } from 'crypto';

import { ClientType } from '@factory/common/shared';
import { logException } from '@factory/logging';

import { buildAuthGateResponse } from '../auth-gate-response';
import { AuthedDaemonConnection } from '../authed-daemon-connection';

import type { DaemonConnectionHandler } from '../daemon-connection-handler';
import type {
  AuthGateConnection,
  AuthGateResponse,
  CreateAuthedDaemonConnectionParams,
  DaemonUser,
  ServerTransport,
} from '../types';
import type { SameProcessTransportOptions } from './types';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

export class SameProcessTransport implements ServerTransport {
  private readonly deliverToClient: (frame: JsonRpcMessage) => void;

  private readonly connectionHandler: DaemonConnectionHandler;

  private readonly user: DaemonUser;

  private readonly connectionId: string;

  private readonly caller: string;

  private readonly interactive: boolean;

  private readonly sourceSessionId: string | undefined;

  private readonly tracingMetadata: SameProcessTransportOptions['tracingMetadata'];

  private readonly requestAttribution: SameProcessTransportOptions['requestAttribution'];

  private open = true;

  private started = false;

  private gate: AuthGateConnection | null = null;

  private authedConnection: AuthedDaemonConnection | null = null;

  public constructor(opts: SameProcessTransportOptions) {
    this.deliverToClient = opts.deliverToClient;
    this.connectionHandler = opts.connectionHandler;
    this.user = opts.user;
    this.connectionId = opts.connectionId ?? `same-process-${randomUUID()}`;
    this.caller = opts.caller ?? ClientType.CLI;
    this.interactive = opts.interactive ?? true;
    this.sourceSessionId = opts.sourceSessionId;
    this.tracingMetadata = opts.tracingMetadata;
    this.requestAttribution = opts.requestAttribution;
  }

  send(message: JsonRpcMessage): void {
    const snapshot = structuredClone(message);
    this.deliverToClient(snapshot);
  }

  isOpen(): boolean {
    return this.open;
  }

  close(): void {
    this.stop();
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.connectionHandler.authenticateTrustedConnection(this.asGate(), {
      user: this.user,
      connectionId: this.connectionId,
      caller: this.caller,
      interactive: this.interactive,
      sourceSessionId: this.sourceSessionId,
      tracingMetadata: this.tracingMetadata,
      requestAttribution: this.requestAttribution,
      isTrustedSameProcessConnection: true,
    });
  }

  handleInboundFrame(frame: JsonRpcMessage): void {
    void this.connectionHandler
      .handleProtocolMessage(this.asGate(), structuredClone(frame))
      .catch((error) => {
        logException(
          error,
          '[Daemon] Same-process transport inbound handleMessage rejected'
        );
      });
  }

  stop(): void {
    this.open = false;
    this.connectionHandler.handleClose(this.asGate());
  }

  private asGate(): AuthGateConnection {
    if (this.gate) {
      return this.gate;
    }

    const gate: AuthGateConnection = {
      isOpen: () => this.isOpen(),
      close: () => this.close(),
      sendAuthGateResponse: (response: AuthGateResponse) =>
        this.send(buildAuthGateResponse(response)),
      createAuthenticatedConnection: (
        params: CreateAuthedDaemonConnectionParams
      ): AuthedDaemonConnection => {
        if (!this.authedConnection?.isOpen()) {
          this.authedConnection = new AuthedDaemonConnection({
            ...params,
            transport: this,
          });
        }
        return this.authedConnection;
      },
    };

    this.gate = gate;
    return gate;
  }
}
