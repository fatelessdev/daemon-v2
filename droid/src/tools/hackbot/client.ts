/**
 * Pure AF_UNIX NDJSON client + op router for Hackbot's gateway socket
 * (`/run/hackbot/hb.sock`), decoupled from SessionService so unit tests run
 * cleanly without booting Droid's session layer.
 */
import net from 'node:net';

import { HB_SOCKET_PATH } from '@/sandbox/hackbotAirgapPolicy';

export type HackbotGatewayRequest = Record<string, unknown> & { op: string };

export type HackbotGatewayCaller = (
  payload: HackbotGatewayRequest,
  options?: { socketPath?: string; timeoutMs?: number; signal?: AbortSignal }
) => Promise<Record<string, unknown>>;

const DEFAULT_GATEWAY_TIMEOUT_MS = 300_000;

/** Sends one NDJSON request over AF_UNIX `/run/hackbot/hb.sock` and returns the parsed JSON reply. */
export function callHackbotGateway(
  payload: HackbotGatewayRequest,
  options: { socketPath?: string; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<Record<string, unknown>> {
  const socketPath =
    options.socketPath ||
    process.env.HB_SOCKET ||
    process.env.HACKBOT_SOCK ||
    HB_SOCKET_PATH;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GATEWAY_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('Hackbot gateway call aborted'));
      return;
    }
    const socket = net.createConnection({ path: socketPath });
    let buffer = '';
    let settled = false;

    const finish = (err?: Error, value?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      if (err) reject(err);
      else resolve(value ?? {});
    };

    const onAbort = () => finish(new Error('Hackbot gateway call aborted'));
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(
      () => finish(new Error(`Hackbot gateway timed out after ${timeoutMs}ms`)),
      timeoutMs
    );

    socket.setEncoding('utf8');
    socket.on('error', (err) =>
      finish(new Error(`Hackbot gateway socket error (${socketPath}): ${err.message}`))
    );
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      const line = buffer.slice(0, newline).trim();
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        finish(undefined, parsed);
      } catch (error) {
        finish(
          new Error(
            `Hackbot gateway returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`
          )
        );
      }
    });
    socket.on('end', () => {
      if (!settled) {
        const trimmed = buffer.trim();
        if (trimmed) {
          try {
            finish(undefined, JSON.parse(trimmed) as Record<string, unknown>);
            return;
          } catch {
            // Fall through to premature EOF error.
          }
        }
        finish(new Error('Hackbot gateway closed connection without a response'));
      }
    });
  });
}

/** Maps a native `hb_*` tool id + input into the canonical Hackbot gateway NDJSON payload. */
export function buildGatewayPayload(
  toolId: string,
  params: Record<string, unknown>,
  auth: { capToken?: string; sessionId?: string | null; sessionTitle?: string | null }
): HackbotGatewayRequest {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) clean[k] = v;
  }

  let gatewayOp: string;
  switch (toolId) {
    case 'hb-http':
      gatewayOp = String(clean.op ?? 'fetch');
      delete clean.op;
      break;
    case 'hb-browse':
      gatewayOp = 'browse';
      clean.action = clean.op;
      delete clean.op;
      break;
    case 'hb-state':
      gatewayOp = String(clean.op ?? 'status');
      delete clean.op;
      break;
    case 'hb-finding': {
      const sub = String(clean.op ?? 'candidate_list');
      gatewayOp = sub === 'verdict_set' ? 'verdict' : sub;
      delete clean.op;
      break;
    }
    case 'hb-sweep-authz-fk-workflow':
      gatewayOp = 'sweep';
      clean.kind = clean.op;
      delete clean.op;
      break;
    case 'hb-race-burst':
      gatewayOp = 'race';
      break;
    case 'hb-oob-canary':
      gatewayOp = clean.op === 'poll' ? 'oob_poll' : 'oob_new';
      delete clean.op;
      break;
    case 'hb-recon-js-subdomains': {
      const sub = String(clean.op ?? 'probe');
      if (sub.startsWith('js_')) {
        gatewayOp = sub;
      } else {
        gatewayOp = 'recon';
        clean.kind = sub;
      }
      delete clean.op;
      break;
    }
    default:
      gatewayOp = String(clean.op ?? toolId);
      delete clean.op;
  }

  return {
    op: gatewayOp,
    ...(auth.capToken ? { token: auth.capToken } : {}),
    ...(auth.sessionId ? { session_id: auth.sessionId } : {}),
    ...(auth.sessionTitle ? { session_title: auth.sessionTitle } : {}),
    ...clean,
  };
}
