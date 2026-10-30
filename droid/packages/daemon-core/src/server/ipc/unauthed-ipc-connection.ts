import { UnauthedDaemonConnection } from '../unauthed-daemon-connection';
import { AuthedIpcConnection } from './authed-ipc-connection';
import { IpcServerTransport } from './ipc-server-transport';

import type { CreateAuthedDaemonConnectionParams } from '../types';
import type { IpcProcessRef } from '@factory/droid-sdk-core/protocol/node';

export class UnauthedIpcConnection extends UnauthedDaemonConnection {
  private readonly transport: IpcServerTransport;

  public constructor(processRef: IpcProcessRef) {
    const transport = new IpcServerTransport(processRef);
    super(transport);
    this.transport = transport;
  }

  createAuthenticatedConnection(
    params: CreateAuthedDaemonConnectionParams
  ): AuthedIpcConnection {
    return new AuthedIpcConnection({
      ...params,
      unauthenticatedConnection: this,
    });
  }

  getTransport(): IpcServerTransport {
    return this.transport;
  }
}
