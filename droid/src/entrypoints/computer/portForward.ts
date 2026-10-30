import net from 'net';

import { TunnelConnection } from '@factory/daemon-sdk';
import { logException } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getAuthTokenOrThrow } from '@factory/runtime/auth';
import { isValidLocalhostPort } from '@factory/utils/computers';

import '@/api/init';
import {
  deriveRelayBaseUrl,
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
  // Default to a graceful close: `socket.end()` flushes any buffered response
  // bytes before sending FIN, so a fast "respond then close" from the remote is
  // not truncated (which surfaces as curl's "Empty reply from server").
  // `socket.destroy()` is reserved for hard errors.
  const cleanup = (hard: boolean) => {
    if (cleaned) return;
    cleaned = true;
    ctx.tunnels.delete(tunnel);
    tunnel.close();
    if (hard) socket.destroy();
    else socket.end();
  };

  // Buffer bytes that arrive before the tunnel is ready. The `data` listener is
  // attached synchronously (before the await below) so no bytes are dropped
  // while the tunnel connects. This is done in JS rather than via
  // `socket.pause()`/`resume()` because under Bun the accepted socket does not
  // reliably re-buffer paused data, which drops the client's first request.
  let tunnelReady = false;
  const pending: Uint8Array<ArrayBuffer>[] = [];
  let pendingBytes = 0;
  const forward = (bytes: Uint8Array<ArrayBuffer>) => {
    try {
      tunnel.send(bytes);
      ctx.log(`local -> remote ${bytes.length}b`);
    } catch (error) {
      ctx.log(`send failed: ${String(error)}`);
      cleanup(true);
    }
  };
  socket.on('data', (chunk: Buffer) => {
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

  // The socket may have closed while the tunnel was connecting.
  if (cleaned) return;
  // Flush bytes buffered during connect, then forward live.
  tunnelReady = true;
  for (const bytes of pending.splice(0)) forward(bytes);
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
    const relayUrl = deriveRelayBaseUrl(computer.relayClientUrl);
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
