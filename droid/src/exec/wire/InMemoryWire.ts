import { JsonRpcWireCloseReason } from '@/exec/wire/enums';
import type { JsonRpcWire, JsonRpcWireCloseEvent } from '@/exec/wire/types';

import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

export class InMemoryWire implements JsonRpcWire {
  private readonly messageHandlers = new Set<
    (message: JsonRpcMessage) => void
  >();

  private readonly closeHandlers = new Set<
    (event: JsonRpcWireCloseEvent) => void
  >();

  private readonly outboundHandlers = new Set<
    (message: JsonRpcMessage) => void
  >();

  private inputClosed = false;

  private closeEventEmitted = false;

  private disposed = false;

  write(message: JsonRpcMessage): void {
    if (this.disposed) {
      return;
    }

    for (const handler of this.outboundHandlers) {
      handler(structuredClone(message));
    }
  }

  onMessage(handler: (message: JsonRpcMessage) => void): () => void {
    if (this.disposed || this.inputClosed) {
      return () => {};
    }

    this.messageHandlers.add(handler);
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  onClose(handler: (event: JsonRpcWireCloseEvent) => void): () => void {
    if (this.disposed) {
      return () => {};
    }
    if (this.closeEventEmitted) {
      handler({ reason: JsonRpcWireCloseReason.PeerClosed });
      return () => {};
    }

    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  onOutbound(handler: (message: JsonRpcMessage) => void): () => void {
    if (this.disposed) {
      return () => {};
    }

    this.outboundHandlers.add(handler);
    return () => {
      this.outboundHandlers.delete(handler);
    };
  }

  deliverInbound(message: JsonRpcMessage): void {
    if (this.disposed || this.inputClosed) {
      return;
    }

    for (const handler of this.messageHandlers) {
      handler(structuredClone(message));
    }
  }

  closeFromPeer(): void {
    if (this.closeEventEmitted || this.disposed) {
      return;
    }

    this.closeEventEmitted = true;
    this.inputClosed = true;
    const event = { reason: JsonRpcWireCloseReason.PeerClosed };
    for (const handler of this.closeHandlers) {
      handler(event);
    }
  }

  closeInput(): void {
    this.inputClosed = true;
    this.messageHandlers.clear();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.closeInput();
    this.closeHandlers.clear();
    this.outboundHandlers.clear();
    this.disposed = true;
  }
}
