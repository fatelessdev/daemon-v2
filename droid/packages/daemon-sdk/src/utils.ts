import { MachineType } from '@factory/droid-sdk-core/protocol/daemon';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';
import { TransportFrameType as WebSocketFrameType } from '@factory/droid-sdk-core/transport-protocol';

import {
  DEFAULT_WEBSOCKET_CONFIG,
  MACHINE_TYPE_WEBSOCKET_OVERRIDES,
  PEER_CLOSE_GRACE_MS,
} from './constants';
import { RequestFailureKind } from './enums';
import {
  ClientDestroyedError,
  JsonRpcRequestError,
  OperationCanceledError,
  RequestTimeoutError,
  WebSocketConnectionError,
} from './errors';
import {
  MissingSessionCwdDataSchema,
  SessionNotFoundDataSchema,
} from './schemas';

import type {
  RequestFailure,
  WebSocketConnectionConfig,
  WebSocketFrame,
} from './types';
import type { DaemonSessionNotFoundReason } from '@factory/droid-sdk-core/protocol/daemon';

/**
 * Waits for a peer's close that a failed connection step expects, at most
 * {@link PEER_CLOSE_GRACE_MS}. A socket the peer is closing stops being open
 * when the close frame arrives, but the close event that carries the code is
 * dispatched later; tearing the socket down first would swallow it, since an
 * intentional close emits no event. `subscribe` registers the given callback
 * for the close (or anything else that should end the wait) and returns its
 * cleanup.
 */
export async function waitForPeerClose(
  subscribe: (settle: () => void) => () => void
): Promise<void> {
  await new Promise<void>((resolve) => {
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe?.();
      resolve();
    };
    timer = setTimeout(settle, PEER_CLOSE_GRACE_MS);
    unsubscribe = subscribe(settle);
    if (settled) unsubscribe();
  });
}

/**
 * Cancels a load whose session another connection took over while it ran,
 * such as a member's connection replacing one that observed the session. The
 * new connection owns the session's load state from then on, so the canceled
 * load neither applies its response nor rolls that state back.
 */
export function createTakenOverLoadError(
  sessionId: string,
  takenOverBy: string
): OperationCanceledError {
  return new OperationCanceledError('loadSession', { sessionId, takenOverBy });
}

export function isTakenOverLoadError(
  error: unknown
): error is OperationCanceledError {
  return (
    error instanceof OperationCanceledError &&
    error.metadata?.takenOverBy !== undefined
  );
}

/**
 * Classifies why a daemon request rejected, for presenting the outcome. Use it
 * in the catch of a request whose cancellation, refusal, or deadline
 * is a normal outcome rather than a fault. Only this SDK's request errors are
 * recognized: a `RequestTimeoutError` is `TimedOut` (the daemon may still be
 * working; nothing here stops or retries it), a load another connection took
 * the session over from is `Rejected`, any other `OperationCanceledError` or
 * a `ClientDestroyedError` is `Cancelled` (this client gave the request up on
 * purpose), and a `JsonRpcRequestError` maps `REQUEST_CANCELLED` and
 * `CONFLICT` to their kinds and every other code to `Rejected`. Every other
 * rejection, a lost connection and local abort reasons included, is `Failed`
 * with its message: the one kind whose fault only this client saw.
 */
export function classifyRequestFailure(error: unknown): RequestFailure {
  if (error instanceof RequestTimeoutError) {
    return { kind: RequestFailureKind.TimedOut };
  }
  if (isTakenOverLoadError(error)) {
    return { kind: RequestFailureKind.Rejected, message: error.message };
  }
  if (
    error instanceof ClientDestroyedError ||
    error instanceof OperationCanceledError
  ) {
    return { kind: RequestFailureKind.Cancelled };
  }
  const rpc = error instanceof JsonRpcRequestError ? error.error : undefined;
  if (rpc?.code === JsonRpcErrorCode.REQUEST_CANCELLED) {
    return { kind: RequestFailureKind.Cancelled };
  }
  if (rpc?.code === JsonRpcErrorCode.CONFLICT) {
    return { kind: RequestFailureKind.Conflict, message: rpc.message };
  }
  // The daemon's own text carries no "RPC Error:" prefix.
  if (rpc) {
    return { kind: RequestFailureKind.Rejected, message: rpc.message };
  }
  return {
    kind: RequestFailureKind.Failed,
    message: error instanceof Error ? error.message : String(error),
  };
}

/**
 * The folder a daemon rejected as a session's working directory because it
 * does not exist, read from `data.cwd` on an INVALID_PARAMS error whose
 * `data.reason` is `InvalidCwdReason.NotFound`. Other invalid paths (a file,
 * an unreadable folder) and other INVALID_PARAMS rejections, such as an
 * unknown session, return `undefined`.
 */
export function getMissingSessionCwd(error: unknown): string | undefined {
  if (
    !(error instanceof JsonRpcRequestError) ||
    error.error.code !== JsonRpcErrorCode.INVALID_PARAMS
  ) {
    return undefined;
  }
  const parsed = MissingSessionCwdDataSchema.safeParse(error.error.data);
  return parsed.success ? parsed.data.cwd : undefined;
}

/**
 * Why a daemon answered that it does not have a session, read from
 * `data.reason` on its ENTITY_NOT_FOUND error. A daemon from before the
 * reason, a session it truly lacks, and a reason this client does not know
 * return `undefined`, so they read as a plain not-found.
 */
export function getSessionNotFoundReason(
  error: unknown
): DaemonSessionNotFoundReason | undefined {
  if (
    !(error instanceof JsonRpcRequestError) ||
    error.error.code !== JsonRpcErrorCode.ENTITY_NOT_FOUND
  ) {
    return undefined;
  }
  const parsed = SessionNotFoundDataSchema.safeParse(error.error.data);
  return parsed.success ? parsed.data.reason : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function getWebSocketConfigForMachine(
  type: MachineType
): WebSocketConnectionConfig {
  return {
    ...DEFAULT_WEBSOCKET_CONFIG,
    ...MACHINE_TYPE_WEBSOCKET_OVERRIDES[type],
  };
}

/**
 * Settles on cancellation without changing the operation's ownership.
 * Callers must separately stop owned sockets/timers; shared work keeps running.
 * Late rejection is observed, and the abort listener is detached on every exit.
 * Without a signal the operation is returned as is: there is nothing to race.
 */
export function raceWithAbort<T>(
  operation: Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  if (!signal) return operation;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    void operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

/** Normalizes native WebSocket data synchronously, preserving binary view bounds. */
export function toWebSocketFrame(data: unknown): WebSocketFrame {
  if (typeof data === 'string') {
    return { type: WebSocketFrameType.Text, data };
  }
  if (data instanceof ArrayBuffer) {
    return { type: WebSocketFrameType.Binary, data: new Uint8Array(data) };
  }
  if (ArrayBuffer.isView(data)) {
    return {
      type: WebSocketFrameType.Binary,
      data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    };
  }
  throw new WebSocketConnectionError('Received unsupported WebSocket message');
}
