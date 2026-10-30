import { serializeDaemonMessage } from './envelope-helpers';

import type { ServerTransport } from './types';
import type { ServerChannel } from '../transport-protocol/ServerChannel';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

/** Adapts application JSON-RPC strings to a transport-independent byte channel. */
export class ChannelServerTransport implements ServerTransport {
  private readonly channel: ServerChannel;

  constructor(channel: ServerChannel) {
    this.channel = channel;
  }

  send(message: JsonRpcMessage, requestMethod?: string): void {
    this.sendSerialized(serializeDaemonMessage(message, requestMethod));
  }

  protected sendSerialized(message: string): void {
    this.channel.send(Buffer.from(message, 'utf8'));
  }

  isOpen(): boolean {
    return this.channel.isOpen();
  }

  close(): void {
    this.channel.close();
  }
}
