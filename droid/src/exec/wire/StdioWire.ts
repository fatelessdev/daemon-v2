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
  type JsonRpcBaseResponseFailure,
  type JsonRpcError,
  type JsonRpcMessage,
} from '@factory/droid-sdk-core/protocol/shared';

import { REFUSE_FIRST_REQUEST_TIMEOUT_MS } from '@/exec/wire/constants';
import { JsonRpcWireCloseReason } from '@/exec/wire/enums';
import type { JsonRpcWire, JsonRpcWireCloseEvent } from '@/exec/wire/types';

export function failureResponse(
  id: string | null,
  error: JsonRpcError
): JsonRpcBaseResponseFailure {
  return {
    jsonrpc: JSONRPC_VERSION,
    type: 'response',
    factoryApiVersion: LEGACY_FACTORY_API_VERSION,
    factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
    id,
    error,
  };
}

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

  /**
   * `onWritten` runs once stdout has taken the line or reported that it
   * could not. It never runs for a message this wire drops, its output
   * closed or the wire disposed, nor for a write that throws: that one closes
   * the output, which the close handlers hear of instead.
   */
  write(
    message: JsonRpcMessage,
    onWritten?: (error: Error | null | undefined) => void
  ): void {
    if (this.outputClosed || this.disposed) {
      return;
    }

    this.ensureOutputListener();
    const serialized = escapeJsonLineSeparators(JSON.stringify(message));
    try {
      process.stdout.write(`${serialized}\n`, onWritten);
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
    // A closed input drops the rest of the chunk it was closed in too.
    if (!this.inputListening || !line.trim()) return;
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
    this.write(
      failureResponse(null, { code: JsonRpcErrorCode.PARSE_ERROR, message })
    );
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
    // A handler that closed the input on its last line had stopped reading
    // before the end: as when it closes on any earlier line, none is reported.
    if (!this.inputListening) return;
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

/**
 * For a process that will not serve the protocol: answers the first request
 * on stdin with `error`, so its client reads why instead of only an exit
 * code. Settles once stdout has taken that answer, the wire closes, or the
 * timeout passes, and releases stdin either way. The end of stdin closes the
 * wire only while no request has been accepted. Resolves whether stdout
 * still holds the answer then: its peer does not read it, and Node keeps the
 * process alive for a pending stdout write, destroyed stdout included.
 */
export async function refuseFirstRequest(
  error: JsonRpcError
): Promise<boolean> {
  const wire = new StdioWire();
  const settled = Promise.withResolvers<void>();
  let answerPending = false;
  wire.onClose(() => settled.resolve());
  wire.onMessage((message) => {
    if (message.type !== 'request') return;
    // At once: a later request in the same chunk must go unanswered.
    wire.closeInput();
    answerPending = true;
    wire.write(failureResponse(message.id, error), () => {
      answerPending = false;
      settled.resolve();
    });
  });
  const timeout = setTimeout(settled.resolve, REFUSE_FIRST_REQUEST_TIMEOUT_MS);
  await settled.promise;
  clearTimeout(timeout);
  wire.dispose();
  process.stdin.destroy();
  return answerPending;
}
