import {
  FACTORY_PROTOCOL_VERSION,
  JSONRPC_VERSION,
  LEGACY_FACTORY_API_VERSION,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  escapeJsonLineSeparators,
  JsonRpcErrorCode,
  JsonRpcMessageSchema,
  LfLineDecoder,
  type JsonRpcMessage,
} from '@factory/droid-sdk-core/protocol/shared';

import { JsonRpcWireCloseReason } from '@/exec/wire/enums';
import type { JsonRpcWire, JsonRpcWireCloseEvent } from '@/exec/wire/types';

export class StdioWire implements JsonRpcWire {
  private readonly messageHandlers = new Set<
    (message: JsonRpcMessage) => void
  >();

  private readonly closeHandlers = new Set<
    (event: JsonRpcWireCloseEvent) => void
  >();

  private readonly inputDecoder = new LfLineDecoder();

  private inputListening = false;

  private signalHandlers:
    | Record<'SIGINT' | 'SIGTERM' | 'SIGHUP', () => void>
    | undefined;

  private parentDisconnectHandler: (() => void) | undefined;

  private stdoutErrorHandler:
    | ((error: NodeJS.ErrnoException) => void)
    | undefined;

  private closeReason: JsonRpcWireCloseReason | undefined;

  private outputClosed = false;

  private disposed = false;

  onMessage(handler: (message: JsonRpcMessage) => void): () => void {
    if (this.disposed) {
      return () => {};
    }

    this.messageHandlers.add(handler);
    this.ensureInput();
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  onClose(handler: (event: JsonRpcWireCloseEvent) => void): () => void {
    if (this.disposed) {
      return () => {};
    }

    this.closeHandlers.add(handler);
    this.ensureLifecycleListeners();
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  write(message: JsonRpcMessage): void {
    if (this.outputClosed || this.disposed) {
      return;
    }

    this.ensureOutputListener();
    const serialized = escapeJsonLineSeparators(JSON.stringify(message));
    try {
      process.stdout.write(`${serialized}\n`);
    } catch (error) {
      this.closeOutput(error);
    }
  }

  closeInput(): void {
    if (!this.inputListening) {
      return;
    }

    this.inputListening = false;
    process.stdin.removeListener('data', this.handleInputData);
    process.stdin.removeListener('end', this.handleInputClosed);
    process.stdin.removeListener('close', this.handleInputClosed);
    this.inputDecoder.reset();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.closeInput();
    this.removeLifecycleListeners();
    this.messageHandlers.clear();
    this.closeHandlers.clear();
    this.disposed = true;
  }

  private ensureInput(): void {
    if (this.inputListening || this.disposed) {
      return;
    }

    this.inputListening = true;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', this.handleInputData);
    process.stdin.once('end', this.handleInputClosed);
    process.stdin.once('close', this.handleInputClosed);
  }

  private readonly handleLine = (line: string): void => {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.emitParseError('Invalid JSON');
      return;
    }
    const result = JsonRpcMessageSchema.safeParse(parsed);
    if (!result.success) {
      this.emitParseError('Invalid JSON-RPC message');
      return;
    }
    for (const handler of this.messageHandlers) {
      handler(result.data);
    }
  };

  private emitParseError(message: string): void {
    this.write({
      jsonrpc: JSONRPC_VERSION,
      type: 'response',
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      id: null,
      error: { code: JsonRpcErrorCode.PARSE_ERROR, message },
    });
  }

  private readonly handleInputData = (chunk: string | Buffer): void => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    for (const line of this.inputDecoder.push(text)) {
      this.handleLine(line);
    }
  };

  private readonly handleInputClosed = (): void => {
    for (const line of this.inputDecoder.finish()) {
      this.handleLine(line);
    }
    this.closeInput();
    this.emitClose({ reason: JsonRpcWireCloseReason.InputClosed });
  };

  private ensureLifecycleListeners(): void {
    if (this.signalHandlers || this.disposed || this.closeReason) {
      return;
    }

    const createSignalHandler = (signal: NodeJS.Signals) => (): void => {
      this.emitClose({ reason: JsonRpcWireCloseReason.Signal, signal });
    };
    this.signalHandlers = {
      SIGINT: createSignalHandler('SIGINT'),
      SIGTERM: createSignalHandler('SIGTERM'),
      SIGHUP: createSignalHandler('SIGHUP'),
    };
    this.parentDisconnectHandler = () => {
      this.emitClose({
        reason: JsonRpcWireCloseReason.ParentDisconnected,
      });
    };
    process.on('SIGINT', this.signalHandlers.SIGINT);
    process.on('SIGTERM', this.signalHandlers.SIGTERM);
    process.on('SIGHUP', this.signalHandlers.SIGHUP);
    process.once('disconnect', this.parentDisconnectHandler);
  }

  private ensureOutputListener(): void {
    if (this.stdoutErrorHandler || this.disposed) {
      return;
    }

    this.stdoutErrorHandler = (error) => {
      this.closeOutput(error);
    };
    process.stdout.on('error', this.stdoutErrorHandler);
  }

  private removeLifecycleListeners(): void {
    this.removeCloseSourceListeners();
    if (this.stdoutErrorHandler) {
      process.stdout.removeListener('error', this.stdoutErrorHandler);
      this.stdoutErrorHandler = undefined;
    }
  }

  private removeCloseSourceListeners(keepParentDisconnect = false): void {
    if (this.signalHandlers) {
      process.removeListener('SIGINT', this.signalHandlers.SIGINT);
      process.removeListener('SIGTERM', this.signalHandlers.SIGTERM);
      process.removeListener('SIGHUP', this.signalHandlers.SIGHUP);
      this.signalHandlers = undefined;
    }
    if (this.parentDisconnectHandler && !keepParentDisconnect) {
      process.removeListener('disconnect', this.parentDisconnectHandler);
      this.parentDisconnectHandler = undefined;
    }
  }

  /**
   * A failed stdout write leaves the peer missing a message it was owed, and
   * later writes cannot be trusted to reach it. Close the output rather than
   * retrying, so the owner is told instead of waiting.
   */
  private closeOutput(error: unknown): void {
    this.outputClosed = true;
    this.emitClose({ reason: JsonRpcWireCloseReason.OutputClosed, error });
  }

  private emitClose(event: JsonRpcWireCloseEvent): void {
    const ownerLost =
      event.reason === JsonRpcWireCloseReason.OutputClosed ||
      event.reason === JsonRpcWireCloseReason.ParentDisconnected ||
      event.reason === JsonRpcWireCloseReason.PeerClosed;
    const draining =
      this.closeReason === JsonRpcWireCloseReason.InputClosed ||
      this.closeReason === JsonRpcWireCloseReason.Signal;
    if (
      this.disposed ||
      (this.closeReason !== undefined && !(draining && ownerLost))
    ) {
      return;
    }

    // EOF starts a graceful drain, but losing the owner must still interrupt it.
    this.closeReason = event.reason;
    this.removeCloseSourceListeners(!ownerLost);
    for (const handler of this.closeHandlers) {
      handler(event);
    }
  }
}
