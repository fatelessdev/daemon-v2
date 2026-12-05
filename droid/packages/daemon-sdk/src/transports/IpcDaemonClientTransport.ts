import { v4 as uuidv4 } from 'uuid';

import {
  getMainThreadPhaseRecorder,
  MainThreadPhase,
} from '@factory/droid-sdk-core/main-thread-phases';

import { logWarn } from '../deps';
import { MetaError } from '../errors';
import { createConnectionFailure } from '../session/connection-failure';
import { ConnectionFailureReason } from '../session/enums';
import { DaemonClientTransportKind } from './enums';
import {
  decodeDaemonMessage,
  dispatchOwnedMessage,
  textInboundFrame,
} from './utils';

import type {
  DaemonClientTransport,
  DaemonClientTransportEvents,
  DaemonIpcMessageChannel,
} from './types';
import type { DesktopDaemonDisconnectEvent } from '@factory/droid-sdk-core/protocol/daemon';
import type {
  IpcDisconnectListener,
  IpcMessageListener,
  IpcProcessRef,
} from '@factory/droid-sdk-core/protocol/node';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

function removeIpcMessageListener(
  target: IpcProcessRef,
  listenerFn: IpcMessageListener
): void {
  if (typeof target.off === 'function') {
    target.off('message', listenerFn);
    return;
  }
  target.removeListener?.('message', listenerFn);
}

function removeIpcDisconnectListener(
  target: IpcProcessRef,
  listenerFn: IpcDisconnectListener
): void {
  if (typeof target.off === 'function') {
    target.off('disconnect', listenerFn);
    return;
  }
  target.removeListener?.('disconnect', listenerFn);
}

export function createProcessDaemonIpcMessageChannel(
  processRef: IpcProcessRef
): DaemonIpcMessageChannel {
  return {
    isAvailable: () =>
      typeof processRef.send === 'function' && processRef.connected !== false,
    onMessage: (callback) => {
      const listener: IpcMessageListener = (message) => {
        if (typeof message === 'string') {
          callback(message);
        }
      };
      processRef.on('message', listener);
      return () => removeIpcMessageListener(processRef, listener);
    },
    onDisconnect: (callback) => {
      const listener: IpcDisconnectListener = () => callback();
      processRef.on('disconnect', listener);
      return () => removeIpcDisconnectListener(processRef, listener);
    },
    sendMessage: (message) =>
      new Promise<void>((resolve, reject) => {
        const send = processRef.send;
        if (typeof send !== 'function') {
          reject(new MetaError('IPC transport is not connected'));
          return;
        }

        send.call(
          processRef,
          message,
          undefined,
          undefined,
          (error: Error | null) => {
            if (error) {
              reject(error);
              return;
            }
            resolve();
          }
        );
      }),
  };
}

export class IpcDaemonClientTransport implements DaemonClientTransport {
  private connectionId: string | null = null;

  private readonly channel: DaemonIpcMessageChannel;

  private unsubscribeMessage: (() => void) | null = null;

  private unsubscribeDisconnect: (() => void) | null = null;

  private readonly handlers: {
    [K in keyof DaemonClientTransportEvents]: Set<
      DaemonClientTransportEvents[K]
    >;
  } = {
    open: new Set(),
    close: new Set(),
    error: new Set(),
    message: new Set(),
  };

  private readonly handleChannelMessage = (message: string) => {
    if (this.connectionId === null) {
      return;
    }

    const phases = getMainThreadPhaseRecorder();
    let decoded: JsonRpcMessage;
    try {
      decoded = phases.run(MainThreadPhase.DaemonFrameDecode, () =>
        decodeDaemonMessage(JSON.parse(message))
      );
    } catch (error) {
      logWarn('[Daemon] Invalid IPC message frame', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      for (const handler of this.handlers.error) {
        handler(this.normalizeError(error));
      }
      return;
    }
    dispatchOwnedMessage({
      handlers: this.handlers.message,
      message: decoded,
      frame: textInboundFrame(message),
      copy: (frame) =>
        phases.run(MainThreadPhase.DaemonFrameDecode, () =>
          structuredClone(frame)
        ),
      deliver: (handler, owned) =>
        phases.run(MainThreadPhase.DaemonFrameApply, () => handler(owned)),
    });
    // React flushes sync-lane updates in a microtask, so the renders this
    // frame caused run after the handlers return but before the task ends.
    phases.begin(MainThreadPhase.FrameFollowup);
    phases.endAtMicrotaskCheckpoint(MainThreadPhase.FrameFollowup);
  };

  private readonly handleChannelDisconnect = (
    event?: DesktopDaemonDisconnectEvent
  ) => {
    const connectionId = this.connectionId;
    this.connectionId = null;
    this.cleanupSubscriptions();
    if (connectionId === null) {
      return;
    }

    logWarn('[Daemon] IPC channel disconnected', {
      connectionId,
      reason: event?.reason ?? 'channel_disconnected',
      code: event?.code,
      signal: event?.signal,
    });

    for (const handler of this.handlers.close) {
      handler(1000, event?.reason ?? 'IPC disconnected');
    }
  };

  constructor(
    channel: DaemonIpcMessageChannel = createProcessDaemonIpcMessageChannel(
      process
    )
  ) {
    this.channel = channel;
  }

  async connect(_url: string): Promise<void> {
    if (!(await this.isChannelAvailable())) {
      logWarn('[Daemon] IPC transport unavailable on connect', {
        connectionId: this.connectionId,
      });
      // Typed as DaemonNotSpawned (not a bare error) so the controller's
      // poll loop can classify pre-spawn attempts and not charge them
      // against the counted attempt budget.
      throw createConnectionFailure(ConnectionFailureReason.DaemonNotSpawned, {
        retryable: true,
      });
    }

    if (this.connectionId !== null) {
      return;
    }

    this.unsubscribeMessage = this.channel.onMessage(this.handleChannelMessage);
    this.unsubscribeDisconnect =
      this.channel.onDisconnect?.(this.handleChannelDisconnect) ?? null;
    const connectionId = uuidv4();
    this.connectionId = connectionId;
    queueMicrotask(() => {
      if (this.connectionId !== connectionId) {
        return;
      }
      for (const handler of this.handlers.open) {
        handler();
      }
    });
  }

  disconnect(): void {
    this.handleChannelDisconnect();
  }

  isConnected(): boolean {
    return this.connectionId !== null;
  }

  getConnectionId(): string | null {
    return this.connectionId;
  }

  isRelayConnection(): boolean {
    return false;
  }

  isSecureChannel(): boolean {
    return false;
  }

  getTransportKind(): DaemonClientTransportKind.Ipc {
    return DaemonClientTransportKind.Ipc;
  }

  send(data: JsonRpcMessage): void {
    if (this.connectionId === null) {
      throw new MetaError('IPC transport is not connected');
    }

    void this.sendWhenAvailable(JSON.stringify(data));
  }

  on<T extends keyof DaemonClientTransportEvents>(
    event: T,
    handler: DaemonClientTransportEvents[T]
  ): void {
    this.handlers[event].add(handler);
  }

  off<T extends keyof DaemonClientTransportEvents>(
    event: T,
    handler: DaemonClientTransportEvents[T]
  ): void {
    this.handlers[event].delete(handler);
  }

  private cleanupSubscriptions(): void {
    this.unsubscribeMessage?.();
    this.unsubscribeMessage = null;
    this.unsubscribeDisconnect?.();
    this.unsubscribeDisconnect = null;
  }

  private async isChannelAvailable(): Promise<boolean> {
    return this.channel.isAvailable();
  }

  private async sendWhenAvailable(data: string): Promise<void> {
    try {
      if (!(await this.isChannelAvailable())) {
        throw new MetaError('IPC transport is not connected');
      }
      await this.channel.sendMessage(data);
    } catch (error) {
      const normalized = this.normalizeError(error);
      for (const handler of this.handlers.error) {
        handler(normalized);
      }
      this.handleChannelDisconnect();
      logWarn('[Daemon] IPC transport emitted error', {
        cause: normalized,
        connectionId: this.connectionId,
      });
    }
  }

  private normalizeError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
  }
}
