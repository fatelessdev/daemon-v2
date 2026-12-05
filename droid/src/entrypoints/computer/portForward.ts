import net from 'net';

import { TunnelConnection } from '@factory/daemon-sdk';
import {
  RelayCloseCode,
  TunnelStreamCloseCode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getAuthTokenOrThrow } from '@factory/runtime/auth';
import { isValidLocalhostPort } from '@factory/utils/computers';

import '@/api/init';
import {
  formatComputerCommandError,
  getRelayActiveOrganizationId,
  resolveConnectableComputer,
} from '@/entrypoints/computer/connection';
import { ConnectableComputer, PortMapping } from '@/entrypoints/computer/types';
import { getRuntimeAuthConfig } from '@/environment';
import { getI18n } from '@/i18n';
import { ensureComputerRunning } from '@/services/computer/ensureComputerRunning';
import { exitWithCode } from '@/utils/exitWithCode';

const DEFAULT_BIND_ADDRESS = '127.0.0.1';

// Cap bytes buffered before the tunnel is ready to bound memory if a client
// streams data while connect() is still retrying.
const MAX_PENDING_BYTES = 8 * 1024 * 1024;

// Pause the local socket while the tunnel's send queue holds more than the high
// mark and resume at the low mark. Bun's client WebSocket emits no drain event,
// so the queue is polled while paused.
const TUNNEL_HIGH_WATER_BYTES = 1024 * 1024;
const TUNNEL_LOW_WATER_BYTES = 256 * 1024;
const TUNNEL_DRAIN_POLL_MS = 10;

// Matches `LOCAL:REMOTE`, bare `REMOTE`, or `:REMOTE`. The colon is captured so
// bare `80` (local = remote) is distinguishable from `:80` (ephemeral local).
const PORT_MAPPING_PATTERN = /^(?:(\d+)?(:))?(\d+)$/;

interface PortForwardOptions {
  address?: string;
  debug?: boolean;
}

/**
 * Parse a kubectl-style port mapping token:
 * `LOCAL:REMOTE`, bare `REMOTE` (same port both sides), or `:REMOTE`
 * (ephemeral local port). Throws a localized {@link MetaError} on bad input.
 */
export function parsePortMapping(raw: string): PortMapping {
  const match = raw.match(PORT_MAPPING_PATTERN);
  const remote = match ? Number(match[3]) : NaN;
  const local = match?.[1] !== undefined ? Number(match[1]) : undefined;
  if (
    !match ||
    !isValidLocalhostPort(remote) ||
    (local !== undefined && !isValidLocalhostPort(local))
  ) {
    throw new MetaError(
      getI18n().t('commands:portForward.invalidMapping', { mapping: raw })
    );
  }
  // Resolve the local port from the three accepted forms:
  //   `:REMOTE`       -> colon present, no local -> 0 (OS picks an ephemeral port)
  //   `LOCAL:REMOTE`  -> explicit local port
  //   `REMOTE`        -> no colon -> mirror the remote port locally
  const colonPresent = match[2] === ':';
  let localPort: number;
  if (colonPresent && local === undefined) {
    localPort = 0;
  } else if (local !== undefined) {
    localPort = local;
  } else {
    localPort = remote;
  }
  return { local: localPort, remote };
}

interface ConnectionContext {
  computer: ConnectableComputer;
  relayUrl: string;
  getAccessToken: () => Promise<string>;
  tunnels: Set<TunnelConnection>;
  log: (message: string) => void;
}

/**
 * Bridge a single accepted local TCP socket to a fresh relay tunnel targeting
 * the mapping's remote port. The computer is assumed already awake (the caller
 * wakes managed computers once before listening).
 */
export async function handlePortForwardConnection(
  socket: net.Socket,
  remotePort: number,
  ctx: ConnectionContext
): Promise<void> {
  ctx.log(`accepted local connection (remote port ${remotePort})`);
  const tunnel = new TunnelConnection({
    relayUrl: ctx.relayUrl,
    computerId: ctx.computer.id,
    port: remotePort,
    getAccessToken: ctx.getAccessToken,
    getActiveOrganizationId: getRelayActiveOrganizationId,
  });
  ctx.tunnels.add(tunnel);

  let cleaned = false;
  let drainTimer: ReturnType<typeof setInterval> | undefined;
  // Set by the socket's `end`, which fires only when the local client sent FIN:
  // that is the one signal that it finished its stream rather than vanishing
  // mid-upload. Read by `cleanup`, which always runs on `close`, after `end`.
  let streamEnded = false;
  // Whether this connection failed rather than ended, which decides whether the
  // daemon may finish the target's stream. Cleared by nothing: a failure is
  // final, even though the socket is already gone by the time a buffered replay
  // discovers it.
  let failed = false;
  // Set when the local client left while the tunnel was still dialing and bytes
  // it wrote are still buffered here. The tunnel stays open until those land,
  // then closes the way this departure asked for — `streamEnded` is already
  // final by then, so the two flags together are the whole departure.
  let departedMidDial = false;
  let tunnelFinished = false;
  // What this side knows about the stream it was forwarding, or `undefined`
  // when it cannot tell. Saying "aborted" when it cannot would reset a target
  // whose upload may be complete, which is the loss this path exists to stop;
  // saying "ended" would make a truncated upload look finished.
  const closeCodeFor = (): TunnelStreamCloseCode | undefined => {
    if (failed) return RelayCloseCode.TunnelStreamAborted;
    return streamEnded ? RelayCloseCode.TunnelStreamEnded : undefined;
  };
  // Buffer bytes that arrive before the tunnel is ready. The `data` listener is
  // attached synchronously (before the await below) so no bytes are dropped
  // while the tunnel connects. This is done in JS rather than via
  // `socket.pause()`/`resume()` because under Bun pausing the accepted socket
  // before its first read does not reliably re-buffer the data, which drops the
  // client's first request.
  let tunnelReady = false;
  const pending: Uint8Array<ArrayBuffer>[] = [];
  let pendingBytes = 0;
  const finishTunnel = () => {
    if (tunnelFinished) return;
    tunnelFinished = true;
    ctx.tunnels.delete(tunnel);
    tunnel.close(closeCodeFor());
  };
  // Default to a graceful close: `socket.end()` flushes any buffered response
  // bytes before sending FIN, so a fast "respond then close" from the remote is
  // not truncated (which surfaces as curl's "Empty reply from server").
  // `socket.destroy()` is reserved for hard errors.
  const cleanup = (hard: boolean) => {
    if (hard) failed = true;
    if (cleaned) {
      // The socket is already gone, so only the tunnel is left to settle. A
      // failure discovered after that point still has to fail the stream.
      if (hard) finishTunnel();
      return;
    }
    cleaned = true;
    // A socket left paused never reads its FIN and never emits 'close'.
    if (drainTimer !== undefined) {
      clearInterval(drainTimer);
      drainTimer = undefined;
      socket.resume();
    }
    if (hard) socket.destroy();
    else socket.end();
    // Bytes that arrived before the dial finished are still owed to the target.
    // Closing the tunnel now would drop them and then tell the daemon the stream
    // finished, which reads as a complete, empty request — the loss this path
    // exists to prevent. The connect continuation hands them over and closes.
    if (!hard && !tunnelReady && pendingBytes > 0) {
      departedMidDial = true;
      return;
    }
    // `closeCodeFor` decides from what this side actually saw: a stream that
    // finished, a forward that failed, or neither, in which case the close
    // carries no stream verdict.
    finishTunnel();
  };

  const forward = (bytes: Uint8Array<ArrayBuffer>) => {
    try {
      tunnel.send(bytes);
      ctx.log(`local -> remote ${bytes.length}b`);
    } catch (error) {
      ctx.log(`send failed: ${String(error)}`);
      cleanup(true);
      return;
    }
    // A replay after the local client left has no socket left to pace: cleanup
    // already ended it, so pausing it would start a poll nothing ever clears.
    if (
      !cleaned &&
      drainTimer === undefined &&
      tunnel.bufferedAmount > TUNNEL_HIGH_WATER_BYTES
    ) {
      socket.pause();
      drainTimer = setInterval(() => {
        if (tunnel.bufferedAmount > TUNNEL_LOW_WATER_BYTES) return;
        clearInterval(drainTimer);
        drainTimer = undefined;
        socket.resume();
      }, TUNNEL_DRAIN_POLL_MS);
    }
  };
  socket.on('data', (chunk: Buffer) => {
    // After cleanup the tunnel is gone, so these bytes are undeliverable.
    if (cleaned) return;
    const bytes = Uint8Array.from(chunk);
    if (tunnelReady) {
      forward(bytes);
      return;
    }
    // Cap bytes buffered before the tunnel is ready: connect() can take a
    // while (retries/timeouts) and an unbounded buffer would let a client
    // exhaust memory. Drop the connection once past the budget.
    pendingBytes += bytes.length;
    if (pendingBytes > MAX_PENDING_BYTES) {
      ctx.log(`pre-connect buffer exceeded ${MAX_PENDING_BYTES}b, closing`);
      cleanup(true);
      return;
    }
    pending.push(bytes);
  });
  socket.on('end', () => {
    streamEnded = true;
  });
  socket.on('close', () => {
    ctx.log('local socket closed');
    cleanup(false);
  });
  socket.on('error', (error) => {
    ctx.log(`local socket error: ${String(error)}`);
    cleanup(true);
  });

  try {
    await tunnel.connect();
  } catch (error) {
    ctx.log(`tunnel connect failed: ${String(error)}`);
    cleanup(true);
    return;
  }
  ctx.log(`tunnel connected (remote port ${remotePort})`);

  tunnel.on('data', (data: ArrayBuffer) => {
    // Frames can still arrive after the local socket closed (its close
    // triggers cleanup while the tunnel drains); writing after end/destroy
    // throws synchronously, so guard and hard-close on failure.
    if (cleaned || socket.destroyed) return;
    ctx.log(`remote -> local ${data.byteLength}b`);
    try {
      socket.write(Buffer.from(data));
    } catch (error) {
      ctx.log(`local socket write failed: ${String(error)}`);
      cleanup(true);
    }
  });
  tunnel.on('close', () => {
    ctx.log('tunnel closed');
    cleanup(false);
  });
  tunnel.on('error', () => cleanup(true));

  // Flush bytes buffered during connect, then forward live. A send that fails
  // cleans up, so every frame after it is undeliverable too: stop rather than
  // failing one send per buffered frame.
  tunnelReady = true;
  while (pending.length > 0) {
    if (failed) break;
    const bytes = pending.shift()!;
    forward(bytes);
    pendingBytes -= bytes.length;
  }
  // The local client left while this dial was in flight. Its bytes are now the
  // tunnel's, so close the way its own departure asked for. This is only
  // reached when the whole buffer landed: a send that fails re-enters `cleanup`,
  // whose already-cleaned branch has then finished the tunnel as failed.
  if (departedMidDial) {
    finishTunnel();
  }
}

function listen(
  server: net.Server,
  port: number,
  address: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(port, address, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

function isLoopbackAddress(address: string): boolean {
  return (
    address === 'localhost' || address === '::1' || address.startsWith('127.')
  );
}

function waitForShutdown(): Promise<void> {
  return new Promise((resolve) => {
    const onSignal = () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      resolve();
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  });
}

export async function runPortForwardAction(
  computerName: string,
  mappings: string[],
  options: PortForwardOptions
): Promise<void> {
  const t = getI18n().t;
  const debug = options.debug ?? false;
  const log = debug
    ? (message: string) => process.stderr.write(`[port-forward] ${message}\n`)
    : () => {};

  try {
    const parsedMappings = mappings.map(parsePortMapping);
    const computer = await resolveConnectableComputer(computerName);
    // Wake managed computers once up front rather than per accepted socket: a
    // browser client opens many short-lived connections, and waking on each
    // would spam the backend.
    if (computer.isManaged) {
      await ensureComputerRunning(computer.id);
    }
    // The tunnel URL builder keeps a path prefix and replaces the route.
    const relayUrl = computer.relayClientUrl;
    const address = options.address ?? DEFAULT_BIND_ADDRESS;
    if (!isLoopbackAddress(address)) {
      process.stderr.write(
        `${t('commands:portForward.unsafeBindWarning', { address })}\n`
      );
    }
    const getAccessToken = () => getAuthTokenOrThrow(getRuntimeAuthConfig());
    const tunnels = new Set<TunnelConnection>();
    const ctx: ConnectionContext = {
      computer,
      relayUrl,
      getAccessToken,
      tunnels,
      log,
    };

    const servers: net.Server[] = [];
    for (const mapping of parsedMappings) {
      const server = net.createServer((socket) => {
        void handlePortForwardConnection(socket, mapping.remote, ctx);
      });
      await listen(server, mapping.local, address);
      servers.push(server);
      const bound = server.address() as net.AddressInfo;
      process.stdout.write(
        `${t('commands:portForward.forwarding', {
          address,
          local: String(bound.port),
          remote: String(mapping.remote),
        })}\n`
      );
    }

    await waitForShutdown();
    process.stdout.write(`${t('commands:portForward.shuttingDown')}\n`);
    for (const tunnel of tunnels) tunnel.close();
    for (const server of servers) server.close();
    await exitWithCode(0);
  } catch (error) {
    logException(error, 'port-forward command failed');
    const message = formatComputerCommandError(error, (m) =>
      t('commands:portForward.failed', { message: m })
    );
    process.stderr.write(`${message}\n`);
    await exitWithCode(1);
  }
}
