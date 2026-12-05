import { logWarn } from '@factory/logging';

import { serializeDaemonMessage } from '../envelope-helpers';

import type { ServerTransport } from '../types';
import type { IpcProcessRef } from '@factory/droid-sdk-core/protocol/node';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

export class IpcServerTransport implements ServerTransport {
  private readonly processRef: IpcProcessRef;

  readonly peerOnThisMachine = true;

  public constructor(processRef: IpcProcessRef) {
    this.processRef = processRef;
  }

  send(message: JsonRpcMessage, requestMethod?: string): void {
    try {
      this.processRef.send?.(
        serializeDaemonMessage(message, requestMethod),
        undefined,
        undefined,
        (error: Error | null) => {
          if (error) {
            logWarn('[Daemon] IPC failed to send daemon message via callback', {
              cause: error,
            });
          }
        }
      );
    } catch (error) {
      logWarn('[Daemon] IPC failed to send daemon message via throw', {
        cause: error,
      });
    }
  }

  isOpen(): boolean {
    return (
      typeof this.processRef.send === 'function' &&
      this.processRef.connected !== false
    );
  }

  close(): void {
    try {
      this.processRef.disconnect?.();
    } catch (error) {
      logWarn('[Daemon] Failed to disconnect daemon IPC connection', {
        cause: error,
      });
    }
  }
}
