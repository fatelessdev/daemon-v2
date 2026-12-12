/**
 * `droid daemon`'s side of local shared folders: in airgap mode it answers
 * `/api/context` itself, beside `/health` and `/port-proxy`, from
 * `~/.factory/context/context.db`, and tells the processes it starts where
 * (`LOCAL_CONTEXT_API_ORIGIN_ENV`), since space sync runs in each session's
 * own process, not in the daemon.
 */
import { isIP } from 'node:net';
import { join } from 'node:path';

import { CONTEXT_API_PATH } from '@factory/droid-sdk-core/protocol/context/constants';
import { isLoopbackHost } from '@factory/droid-sdk-core/protocol/daemon';
import { AIRGAPPED_TOKEN } from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

import { LOCAL_CONTEXT_API_ORIGIN_ENV } from './origin';
import { handleContextRequest } from './routes';
import { ContextStore } from './store';

let store: ContextStore | undefined;

function openStore(): ContextStore {
  store ??= new ContextStore(join(getFactoryHome(), getFactoryDirName(), 'context', 'context.db'));
  return store;
}

function hostHeaderHostname(host: string): string | null {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const match = /^\[([^\]]+)\](?::\d+)?$/.exec(trimmed);
    return match?.[1] ?? null;
  }
  return trimmed.replace(/:\d+$/, '');
}

/**
 * Refuses browser-originated requests and DNS-rebound Host headers on the
 * airgapped daemon's Context API and JSON-RPC WebSocket.
 */
export function refuseBrowserRequest(request: Request, boundHost: string | undefined): Response | undefined {
  if (request.headers.has('origin')) {
    return new Response('Forbidden', { status: 403 });
  }
  if (boundHost && !isLoopbackHost(boundHost.toLowerCase())) {
    return undefined;
  }
  const host = request.headers.get('host');
  if (host === null) {
    return undefined;
  }
  const hostname = hostHeaderHostname(host);
  if (hostname === null || (hostname !== 'localhost' && isIP(hostname) === 0)) {
    return new Response('Forbidden', { status: 403 });
  }
  return undefined;
}

/** The answer to a Context API request, or `undefined` for any other path. */
export function answerLocalContextRequest(request: Request, url: URL): Promise<Response | undefined> | undefined {
  if (url.pathname !== CONTEXT_API_PATH && !url.pathname.startsWith(`${CONTEXT_API_PATH}/`)) {
    return undefined;
  }
  return handleContextRequest(request, openStore(), AIRGAPPED_TOKEN);
}

/** Lets the sessions this daemon starts find its Context API. */
export function advertiseLocalContextApi(host: string | undefined, port: number): void {
  const reachable = !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  process.env[LOCAL_CONTEXT_API_ORIGIN_ENV] = `http://${reachable}:${port}`;
}
